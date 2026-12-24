import { datasetAttributes } from "../../test/project-catalog.js";
import { grantAccess } from "../../test/database-grants.js";
import { randomUUID } from "node:crypto";
import { createServer, connect } from "node:net";
import { startOpsRecoveryWorker } from "../../test/cli/cli-stack.js";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  authorizer,
  enrolled,
  body,
  build,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import * as oauth from "../../test/mcp-harness.js";
import { roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import type {
  OpsContext,
  OpsJob,
  OpsReport,
  OpsRequest,
} from "./ops-contracts.js";
import { createOpsAction } from "./ops-action.js";
import { createOpsJobs } from "./ops-jobs.js";
import { createOpsWork } from "./ops-work.js";
import { ServiceError } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";

const stringMatcher: unknown = expect.any(String);
const contains = (value: string): unknown => expect.stringContaining(value);
const containing = (value: object): unknown => expect.objectContaining(value);
const ROLLBACK_BODY = {
  expected_run_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
};
const SHA = "a".repeat(40);
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  statement_timeout: 30_000,
  lock_timeout: 250,
});
const act = createOpsAction({
  authorizer,
  audit: createAuditLog(auditPool, pool),
  limiter: createRateLimiter(pool),
});
const catalog = {
  names: () => ["orders", "finance"],
  attributes: (name: string) =>
    Promise.resolve(
      ["orders", "finance"].includes(name)
        ? datasetAttributes([
            name === "finance" ? "domain:finance" : "domain:sales",
          ])
        : null,
    ),
};
const jobs = createOpsJobs({ pool, act, authorizer, catalog, gitSha: SHA });
const principals: string[] = [];
const runs: string[] = [];
const traces: string[] = [];
let admin: OpsContext;
let reader: OpsContext;
const context = (who: OpsContext): OpsContext => ({
  ...who,
  requestId: randomUUID(),
});
async function authenticated(
  built: Pick<ReturnType<typeof build>, "auth">,
  headers: Record<string, string>,
  audience: "api" | "mcp" = "api",
) {
  const authenticate = createAuthenticate(built.auth, apiKeyRuntime(pool));
  let result: OpsContext | undefined;
  const route = new Hono();
  route.get("/", async (c) => {
    result = {
      principal: await authenticate(
        c,
        resourcesFor(new URL("http://localhost:3000"))[audience],
      ),
      requestId: randomUUID(),
    };
    return c.text("ok");
  });
  expect(
    (await route.request("http://localhost:3000/", { headers })).status,
  ).toBe(200);
  if (!result) throw new Error("authentication produced no principal");
  principals.push(result.principal.id);
  return result;
}
async function person(roles: string[]) {
  const built = build([]);
  const cookie = await signIn(built, roles);
  return { built, cookie, roles, who: await authenticated(built, { cookie }) };
}
async function refusal(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return {
      status: error.status,
      code: error.code,
      field: error.field,
      value: error.value,
      rule: error.rule,
      suggestion: error.suggestion,
    };
  }
  throw new Error("expected a service refusal");
}
async function queued() {
  return (
    await migrator.query<{
      id: string;
      job: string;
      args: unknown;
      trigger: string;
      requested_by: string;
    }>(
      "select id,job,args,trigger,requested_by from job_request where requested_by=any($1::text[]) order by id",
      [principals],
    )
  ).rows;
}
const report = (kind = "storage"): OpsReport => ({
  as_of: new Date().toISOString(),
  git_sha: SHA,
  items: [
    {
      kind,
      name: "orders",
      values: {
        ...(kind === "plan" && { plan: "PRIVATE PLAN" }),
        bytes: "9007199254740993",
        measured: null,
      },
    },
  ],
  checks: [],
  next_cursor: null,
});
async function complete(
  request: OpsRequest,
  status = "passed",
  result: unknown = report(),
) {
  const runId = randomUUID();
  runs.push(runId);
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status,error,finished_at,scale) select $2,job,trigger,$3,$4,'PRIVATE ERROR',case when $4='running' then null else now() end,(args->>'scale')::numeric from job_request where id=$1",
    [request.request_id, runId, SHA, status],
  );
  await migrator.query(
    "update job_request set run_id=$2,taken_at=now() where id=$1",
    [request.request_id, runId],
  );
  if (result !== null)
    await migrator.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status,detail,log_tail) values($1,'ops','result',now(),1,'passed',$2,'PRIVATE LOG')",
      [runId, { result, sql: "PRIVATE SQL" }],
    );
  return runId;
}
async function trace() {
  const id = randomUUID();
  traces.push(id);
  await migrator.query(
    "insert into query_execution(request_id,sql,git_sha) values($1,'select synthetic from orders',$2)",
    [id, SHA],
  );
  await migrator.query(
    "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,dataset,decision,status) values('person',$2,'api',$1,'query','dataset','orders','orders','allow','ok')",
    [id, admin.principal.id],
  );
  return id;
}
beforeAll(async () => {
  await migrator.query(
    "insert into catalog_sync(git_sha,status,input_hash) values($1,'passed','ops-jobs-fixture')",
    [SHA],
  );
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,attrs,datasets) values('dbt_model:model.shop.orders','dbt_model','mart','model.shop.orders','{\"unique_id\":\"model.shop.orders\"}',array['orders'])",
  );
  admin = (await person(["admin"])).who;
  reader = (await person(["ops_reader"])).who;
});
afterEach(async () => {
  await migrator.query(
    "delete from query_rate where principal_id=any($1::text[])",
    [principals],
  );
  await migrator.query(
    "delete from job_request where requested_by=any($1::text[])",
    [principals],
  );
  await migrator.query("delete from run where id=any($1::uuid[])", [runs]);
  await migrator.query(
    "delete from query_execution where request_id=any($1::uuid[])",
    [traces],
  );
  await migrator.query(
    "delete from audit_event where principal_id=any($1::text[])",
    [principals],
  );
});
afterAll(async () => {
  await migrator.query(
    "delete from catalog_sync where input_hash='ops-jobs-fixture'",
  );
  await migrator.query(
    "delete from catalog_node where id='dbt_model:model.shop.orders'",
  );
  await auditPool.end();
});

it("exhausted query allowance cannot block rollback or its polling bucket", async () => {
  const limiter = createRateLimiter(pool);
  await pool.query(
    // Seed both windows so crossing a minute cannot replenish this test's allowance.
    "insert into query_rate(principal_kind,principal_id,window_start,count) select $1,$2,to_timestamp(floor(extract(epoch from now())/60)*60)+make_interval(mins=>window_offset),60 from generate_series(0,1) as offsets(window_offset)",
    [admin.principal.kind, admin.principal.id],
  );
  expect((await limiter.peek(admin.principal)).allowed).toBe(false);
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  for (let index = 0; index < 61; index++)
    expect(
      (await jobs.request(context(admin), made.request_id)).request_id,
    ).toBe(made.request_id);
  expect((await limiter.peek(admin.principal)).allowed).toBe(false);
  expect(
    (
      await pool.query(
        "select sum(count)::int as count from query_rate where principal_id=$1 and principal_kind=$2 and bucket='query'",
        [admin.principal.id, admin.principal.kind],
      )
    ).rows,
  ).toEqual([{ count: 120 }]);
  for (let index = 61; index < 120; index++)
    await jobs.request(context(admin), made.request_id);
  await pool.query(
    "insert into query_rate(bucket,principal_kind,principal_id,window_start,count) select 'ops_request',$1,$2,to_timestamp(floor(extract(epoch from now())/60)*60)+make_interval(mins=>window_offset),120 from generate_series(0,1) as offsets(window_offset) on conflict(bucket,principal_kind,principal_id,window_start) do update set count=120",
    [admin.principal.kind, admin.principal.id],
  );
  await expect(
    jobs.request(context(admin), made.request_id),
  ).rejects.toMatchObject({ code: "rate_limited" });
});

it("duplicate rollback audits ops_busy instead of a raw database error", async () => {
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  const duplicate = context(admin);
  expect(
    await refusal(jobs.enqueue(duplicate, "rollback", ROLLBACK_BODY)),
  ).toMatchObject({
    code: "ops_busy",
    value: made.request_id,
  });
  expect(
    (
      await pool.query(
        "select action,status,reason from audit_event where request_id=$1 order by id",
        [duplicate.requestId],
      )
    ).rows,
  ).toEqual([
    { action: "request", status: "decided", reason: "rollback" },
    { action: "request", status: "ops_busy", reason: "rollback" },
  ]);
});

it("ops reader service credentials inspect but cannot queue any job", async () => {
  const account = await withApiKeys({ roles: ["ops_reader"] });
  const key = await account.make();
  const pair = await enrolled({ roles: ["ops_reader"] });
  const token = await pair.token();
  const callers = [
    await authenticated(account.built, { authorization: `Bearer ${key.key}` }),
    await authenticated(pair.built, {
      authorization: `Bearer ${String((await body(token)).access_token)}`,
    }),
  ];
  const made = await jobs.enqueue(context(reader), "ops_disk", {});
  for (const who of callers) {
    expect((await jobs.request(context(who), made.request_id)).status).toBe(
      "queued",
    );
    for (const [job, input] of [
      ["ops_disk", {}],
      ["ops_explain", { target: "model:model.shop.orders" }],
      ["bench", { scale: 1 }],
      ["rollback", ROLLBACK_BODY],
      ["restore_test", { backup_id: "latest" }],
    ] satisfies [OpsJob, unknown][])
      await expect(
        jobs.enqueue(context(who), job, input),
      ).rejects.toMatchObject({ code: "forbidden" });
    expect(
      (await queued()).filter((row) => row.requested_by === who.principal.id),
    ).toEqual([]);
  }
});

it("a legacy explain without a target never returns its plan", async () => {
  const made = await jobs.enqueue(context(admin), "ops_explain", {
    target: "model:model.shop.orders",
  });
  await complete(made, "passed", report("plan"));
  await migrator.query(
    "update job_request set args='{}',legacy_closed=true where id=$1",
    [made.request_id],
  );
  expect(await refusal(jobs.request(context(reader), made.request_id))).toEqual(
    await refusal(jobs.request(context(reader), randomUUID())),
  );
});

it.each(["ops_disk", "rollback"] as const)(
  "refused %s attempts exhaust the audit allowance",
  async (job) => {
    const account = await withApiKeys({ roles: ["ops_reader"] });
    const key = await account.make();
    const service = await authenticated(account.built, {
      authorization: `Bearer ${key.key}`,
    });
    const viewer = (await person(["viewer"])).who;
    // Measure job attempts after the independently audited sign-in.
    await migrator.query(
      "delete from audit_event where principal_id in (select id from \"user\" where id=$1 union select email from \"user\" where id=$1) and action in ('sign_in','access_accept')",
      [viewer.principal.id],
    );
    for (const caller of [viewer, service]) {
      for (let index = 0; index < 120; index++)
        await expect(
          jobs.enqueue(context(caller), job, {}),
        ).rejects.toMatchObject({ code: "forbidden" });
      const count = async () =>
        (
          await pool.query<{ count: number }>(
            "select count(*)::int as count from audit_event where principal_id=$1",
            [caller.principal.id],
          )
        ).rows[0]?.count;
      expect(await count()).toBe(120);
      // Keep exhaustion deterministic across a clock-minute boundary.
      await pool.query(
        "insert into query_rate(bucket,principal_kind,principal_id,window_start,count) select 'ops_request',$1,$2,to_timestamp(floor(extract(epoch from now())/60)*60)+make_interval(mins=>window_offset),120 from generate_series(0,1) as offsets(window_offset) on conflict(bucket,principal_kind,principal_id,window_start) do update set count=120",
        [caller.principal.kind, caller.principal.id],
      );
      for (let index = 0; index < 180; index++)
        await expect(
          jobs.enqueue(context(caller), job, {}),
        ).rejects.toMatchObject({ code: "rate_limited" });
      expect(await count()).toBe(120);
    }
    expect(await queued()).toEqual([]);
  },
);

it("an authorized rollback alone bypasses exhausted request allowance", async () => {
  await pool.query(
    "insert into query_rate(bucket,principal_kind,principal_id,window_start,count) select 'ops_request',$1,$2,to_timestamp(floor(extract(epoch from now())/60)*60)+make_interval(mins=>window_offset),120 from generate_series(0,1) as offsets(window_offset)",
    [admin.principal.kind, admin.principal.id],
  );
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  expect(made.status).toBe("queued");
  for (const [job, input] of [
    ["ops_disk", {}],
    ["bench", { scale: 1 }],
    ["restore_test", { backup_id: "latest" }],
  ] satisfies [OpsJob, unknown][])
    await expect(
      jobs.enqueue(context(admin), job, input),
    ).rejects.toMatchObject({ code: "rate_limited" });
});

it("a malformed legacy query target looks like a missing request", async () => {
  const made = await jobs.enqueue(context(admin), "ops_explain", {
    target: "model:model.shop.orders",
  });
  await complete(made, "passed", report("plan"));
  await migrator.query(
    'update job_request set legacy_closed=true,args=\'{"target":"query:nonsense"}\' where id=$1',
    [made.request_id],
  );
  expect(await refusal(jobs.request(context(reader), made.request_id))).toEqual(
    await refusal(jobs.request(context(reader), randomUUID())),
  );
});

it("bench and restore each admit only one pending request", async () => {
  for (const [job, input] of [
    ["bench", { scale: 1 }],
    ["restore_test", { backup_id: "latest" }],
  ] satisfies [OpsJob, unknown][]) {
    const outcomes = await Promise.allSettled(
      Array.from({ length: 6 }, () => jobs.enqueue(context(admin), job, input)),
    );
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    const pending = (await queued()).find((row) => row.job === job);
    if (!pending) throw new Error("missing request");
    const error = await refusal(jobs.enqueue(context(admin), job, input));
    expect(error).toMatchObject({
      code: "ops_busy",
      field: "request_id",
      value: pending.id,
      suggestion: contains(`mb ops request ${pending.id}`),
    });
    const runId = await complete(
      { request_id: pending.id, run_id: null, status: "queued", result: null },
      "running",
      null,
    );
    expect(
      (await refusal(jobs.enqueue(context(admin), job, input))).value,
    ).toBe(pending.id);
    await migrator.query(
      "update run set status='failed',finished_at=now() where id=$1",
      [runId],
    );
    expect((await jobs.enqueue(context(admin), job, input)).status).toBe(
      "queued",
    );
  }
});

it("model plans refuse stale catalog membership at enqueue and every poll", async () => {
  const made = await jobs.enqueue(context(admin), "ops_explain", {
    target: "model:model.shop.orders",
  });
  await complete(made, "passed", report("plan"));
  const sync = (
    await migrator.query<{ id: string }>(
      "insert into catalog_sync(git_sha,status,input_hash) values($1,'passed','stale-ops-fixture') returning id",
      ["b".repeat(40)],
    )
  ).rows[0];
  if (!sync) throw new Error("missing sync");
  try {
    for (const operation of [
      () =>
        jobs.enqueue(context(admin), "ops_explain", {
          target: "model:model.shop.orders",
        }),
      () => jobs.request(context(admin), made.request_id),
    ]) {
      const error = await refusal(operation());
      expect(error).toMatchObject({
        code: "ops_stale_plan",
        field: "catalog_sync",
        value: sync.id,
        suggestion: contains("mbr run catalog"),
      });
    }
  } finally {
    await migrator.query("delete from catalog_sync where id=$1", [sync.id]);
  }
});

it("enqueue and inspection audit actions differ and retain the job", async () => {
  const enqueue = context(admin);
  const made = await jobs.enqueue(enqueue, "rollback", ROLLBACK_BODY);
  const poll = context(reader);
  await jobs.request(poll, made.request_id);
  expect(
    (
      await pool.query(
        "select action,reason from audit_event where request_id=$1 order by id",
        [enqueue.requestId],
      )
    ).rows,
  ).toEqual([
    { action: "request", reason: "rollback" },
    { action: "request", reason: "rollback" },
  ]);
  expect(
    (
      await pool.query(
        "select action,reason from audit_event where request_id=$1 order by id",
        [poll.requestId],
      )
    ).rows,
  ).toEqual([
    { action: "read", reason: "rollback" },
    { action: "read", reason: "rollback" },
  ]);
});

it("following the rollback recovery suggestion clears an orphaned slot", async () => {
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  const orphan = await complete(made, "running", null);
  const refusalOfDuplicate = await refusal(
    jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY),
  );
  expect(refusalOfDuplicate.suggestion).toContain("mb ops disk");
  const disk = await jobs.enqueue(context(reader), "ops_disk", {});
  const state = fileURLToPath(
    new URL("../../../../.metrics_book/state/", import.meta.url),
  );
  await mkdir(state, { recursive: true });
  const root = await mkdtemp(join(state, "ops-recovery-"));
  await writeFile(
    join(root, "stack.yml"),
    JSON.stringify({
      format: 4,
      name: "ops_recovery",
      core: "0.1.0",
      warehouse: {
        type: "duckdb",
        settings: { path: "/data/build/build.duckdb" },
      },
      secrets: { provider: "env" },
      schedules: [],
      search: { provider: "openai", model: "text-embedding-3-large" },
      checks: { off: [] },
    }),
  );
  await writeFile(join(root, "secrets.yml"), "[]");
  let stopWorker: (() => Promise<void>) | undefined;
  try {
    stopWorker = await startOpsRecoveryWorker(root, SHA);
    // Wait on the worker record and keep the authenticated status check a single read.
    await expect
      .poll(
        async () => {
          const status = await migrator.query<{ status: string | null }>(
            "select r.status from job_request j left join run r on r.id=j.run_id where j.id=$1",
            [disk.request_id],
          );
          return status.rows[0]?.status ?? "queued";
        },
        { timeout: 180_000, interval: 500 },
      )
      .toBe("passed");
    expect((await jobs.request(context(reader), disk.request_id)).status).toBe(
      "passed",
    );
    expect(
      (await migrator.query("select status from run where id=$1", [orphan]))
        .rows,
    ).toEqual([{ status: "failed" }]);
    expect(
      (await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY)).status,
    ).toBe("queued");
  } finally {
    await stopWorker?.();
    const run = (
      await migrator.query<{ run_id: string }>(
        "select run_id from job_request where id=$1",
        [disk.request_id],
      )
    ).rows[0];
    if (run) runs.push(run.run_id);
    await rm(root, { recursive: true, force: true });
  }
}, 300_000);

it("dataset Cerbos outage refuses the plan and records deny unavailable", async () => {
  const unavailableJobs = createOpsJobs({
    pool,
    act,
    authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
    catalog,
    gitSha: SHA,
  });
  const caller = context(admin);
  await expect(
    unavailableJobs.enqueue(caller, "ops_explain", {
      target: `query:${await trace()}`,
    }),
  ).rejects.toMatchObject({ status: 503, code: "unavailable" });
  expect(
    (
      await pool.query(
        "select decision,status,dataset from audit_event where request_id=$1 and resource_kind='dataset'",
        [caller.requestId],
      )
    ).rows,
  ).toEqual([{ decision: "deny", status: "unavailable", dataset: "orders" }]);
  expect(await queued()).toEqual([]);
});

async function personToken(audience: "api" | "mcp") {
  const signedIn = await oauth.signIn(["admin"]);
  const client = await oauth.register();
  const resource = audience === "api" ? oauth.API : oauth.MCP;
  if (audience === "api")
    await migrator.query(
      "insert into oauth_client_resource(id,client_id,resource_id,created_at) values($1,$2,$3,now())",
      [randomUUID(), client, resource],
    );
  const { code, verifier } = await oauth.approve(
    client,
    signedIn.cookie,
    "metrics:read",
    resource,
  );
  const token = await oauth.redeem(client, code, verifier, resource);
  expect(token.status).toBe(200);
  return authenticated(
    { auth: oauth.auth },
    { authorization: `Bearer ${String((await body(token)).access_token)}` },
    audience,
  );
}

it("each job checks a person, a person's API token, API key, key pair and MCP token", async () => {
  const account = await withApiKeys({ roles: ["admin"] });
  const key = await account.make();
  const pair = await enrolled({ roles: ["admin"] });
  const pairToken = await pair.token();
  expect(pairToken.status).toBe(200);
  const callers = [
    { name: "person", who: admin, mutation: true, read: true },
    {
      name: "person's /api/v1 token (CLI token)",
      who: await personToken("api"),
      mutation: true,
      read: true,
    },
    {
      name: "API key",
      who: await authenticated(account.built, {
        authorization: `Bearer ${key.key}`,
      }),
      mutation: false,
      read: false,
    },
    {
      name: "key pair",
      who: await authenticated(pair.built, {
        authorization: `Bearer ${String((await body(pairToken)).access_token)}`,
      }),
      mutation: false,
      read: false,
    },
    {
      name: "MCP token",
      who: await personToken("mcp"),
      mutation: false,
      read: false,
    },
  ];
  const id = await trace();
  for (const caller of callers)
    for (const [job, input] of [
      ["ops_disk", {}],
      ["ops_explain", { target: `query:${id}` }],
      ["bench", { scale: 1 }],
      ["rollback", ROLLBACK_BODY],
      ["restore_test", { backup_id: "latest" }],
    ] satisfies [OpsJob, unknown][]) {
      const allowed = ["ops_disk", "ops_explain"].includes(job)
        ? caller.read
        : caller.mutation;
      if (allowed) {
        const made = await jobs.enqueue(context(caller.who), job, input);
        expect(made.status, caller.name).toBe("queued");
        await complete(made, "failed", null);
      } else
        await expect(
          jobs.enqueue(context(caller.who), job, input),
          caller.name,
        ).rejects.toMatchObject({ code: "forbidden" });
    }
});

it("model plans require every current dataset at enqueue and each completed poll", async () => {
  const signed = await person(["ops_reader", "viewer"]);
  const account = await withApiKeys({ roles: ["ops_reader"] });
  const key = await account.make();
  const service = await authenticated(account.built, {
    authorization: `Bearer ${key.key}`,
  });
  const target = "model:model.shop.orders";
  const missing = await refusal(
    jobs.enqueue(context(reader), "ops_explain", {
      target: "model:model.shop.absent",
    }),
  );
  await expect(
    jobs.enqueue(context(service), "ops_explain", { target }),
  ).rejects.toMatchObject({ code: "forbidden" });
  for (const caller of [reader])
    expect(
      await refusal(jobs.enqueue(context(caller), "ops_explain", { target })),
    ).toEqual(missing);
  const made = await jobs.enqueue(context(signed.who), "ops_explain", {
    target,
  });
  await complete(made, "passed", report("plan"));
  expect(
    await refusal(jobs.request(context(service), made.request_id)),
  ).toEqual(missing);
  expect(
    (await jobs.request(context(signed.who), made.request_id)).result?.items[0]
      ?.values.plan,
  ).toBe("PRIVATE PLAN");
  try {
    await migrator.query(
      "update catalog_node set datasets=array['orders','finance'] where id='dbt_model:model.shop.orders'",
    );
    expect(
      await refusal(
        jobs.enqueue(context(signed.who), "ops_explain", { target }),
      ),
    ).toEqual(missing);
    const poll = context(signed.who);
    expect(await refusal(jobs.request(poll, made.request_id))).toEqual(missing);
    const audits = await pool.query(
      "select action,resource_id,dataset,decision,status from audit_event where request_id=$1 and resource_kind='dataset' order by dataset",
      [poll.requestId],
    );
    expect(audits.rows).toEqual([
      {
        action: "ops_plan_query",
        resource_id: "finance",
        dataset: "finance",
        decision: "deny",
        status: "forbidden",
      },
      {
        action: "ops_plan_query",
        resource_id: "orders",
        dataset: "orders",
        decision: "allow",
        status: "decided",
      },
    ]);
    await migrator.query(
      "update catalog_node set datasets='{}' where id='dbt_model:model.shop.orders'",
    );
    expect(
      await refusal(jobs.enqueue(context(admin), "ops_explain", { target })),
    ).toEqual(missing);
    expect(
      await refusal(jobs.request(context(admin), made.request_id)),
    ).toEqual(missing);
  } finally {
    await migrator.query(
      "update catalog_node set datasets=array['orders'] where id='dbt_model:model.shop.orders'",
    );
  }
  signed.roles.splice(1);
  await grantAccess(signed.built.access.assignments);
  const revoked = await authenticated(signed.built, { cookie: signed.cookie });
  expect(
    await refusal(jobs.request(context(revoked), made.request_id)),
  ).toEqual(missing);
});

it("one principal gets five read jobs and read saturation never blocks mutation admission", async () => {
  const outcomes = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      jobs.enqueue(context(reader), "ops_disk", {}),
    ),
  );
  expect(
    outcomes.filter((outcome) => outcome.status === "fulfilled"),
  ).toHaveLength(5);
  expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([
    {
      status: "rejected",
      reason: containing({ code: "ops_busy", value: 5 }),
    },
  ]);
  const others = await Promise.all(
    Array.from({ length: 3 }, async () => (await person(["ops_reader"])).who),
  );
  await Promise.all(
    others.flatMap((caller) =>
      Array.from({ length: 5 }, () =>
        jobs.enqueue(context(caller), "ops_disk", {}),
      ),
    ),
  );
  const lock = await migrator.connect();
  try {
    await lock.query("begin");
    await lock.query(
      "select pg_advisory_xact_lock(hashtext('ops_job_admission'))",
    );
    for (const [job, input] of [
      ["rollback", ROLLBACK_BODY],
      ["bench", { scale: 1 }],
      ["restore_test", { backup_id: "latest" }],
    ] satisfies [OpsJob, unknown][])
      expect((await jobs.enqueue(context(admin), job, input)).status).toBe(
        "queued",
      );
  } finally {
    await lock.query("rollback");
    lock.release();
  }
});

it("a pending rollback is unique through running and commit loss returns its known id", async () => {
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  const duplicate = await refusal(
    jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY),
  );
  expect(duplicate).toMatchObject({
    code: "ops_busy",
    field: "request_id",
    value: made.request_id,
  });
  await expect(
    migrator.query(
      "insert into job_request(job,requested_by) values('rollback','duplicate')",
    ),
  ).rejects.toMatchObject({
    code: "23505",
    constraint: "job_request_pending_rollback_uidx",
  });
  const runId = await complete(made, "running", report("rollback"));
  expect(
    (await refusal(jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY)))
      .value,
  ).toBe(made.request_id);
  await migrator.query(
    "update run set status='passed',finished_at=now() where id=$1",
    [runId],
  );
  const upstream = new URL(roleUrl("api_rw"));
  const databasePort = Number(upstream.port);
  const proxy = createServer((socket) => {
    const server = connect(databasePort, upstream.hostname);
    socket.pipe(server);
    let buffered = Buffer.alloc(0);
    server.on("data", (part) => {
      buffered = Buffer.concat([buffered, part]);
      while (
        buffered.length >= 5 &&
        buffered.length >= buffered.readInt32BE(1) + 1
      ) {
        const size = buffered.readInt32BE(1) + 1;
        const packet = buffered.subarray(0, size);
        buffered = buffered.subarray(size);
        if (packet[0] === 67 && packet.subarray(5).toString() === "COMMIT\0") {
          socket.destroy();
          server.destroy();
          return;
        }
        socket.write(packet);
      }
    });
    socket.on("close", () => server.destroy());
    server.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (!address || typeof address === "string")
    throw new Error("proxy has no address");
  upstream.port = String(address.port);
  const lostPool = new pg.Pool({ connectionString: upstream.href });
  try {
    const lost = createOpsJobs({
      pool: lostPool,
      act,
      authorizer,
      catalog,
      gitSha: SHA,
    });
    const error = await refusal(
      lost.enqueue(context(admin), "rollback", ROLLBACK_BODY),
    );
    expect(error).toMatchObject({
      code: "ops_write_uncertain",
      status: 503,
      field: "request_id",
      suggestion: contains("Do not retry"),
    });
    expect(
      (await jobs.request(context(admin), String(error.value))).status,
    ).toBe("queued");
    expect(
      (await refusal(jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY)))
        .value,
    ).toBe(error.value);
    expect(await queued()).toHaveLength(2);
  } finally {
    await lostPool.end();
    await new Promise<void>((resolve) => {
      proxy.close(() => {
        resolve();
      });
    });
  }
});

it("job and actual dataset decisions are recorded without counting as executed queries", async () => {
  const id = await trace();
  const denied = context(reader);
  await expect(
    jobs.enqueue(denied, "ops_explain", { target: `query:${id}` }),
  ).rejects.toMatchObject({ code: "ops_not_found" });
  expect(
    (
      await pool.query(
        "select action,dataset,decision,status from audit_event where request_id=$1 order by id",
        [denied.requestId],
      )
    ).rows,
  ).toEqual([
    {
      action: "request",
      dataset: null,
      decision: "allow",
      status: "decided",
    },
    {
      action: "ops_plan_query",
      dataset: "orders",
      decision: "deny",
      status: "forbidden",
    },
    {
      action: "request",
      dataset: null,
      decision: "allow",
      status: "ops_not_found",
    },
  ]);
  for (const [job, input] of [
    ["bench", { scale: 1 }],
    ["restore_test", { backup_id: "latest" }],
  ] satisfies [OpsJob, unknown][]) {
    const caller = context(admin);
    await jobs.enqueue(caller, job, input);
    expect(
      (
        await pool.query(
          "select action,decision,status from audit_event where request_id=$1 order by id",
          [caller.requestId],
        )
      ).rows,
    ).toEqual([
      { action: "request", decision: "allow", status: "decided" },
      { action: "request", decision: "allow", status: "ok" },
    ]);
  }
});

it("a rollback cannot return an explain report and query SQL never enters queued args", async () => {
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  await complete(made, "passed", report("plan"));
  await expect(
    jobs.request(context(reader), made.request_id),
  ).rejects.toMatchObject({ code: "ops_request_failed" });
  const id = await trace();
  const explain = await jobs.enqueue(context(admin), "ops_explain", {
    target: `query:${id}`,
  });
  expect(
    (await queued()).find((row) => row.id === explain.request_id)?.args,
  ).toEqual({ target: `query:${id}`, dataset: "orders" });
  await expect(
    migrator.query(
      "insert into job_request(job,args,requested_by) values('ops_explain',$1,'invalid')",
      [{ target: `query:${id}`, dataset: "orders", sql: "select synthetic" }],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  for (const dataset of ["", "a".repeat(129), "bad/name"])
    await expect(
      migrator.query(
        "insert into job_request(job,args,requested_by) values('ops_explain',$1,'invalid')",
        [{ target: `query:${id}`, dataset }],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  await migrator.query("delete from query_execution where request_id=$1", [id]);
  await expect(
    jobs.request(context(admin), explain.request_id),
  ).rejects.toMatchObject({ code: "ops_not_found" });
});

it("admin service account cannot enqueue rollback", async () => {
  const account = await withApiKeys({ roles: ["admin"] });
  const key = await account.make();
  const service = await authenticated(account.built, {
    authorization: `Bearer ${key.key}`,
  });
  for (const job of ["rollback", "bench", "restore_test"] as const) {
    await expect(
      jobs.enqueue(
        context(service),
        job,
        job === "bench"
          ? { scale: 1 }
          : job === "restore_test"
            ? { backup_id: "latest" }
            : {},
      ),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
  }
  expect(await queued()).toEqual([]);
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  expect(made).toEqual({
    request_id: stringMatcher,
    run_id: null,
    status: "queued",
    result: null,
  });
  expect(await queued()).toEqual([
    {
      id: made.request_id,
      job: "rollback",
      args: ROLLBACK_BODY,
      trigger: "manual",
      requested_by: admin.principal.id,
    },
  ]);
  await expect(
    jobs.enqueue(context(reader), "rollback", ROLLBACK_BODY),
  ).rejects.toMatchObject({ code: "forbidden" });
});

it("hides historical plans at release and refuses new plans when a source becomes row protected", async () => {
  const signed = await person(["ops_reader", "viewer"]);
  const id = await trace();
  const request = await jobs.enqueue(context(signed.who), "ops_explain", {
    target: `query:${id}`,
  });
  await complete(request, "passed", report("plan"));
  expect(
    (await jobs.request(context(signed.who), request.request_id)).result,
  ).toEqual(reportMatcher("plan"));
  const protectedJobs = createOpsJobs({
    pool,
    act,
    authorizer,
    gitSha: SHA,
    catalog: {
      ...catalog,
      rowRules: () => [{ field: "order.country", attribute: "markets" }],
    },
  });
  await expect(
    protectedJobs.request(context(signed.who), request.request_id),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    protectedJobs.enqueue(context(signed.who), "ops_explain", {
      target: `query:${id}`,
    }),
  ).rejects.toMatchObject({ status: 404 });
});
it("hides the plan of a query whose caller saw a tag in the clear that this reader sees masked", async () => {
  const signed = await person(["ops_reader", "viewer"]);
  const unmasked = await person(["ops_reader", "viewer", "pii_reader"]);
  const id = await trace();
  const explain = (who: OpsContext) =>
    jobs.enqueue(context(who), "ops_explain", { target: `query:${id}` });
  const request = await explain(signed.who);
  await complete(request, "passed", report("plan"));
  await migrator.query("update audit_event set after=$2 where request_id=$1", [
    id,
    JSON.stringify({ unmasked: ["pii"], masked: [] }),
  ]);
  await expect(
    jobs.request(context(signed.who), request.request_id),
  ).rejects.toMatchObject({ status: 404 });
  await expect(explain(signed.who)).rejects.toMatchObject({ status: 404 });
  expect((await explain(unmasked.who)).request_id).toEqual(expect.any(String));
});
it("completed query plan disappears after dataset access is revoked", async () => {
  const signed = await person(["ops_reader", "viewer"]);
  const id = await trace();
  const made = await jobs.enqueue(context(signed.who), "ops_explain", {
    target: `query:${id}`,
  });
  expect((await queued())[0]?.args).toEqual({
    target: `query:${id}`,
    dataset: "orders",
  });
  const runId = await complete(made, "passed", report("plan"));
  expect(
    (await jobs.request(context(signed.who), made.request_id)).result,
  ).toEqual(reportMatcher("plan"));
  signed.roles.splice(1);
  await grantAccess(signed.built.access.assignments);
  const revoked = await authenticated(signed.built, { cookie: signed.cookie });
  const missing = await refusal(jobs.request(context(revoked), randomUUID()));
  expect(
    await refusal(jobs.request(context(revoked), made.request_id)),
  ).toEqual(missing);
  expect(
    await refusal(
      jobs.enqueue(context(revoked), "ops_explain", { target: `query:${id}` }),
    ),
  ).toEqual(missing);
  expect(
    await refusal(
      jobs.enqueue(context(revoked), "ops_explain", {
        target: `query:${randomUUID()}`,
      }),
    ),
  ).toEqual(missing);
  const work = createOpsWork({ pool, act, gitSha: SHA, authorizer, catalog });
  expect(JSON.stringify(await work.run(context(revoked), runId))).not.toContain(
    "PRIVATE",
  );
  expect(
    JSON.stringify(await work.top(context(revoked), new Map())),
  ).not.toContain("PRIVATE");
});
function reportMatcher(kind = "storage") {
  return { ...report(kind), as_of: stringMatcher };
}

it("twenty pending requests cannot be exceeded concurrently", async () => {
  const readers = await Promise.all(
    Array.from({ length: 5 }, async () => (await person(["ops_reader"])).who),
  );
  const outcomes = await Promise.allSettled(
    Array.from({ length: 21 }, (_, index) =>
      jobs.enqueue(context(readers[index % 5] ?? reader), "ops_disk", {}),
    ),
  );
  expect(
    outcomes.filter((outcome) => outcome.status === "fulfilled"),
  ).toHaveLength(20);
  expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([
    {
      status: "rejected",
      reason: containing({ code: "ops_busy", value: 20 }),
    },
  ]);
  const rows = await queued();
  expect(rows).toHaveLength(20);
  const first = rows[0];
  const second = rows[1];
  if (!first || !second) throw new Error("missing queue rows");
  await complete(
    { request_id: first.id, run_id: null, status: "queued", result: null },
    "running",
  );
  await expect(
    jobs.enqueue(context(readers[4] ?? reader), "ops_disk", {}),
  ).rejects.toMatchObject({ code: "ops_busy" });
  await complete({
    request_id: second.id,
    run_id: null,
    status: "queued",
    result: null,
  });
  await jobs.enqueue(context(reader), "ops_disk", {});
  expect(await queued()).toHaveLength(21);
});

it("audit lock failures refuse before insertion and identify a committed request without retry", async () => {
  const lock = await migrator.connect();
  try {
    await lock.query("begin");
    await lock.query("lock audit_event in access exclusive mode");
    await expect(
      jobs.enqueue(context(reader), "ops_disk", {}),
    ).rejects.toMatchObject({ status: 503, code: "unavailable" });
    expect(await queued()).toEqual([]);
    await lock.query("rollback");
    await lock.query("begin");
    await lock.query("lock job_request in access exclusive mode");
    const pending = refusal(jobs.enqueue(context(reader), "ops_disk", {}));
    await expect
      .poll(
        async () =>
          (
            await lock.query<{ blocked: boolean }>(
              "select exists(select 1 from pg_locks where relation='job_request'::regclass and database=(select oid from pg_database where datname=current_database()) and not granted) as blocked",
            )
          ).rows[0]?.blocked,
      )
      .toBe(true);
    // The decision is durable before the insert waits. Block only its result audit.
    const auditLock = await migrator.connect();
    try {
      await auditLock.query("begin");
      await auditLock.query("lock audit_event in access exclusive mode");
      await lock.query("commit");
      const error = await pending;
      const rows = await queued();
      expect(rows).toHaveLength(1);
      expect(error).toMatchObject({
        status: 503,
        code: "ops_write_uncertain",
        field: "request_id",
        value: rows[0]?.id,
        suggestion: contains(`mb ops request ${rows[0]?.id ?? "missing"}`),
      });
      await auditLock.query("rollback");
      expect(
        (await jobs.request(context(reader), String(error.value))).status,
      ).toBe("queued");
      expect(await queued()).toHaveLength(1);
    } finally {
      await auditLock.query("rollback");
      auditLock.release();
    }
  } finally {
    await lock.query("rollback");
    lock.release();
  }
});

it("only closed fixed job bodies enter the queue", async () => {
  const invalid: [OpsJob, unknown][] = [
    ["ops_disk", { requested_by: "spoof" }],
    ["rollback", { argv: [] }],
    [
      "ops_explain",
      { target: "model:model.shop.orders", sql: "select caller" },
    ],
    ["ops_explain", { target: "query:invalid" }],
    ["ops_explain", { target: "model:" + "a".repeat(256) }],
    ["bench", { scale: NaN }],
    ["bench", { scale: Infinity }],
    ["bench", { scale: true }],
    ["bench", { scale: 0 }],
    ["bench", { scale: 10.1 }],
    ["restore_test", {}],
    ["restore_test", { backup_id: "../backup" }],
    ["restore_test", { backup_id: `20260230T120000Z-${randomUUID()}` }],
    ["ops_disk", null],
    ["ops_disk", []],
  ];
  for (const [job, input] of invalid) {
    expect(
      await refusal(jobs.enqueue(context(admin), job, input)),
    ).toMatchObject({
      code: "ops_invalid_input",
      field: stringMatcher,
      rule: stringMatcher,
      suggestion: stringMatcher,
    });
  }
  expect(await queued()).toEqual([]);
  for (const [job, input] of [
    ["bench", { scale: 10 }],
    ["restore_test", { backup_id: "latest" }],
    ["restore_test", { backup_id: `20260228T120000Z-${randomUUID()}` }],
    ["ops_explain", { target: "model:model.shop.orders" }],
  ] satisfies [OpsJob, unknown][]) {
    const accepted = await jobs.enqueue(context(admin), job, input);
    await complete(accepted, "failed", null);
  }
  const rows = await queued();
  expect(rows.find((row) => row.job === "bench")?.trigger).toBe("bench");
  expect(rows.find((row) => row.job === "ops_explain")?.args).toEqual({
    target: "model:model.shop.orders",
  });
});

it("query explain needs a successful recent correlated trace at enqueue and every poll", async () => {
  const id = await trace();
  const made = await jobs.enqueue(context(admin), "ops_explain", {
    target: `query:${id}`,
  });
  await complete(made, "passed", report("plan"));
  const missing = await refusal(jobs.request(context(admin), randomUUID()));
  await migrator.query(
    "update query_execution set at=now()-interval '30 days' where request_id=$1",
    [id],
  );
  expect(await refusal(jobs.request(context(admin), made.request_id))).toEqual(
    missing,
  );
  expect(
    await refusal(
      jobs.enqueue(context(admin), "ops_explain", { target: `query:${id}` }),
    ),
  ).toEqual(missing);
  await migrator.query(
    "update query_execution set at=now() where request_id=$1",
    [id],
  );
  await migrator.query(
    "update audit_event set status='error' where request_id=$1",
    [id],
  );
  expect(await refusal(jobs.request(context(admin), made.request_id))).toEqual(
    missing,
  );
  await expect(
    jobs.enqueue(context(admin), "ops_explain", { target: `query:${id}` }),
  ).rejects.toMatchObject({ code: "ops_not_found" });
});

it("inspection reports actual states, refuses missing results and redacts terminal failure", async () => {
  const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
  expect(await jobs.request(context(reader), made.request_id)).toEqual(made);
  const runId = await complete(made, "running", report("rollback"));
  expect(await jobs.request(context(reader), made.request_id)).toEqual({
    ...made,
    run_id: runId,
    status: "running",
  });
  await migrator.query("update run set status='passed' where id=$1", [runId]);
  expect((await jobs.request(context(reader), made.request_id)).result).toEqual(
    reportMatcher("rollback"),
  );
  await migrator.query("delete from run_step where run_id=$1", [runId]);
  await expect(
    jobs.request(context(reader), made.request_id),
  ).rejects.toMatchObject({ code: "ops_request_failed" });
  for (const status of ["failed", "skipped"]) {
    await migrator.query("update run set status=$2 where id=$1", [
      runId,
      status,
    ]);
    const inspected = await jobs.request(context(reader), made.request_id);
    expect(inspected.status).toBe(status);
    expect(inspected.result?.checks).toContainEqual(
      expect.objectContaining({
        code: "ops_request_failed",
        passed: false,
        evidence: "failed",
      }),
    );
    expect(JSON.stringify(inspected)).not.toContain("PRIVATE");
  }
  const viewer = (await person(["viewer"])).who;
  await expect(
    jobs.request(context(viewer), randomUUID()),
  ).rejects.toMatchObject({ code: "forbidden" });
});

it("polling returns only the fixed rollback uncertainty check", async () => {
  for (const error of [
    "rollback_switch_uncertain: switch may have landed",
    "RollbackError: rollback_switch_uncertain: switch may have landed",
    "PRIVATE ERROR with rollback_switch_uncertain in unrelated driver text",
  ]) {
    const made = await jobs.enqueue(context(admin), "rollback", ROLLBACK_BODY);
    const runId = await complete(made, "failed", null);
    await migrator.query("update run set error=$2 where id=$1", [runId, error]);
    const inspected = await jobs.request(context(reader), made.request_id);
    const code = error.startsWith("PRIVATE")
      ? "ops_request_failed"
      : "rollback_switch_uncertain";
    expect(inspected.result?.checks).toEqual([
      containing({ code, field: "run", passed: false, evidence: "failed" }),
    ]);
    if (code === "rollback_switch_uncertain")
      expect(inspected.result?.checks[0]?.suggestion).toBe(
        "Read the current run with mb ops rollback --json, decide again and pass --expect <run_id> to reconcile the saved intent.",
      );
    expect(JSON.stringify(inspected)).not.toContain("PRIVATE");
    expect(JSON.stringify(inspected)).not.toContain(error);
  }
  const made = await jobs.enqueue(context(reader), "ops_disk", {});
  const runId = await complete(made, "failed", null);
  await migrator.query("update run set error=$2 where id=$1", [
    runId,
    "RollbackError: rollback_switch_uncertain: switch may have landed",
  ]);
  expect(
    (await jobs.request(context(reader), made.request_id)).result?.checks[0]
      ?.code,
  ).toBe("ops_request_failed");
});

it("a failed benchmark shows its reason only when the warehouse refused it", async () => {
  const made = await jobs.enqueue(context(admin), "bench", { scale: 0.1 });
  const refused = {
    ...report("benchmark"),
    items: [],
    checks: [
      {
        code: "benchmark_warehouse_bills",
        field: "warehouse.type",
        value: "bigquery",
        rule: "This warehouse bills each query.",
        passed: false,
        suggestion: "Run it on a duckdb copy.",
        evidence: "failed" as const,
      },
    ],
  };
  const run = await complete(made, "failed", refused);
  const shown = async (error: string) => {
    await migrator.query("update run set error=$2 where id=$1", [run, error]);
    const { result } = await jobs.request(context(admin), made.request_id);
    return result?.checks.map((check) => check.code);
  };

  expect(
    await shown("WarehouseRefusal: benchmark_warehouse_bills: It bills."),
  ).toEqual(["benchmark_warehouse_bills"]);
  for (const error of [
    "PRIVATE ERROR",
    "WarehouseRefusal: publish_foreign_marts: PRIVATE",
    "PRIVATE WarehouseRefusal: benchmark_warehouse_bills: It bills.",
  ])
    expect(await shown(error)).toEqual(["ops_request_failed"]);

  // A run from before the reason was kept, or one that left anything else.
  const other = { ...refused.checks[0], code: "PRIVATE" };
  for (const result of [
    null,
    { ...refused, items: report("benchmark").items },
    { ...refused, checks: [other] },
    { ...refused, checks: [...refused.checks, other] },
  ]) {
    await migrator.query("delete from run_step where run_id=$1", [run]);
    if (result !== null)
      await migrator.query(
        "insert into run_step(run_id,kind,name,started_at,wall_ms,status,detail) values($1,'ops','result',now(),1,'passed',$2)",
        [run, { result }],
      );
    expect(
      await shown("WarehouseRefusal: benchmark_warehouse_bills: It bills."),
    ).toEqual(["ops_request_failed"]);
  }
});

it("inspection refuses malformed or ambiguous results and orders scalar reports", async () => {
  const made = await jobs.enqueue(context(reader), "ops_disk", {});
  const runId = await complete(made);
  for (const invalid of [
    {
      ...report(),
      items: Array.from({ length: 101 }, () => report().items[0]),
    },
    {
      ...report(),
      items: [{ kind: "plan", name: "bad", values: { nested: {} } }],
    },
    {
      ...report(),
      checks: [
        {
          code: "missing",
          field: "transform",
          value: null,
          rule: "required",
          passed: true,
          suggestion: "retry",
          evidence: "missing",
        },
      ],
    },
  ]) {
    await migrator.query("update run_step set detail=$2 where run_id=$1", [
      runId,
      { result: invalid },
    ]);
    await expect(
      jobs.request(context(reader), made.request_id),
    ).rejects.toMatchObject({ code: "ops_request_failed" });
  }
  const valid = {
    ...report(),
    items: [
      {
        kind: "storage",
        name: "z",
        values: { z: null, a: "9007199254740993" },
      },
      { kind: "storage", name: "a", values: { bytes: 1 } },
    ],
  };
  await migrator.query("update run_step set detail=$2 where run_id=$1", [
    runId,
    { result: valid },
  ]);
  const result = (await jobs.request(context(reader), made.request_id)).result;
  expect(result?.items.map((item) => item.name)).toEqual(["a", "z"]);
  expect(Object.keys(result?.items[1]?.values ?? {})).toEqual(["a", "z"]);
  await migrator.query(
    "insert into run_step(run_id,kind,name,started_at,wall_ms,status,detail) values($1,'ops','result',now(),1,'passed',$2)",
    [runId, { result: valid }],
  );
  await expect(
    jobs.request(context(reader), made.request_id),
  ).rejects.toMatchObject({ code: "ops_request_failed" });
});
