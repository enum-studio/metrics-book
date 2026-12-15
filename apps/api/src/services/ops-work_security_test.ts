import { datasetAttributes } from "../../test/project-catalog.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { createRateLimiter } from "./rate-limit.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  build,
  signIn,
  withApiKeys,
  authorizer,
  migrator,
  pool,
} from "../../test/service-account.js";
import { publishRecordRowPolicy } from "../../test/records.js";
import { roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { recordTypeResource } from "../access/page-catalog.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { createAuditLog } from "../audit/audit-log.js";
import type { OpsContext, OpsReport } from "./ops-contracts.js";
import { createOpsAction } from "./ops-action.js";
import { createOpsWork } from "./ops-work.js";
import { servedRun } from "./freshness.js";
import { opsTopReport } from "../ops/components.js";

const SHA = "a".repeat(40);
const sharedMigratorUrl = await vi.hoisted(async () => {
  const database = await import("../../test/database.js");
  const shared = database.roleUrl("migrator");
  await database.isolateDatabase("ops_work");
  return shared;
});
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  statement_timeout: 30_000,
  lock_timeout: 150,
});
const evidencePool = new pg.Pool({
  connectionString: roleUrl("api_rw"),
  statement_timeout: 30_000,
});
const act = createOpsAction({
  limiter: createRateLimiter(pool),
  authorizer,
  audit: createAuditLog(auditPool, pool),
});
const catalog = {
  names: () => ["finance", "sales"],
  attributes: (name: string) =>
    Promise.resolve(
      name === "finance"
        ? datasetAttributes(["domain:finance"])
        : name === "sales"
          ? datasetAttributes(["domain:sales"])
          : null,
    ),
};
const work = createOpsWork({
  pool: evidencePool,
  act,
  gitSha: SHA,
  authorizer,
  catalog,
});
const runs: string[] = [];
const requests: string[] = [];
let reader: OpsContext;
const context = (principal: OpsContext["principal"]): OpsContext => {
  const requestId = randomUUID();
  requests.push(requestId);
  return { principal, requestId };
};
async function snapshotRead(read: () => Promise<OpsReport>, id: string) {
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query("lock run_step in access exclusive mode");
  const pending = read();
  try {
    await expect
      .poll(() =>
        lock.query(
          "select exists(select 1 from pg_locks where relation='run_step'::regclass and database=(select oid from pg_database where datname=current_database()) and not granted) as blocked",
        ),
      )
      .toMatchObject({ rows: [{ blocked: true }] });
    await lock.query("update run_step set wall_ms=wall_ms+1 where run_id=$1", [
      id,
    ]);
    await lock.query("commit");
    return await pending;
  } finally {
    await lock.query("rollback");
    lock.release();
  }
}
const auditEvents = async (context: OpsContext) =>
  (
    await pool.query<{ event: string }>(
      "select decision||'/'||status||'/'||coalesce(reason,'') as event from audit_event where request_id=$1",
      [context.requestId],
    )
  ).rows.map((row) => row.event);
async function authenticated(
  built: ReturnType<typeof build>,
  headers: Record<string, string>,
) {
  const authenticate = createAuthenticate(built.auth, null);
  let result: OpsContext | undefined;
  const route = new Hono();
  route.get("/", async (c) => {
    result = context(
      await authenticate(c, resourcesFor(new URL("http://localhost:3000")).api),
    );
    return c.text("ok");
  });
  expect(
    (await route.request("http://localhost:3000/", { headers })).status,
  ).toBe(200);
  if (!result) throw new Error("authentication produced no principal");
  return result;
}
async function person(roles: string[]) {
  const built = build([]);
  return authenticated(built, { cookie: await signIn(built, roles) });
}
async function seed(
  wall: number,
  options: {
    job?: string;
    trigger?: string;
    age?: number;
    sha?: string;
    scale?: number;
    status?: string;
    name?: string;
    kind?: string;
  } = {},
) {
  const id = randomUUID();
  runs.push(id);
  await migrator.query(
    `insert into run (id, job, trigger, git_sha, scale, started_at, finished_at, status)
    values ($1,$2,$3,$4,$5,now()-$6::interval,now()-$6::interval,$7)`,
    [
      id,
      options.job ?? "transform",
      options.trigger ?? "manual",
      options.sha ?? SHA,
      options.scale ?? null,
      `${String(options.age ?? 0)} hours`,
      options.status ?? "passed",
    ],
  );
  await step(
    id,
    options.name ?? "model.shop.orders",
    options.kind ?? "dbt_model",
    wall,
  );
  return id;
}
async function step(id: string, name: string, kind: string, wall: number) {
  await migrator.query(
    `insert into run_step (run_id,name,kind,started_at,wall_ms,cpu_ms,peak_rss_bytes,status,detail,log_tail)
    values ($1,$2,$3,now(),$4,null,null,'passed',$5,'PRIVATE LOG')`,
    [
      id,
      name,
      kind,
      wall,
      {
        original_file_path: "transform/models/orders.sql",
        sql: "PRIVATE SQL",
        result: "PRIVATE RESULT",
        system_peak_buffer_memory: 999,
      },
    ],
  );
}
beforeAll(async () => {
  reader = await person(["ops_reader"]);
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets) values ('dimension:finance.customer_id','dimension','semantic','customer_id',array['finance']),('dimension:sales.customer_id','dimension','semantic','customer_id',array['sales'])",
  );
});
it("top shows waiting prune exclusions without private plan evidence", async () => {
  const id = await seed(5, { job: "chain", kind: "prune", name: "prune plan" });
  try {
    await migrator.query("update run_step set detail=$2 where run_id=$1", [
      id,
      {
        exclusions: [
          {
            object: "raw_sample_ecommerce.personal",
            reason: "prune_relations",
          },
        ],
        previous: "PRIVATE MANIFEST",
        statements: ["PRIVATE SQL"],
      },
    ]);
    for (let index = 0; index < 120; index++) {
      await step(id, `slow_${String(index)}`, "dbt_model", 10000 + index);
    }
    const report = await work.top(reader, new Map());
    expect(report.items.filter((item) => item.kind !== "prune")).toHaveLength(
      100,
    );
    expect(
      report.items.find((item) => item.kind === "prune")?.values,
    ).toMatchObject({
      exclusions: "prune_relations",
      objects: "raw_sample_ecommerce.personal",
    });
    expect(JSON.stringify(report)).not.toContain("PRIVATE");
  } finally {
    await migrator.query("delete from run where id=$1", [id]);
  }
});
it("top bounds measurements and prune notices within its wire contract", async () => {
  const id = await seed(5, { kind: "prune", name: "prune plan" });
  try {
    for (let index = 0; index < 120; index++) {
      await step(id, `slow_${String(index)}`, "dbt_model", 10000 + index);
      await step(id, `prune_${String(index)}`, "prune", index);
    }
    const report = await work.top(reader, new Map());
    expect(opsTopReport.safeParse(report).success).toBe(true);
    expect(report.items.filter((item) => item.kind !== "prune")).toHaveLength(
      100,
    );
    expect(report.items.filter((item) => item.kind === "prune")).toHaveLength(
      100,
    );
  } finally {
    await migrator.query("delete from run where id=$1", [id]);
  }
});
it("top says how many prune notices it dropped past the hundredth", async () => {
  const id = await seed(5, { kind: "prune", name: "prune plan" });
  try {
    // The seeded "prune plan" step is the 101st notice.
    for (let index = 0; index < 100; index++)
      await step(id, `prune_${String(index)}`, "prune", index);
    const report = await work.top(reader, new Map());
    expect(report.items.filter((item) => item.kind === "prune")).toHaveLength(
      100,
    );
    expect(
      report.checks.find((check) => check.code === "prune_notices_dropped"),
    ).toMatchObject({ field: "prune", value: 1, passed: false });
  } finally {
    await migrator.query("delete from run where id=$1", [id]);
  }
});
it("bench publishes neither replace freshness nor enter live top", async () => {
  const firstRun = runs.length;
  try {
    const live = await seed(7000, {
      job: "chain",
      kind: "publish",
      name: "live_publish",
    });
    await seed(9000, {
      job: "bench",
      trigger: "bench",
      scale: 1,
      kind: "publish",
      name: "bench_publish",
    });
    expect((await servedRun(evidencePool))?.run_id).toBe(live);
    const report = await work.top(reader, new Map());
    expect(report.items.some((item) => item.name === "bench_publish")).toBe(
      false,
    );
    expect(report.items.some((item) => item.name === "live_publish")).toBe(
      true,
    );
  } finally {
    await migrator.query("delete from run where id = any($1::uuid[])", [
      runs.slice(firstRun),
    ]);
  }
});
afterAll(async () => {
  await migrator.query(
    "delete from embedding_usage where run_id = any($1::uuid[])",
    [runs],
  );
  await migrator.query(
    "delete from catalog_sync where run_id = any($1::uuid[])",
    [runs],
  );
  await migrator.query("delete from run where id = any($1::uuid[])", [runs]);
  await migrator.query(
    "delete from audit_event where request_id = any($1::uuid[])",
    [requests],
  );
  await migrator.query("delete from catalog_node where id=any($1::text[])", [
    ["dimension:finance.customer_id", "dimension:sales.customer_id"],
  ]);
  await Promise.all([auditPool.end(), evidencePool.end()]);
});
it("excludes stray evidence in the reused shared database", async () => {
  const shared = new pg.Client({ connectionString: sharedMigratorUrl });
  const id = randomUUID();
  await shared.connect();
  try {
    await shared.query(
      "insert into run (id,job,trigger,git_sha,status) values ($1,'transform','manual',$2,'passed')",
      [id, SHA],
    );
    await shared.query(
      "insert into run_step (run_id,name,kind,started_at,wall_ms,status) values ($1,'stray','dbt_model',now(),999,'passed')",
      [id],
    );
    await shared.query(
      "insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms) values ('person','stray','api',$1,'query','dataset','stray','allow','ok',999)",
      [id],
    );
    await shared.query(
      "insert into embedding_usage (provider,model,tokens,cost_micro_usd,purpose,tokens_estimated,duration_ms,run_id) values ('openai','stray',1,999,'document',false,999,$1)",
      [id],
    );
    expect((await work.top(reader, new Map())).items).toEqual([]);
  } finally {
    await shared.query("delete from embedding_usage where run_id=$1", [id]);
    await shared.query("delete from run where id=$1", [id]);
    await shared.query("delete from audit_event where request_id=$1", [id]);
    await shared.end();
  }
});
it("counts each query and model wall once", async () => {
  const id = await seed(600);
  await step(id, "model.shop.customers", "dbt_model", 400);
  await step(id, "build", "dbt_build", 1000);
  await step(id, "source_proof:shop", "dlt_pipeline", 2000);
  await step(id, "result", "ops", 2000);
  await step(id, "shop", "dlt_pipeline", 500);
  await step(id, "shop.orders", "dlt_resource", 300);
  await step(id, "shop.customers", "dlt_resource", 200);
  await migrator.query(
    "update run_step set cpu_ms=100,peak_rss_bytes=200 where run_id=$1 and name='build'",
    [id],
  );
  await step(id, "repeated", "dlt_resource", 1);
  await step(id, "repeated", "dlt_resource", 2);
  await migrator.query(
    "update run_step set peak_rss_bytes=100 where run_id=$1 and name='repeated'",
    [id],
  );
  const queryId = randomUUID();
  requests.push(queryId);
  await migrator.query(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms,dataset)
    select 'person','sample','api',$1,'query','dataset','orders','allow',status,50,'orders'
    from unnest(array['decided','ok']) status`,
    [queryId],
  );
  await migrator.query(
    `insert into embedding_usage (provider,model,tokens,cost_micro_usd,purpose,tokens_estimated,duration_ms,run_id)
    values ('openai','sample',1,9007199254740993,'document',false,20,$1)`,
    [id],
  );
  const report = await work.top(reader, new Map());
  expect(
    report.items
      .filter((item) => item.kind === "dbt_model")
      .reduce((sum, item) => sum + Number(item.values.wall_ms), 0),
  ).toBe(1000);
  expect(report.items.find((item) => item.kind === "query")?.values.count).toBe(
    1,
  );
  expect(
    report.items.find((item) => item.kind === "embedding")?.values
      .cost_micro_usd,
  ).toBe("9007199254740993");
  expect(
    report.items.find((item) => item.kind === "parent_measurement")?.values
      .wall_ms,
  ).toBeNull();
  expect(
    report.items
      .filter((item) => item.kind === "dbt_model")
      .every((item) => item.values.peak_rss_bytes === null),
  ).toBe(true);
  expect(
    report.items.find((item) => item.name === "repeated")?.values,
  ).toMatchObject({ wall_ms: 3, peak_rss_bytes: 100, count: 2 });
  expect(
    report.items
      .filter((item) => item.kind === "dlt_resource")
      .reduce((sum, item) => sum + Number(item.values.wall_ms), 0),
  ).toBe(503);
  expect(
    report.items.find((item) => item.name === "build")?.values,
  ).toMatchObject({ wall_ms: null, cpu_ms: 100, peak_rss_bytes: 200 });
  expect(JSON.stringify(report)).not.toContain("PRIVATE");
  expect(JSON.stringify(report)).not.toContain("source_proof");
});
it("a run's steps include publishing and lineage, longest first", async () => {
  const id = await seed(1, { job: "chain" });
  await step(id, "publish", "publish", 900);
  await step(id, "lineage", "lineage", 500);
  await step(id, "model.shop.orders", "dbt_model", 700);
  await step(id, "dbt build", "dbt_build", 5000);
  const report = await work.run(reader, id);
  expect(
    report.items
      .filter((item) => item.values.wall_ms !== undefined)
      .filter((item) =>
        ["publish", "lineage", "dbt_model", "dbt_build"].includes(item.kind),
      )
      .map((item) => item.kind),
  ).toEqual(["publish", "dbt_model", "lineage"]);
});
it("real Cerbos denial prevents evidence reads", async () => {
  const viewer = await person(["viewer"]);
  const blocked = context(reader.principal);
  const queries = vi.spyOn(pg.Client.prototype, "query");
  const lock = await migrator.connect();
  try {
    await lock.query("begin");
    await lock.query("lock run_step in access exclusive mode");
    await expect(work.top(viewer, new Map())).rejects.toMatchObject({
      code: "forbidden",
      field: "permission",
    });
    await expect(work.top(blocked, new Map())).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
    });
    expect(queries).toHaveBeenCalledWith("set local statement_timeout = '5s'");
    expect(await auditEvents(blocked)).toContain("allow/error/");
  } finally {
    queries.mockRestore();
    await lock.query("rollback");
    lock.release();
  }
  expect(
    (
      await pool.query(
        "select decision,status from audit_event where request_id=$1",
        [viewer.requestId],
      )
    ).rows,
  ).toEqual([{ decision: "deny", status: "forbidden" }]);
  expect((await work.top(reader, new Map())).git_sha).toBe(SHA);
});
it("audit locks refuse work and its answer", async () => {
  const lock = await migrator.connect();
  let performed = false;
  try {
    await lock.query("begin");
    await lock.query("lock audit_event in access exclusive mode");
    await expect(
      act(reader, "read", "top", () => {
        performed = true;
        return Promise.resolve();
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(performed).toBe(false);
    await lock.query("rollback");
    await expect(
      act(reader, "read", "top", async () => {
        await lock.query("begin");
        await lock.query("lock audit_event in access exclusive mode");
        return "private";
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
  } finally {
    await lock.query("rollback");
    lock.release();
  }
});
it("run median excludes bench and selected run", async () => {
  const name = `model.shop.median_${randomUUID()}`;
  for (const wall of [100, 200, 900]) await seed(wall, { name, age: 1 });
  await seed(9999, { name, age: 1, job: "bench", trigger: "bench", scale: 1 });
  await seed(9999, { name, age: 1, job: "load" });
  await seed(9999, { name, age: 1, status: "failed" });
  await seed(9999, { name, age: 169 });
  const id = await seed(1000, { name });
  await step(id, "zero", "dlt_resource", 50);
  await seed(0, { name: "zero", kind: "dlt_resource", age: 1 });
  const report = await snapshotRead(() => work.run(reader, id), id);
  expect(await auditEvents(reader)).toContain(`allow/ok/${id}`);
  expect(JSON.stringify(report)).not.toContain("PRIVATE");
  expect(report.items.find((item) => item.name === name)?.values).toMatchObject(
    {
      median_wall_ms: 200,
      sample_count: 3,
      change_ms: 800,
      change_percent: 400,
      git_sha: SHA,
      scale: null,
      repo_path: "transform/models/orders.sql",
    },
  );
  expect(
    report.items.find((item) => item.name === "zero")?.values,
  ).toMatchObject({ median_wall_ms: 0, sample_count: 1, change_percent: null });
  const bench = await seed(800, {
    name,
    job: "bench",
    trigger: "bench",
    scale: 2,
  });
  await seed(300, { name, job: "bench", trigger: "bench", scale: 2, age: 1 });
  await seed(900, { name, job: "bench", trigger: "bench", scale: 1, age: 1 });
  const benchReport = await work.run(reader, bench);
  expect(JSON.stringify(benchReport)).not.toContain("PRIVATE");
  expect(benchReport.items[0]?.values).toMatchObject({
    median_wall_ms: 300,
    sample_count: 1,
    scale: "2",
  });
});
it("diff follows exact deployed SHA chronology and matching scale", async () => {
  const previous = "b".repeat(40);
  const target = "c".repeat(40);
  const deploy = async (sha: string, wall: number, age: number) => {
    const id = await seed(wall, { sha, age, trigger: "deploy" });
    await migrator.query(
      `insert into catalog_sync (run_id,git_sha,started_at,finished_at,status)
      select id,git_sha,started_at,finished_at,'passed' from run where id=$1`,
      [id],
    );
    return id;
  };
  await deploy(previous, 100, 3);
  const targetId = await deploy(target, 250, 2);
  await seed(9999, { sha: "d".repeat(40), age: 2.5 });
  const report = await snapshotRead(() => work.diff(reader, target), targetId);
  expect(await auditEvents(reader)).toContain(`allow/ok/${target}`);
  expect(JSON.stringify(report)).not.toContain("PRIVATE");
  expect(report.git_sha).toBe(target);
  expect(report.items[0]?.values).toMatchObject({
    previous_git_sha: previous,
    change_ms: 150,
    change_percent: 150,
  });
  await expect(work.diff(reader, previous)).rejects.toMatchObject({
    code: "ops_no_evidence",
  });
  await expect(work.diff(reader, "c".repeat(8))).rejects.toMatchObject({
    code: "ops_invalid_input",
  });
});
it("diff excludes startup noop anchors and retains measured deployments", async () => {
  const previous = "e".repeat(40);
  const target = "f".repeat(40);
  for (const [sha, age] of [
    [previous, "4 hours"],
    [target, "3 minutes"],
  ]) {
    const id = randomUUID();
    runs.push(id);
    await migrator.query(
      `insert into run (id,job,trigger,git_sha,started_at,finished_at,status)
      values ($1,'noop','deploy',$2,now()-$3::interval,now()-$3::interval,'passed')`,
      [id, sha, age],
    );
  }
  await expect(work.diff(reader, target)).rejects.toMatchObject({
    code: "ops_no_evidence",
  });
  await seed(100, { sha: previous, age: 0.2, trigger: "deploy" });
  await seed(250, { sha: target, age: 0.1, trigger: "deploy" });
  const report = await work.diff(reader, target);
  expect(report.items).toHaveLength(1);
  expect(report.items[0]?.values).toMatchObject({
    previous_git_sha: previous,
    change_ms: 150,
    change_percent: 150,
  });
});
it("bounds input and ranking and reports quiet windows", async () => {
  await expect(
    work.top(reader, new Map([["x".repeat(1000), ["1"]]])),
  ).rejects.toMatchObject({ field: "query", value: "x".repeat(120) });
  for (const query of [
    new Map([["since", ["0h"]]]),
    new Map([["since", ["721h"]]]),
    new Map([["sort", ["sql"]]]),
    new Map([["since", ["1h", "2h"]]]),
  ])
    await expect(work.top(reader, query)).rejects.toMatchObject({
      code: "ops_invalid_input",
      field: query.keys().next().value,
    });
  await migrator.query(
    `update run_step set started_at=now()-interval '2 hours' where run_id=any($1::uuid[])`,
    [runs],
  );
  await migrator.query(
    "delete from audit_event where request_id=any($1::uuid[]) and action='query'",
    [requests],
  );
  await migrator.query(
    "delete from embedding_usage where run_id=any($1::uuid[])",
    [runs],
  );
  const empty = await work.top(reader, new Map([["since", ["1h"]]]));
  expect(empty.items).toEqual([]);
  expect(empty.checks).toContainEqual(
    expect.objectContaining({
      evidence: "no_evidence",
      passed: true,
      value: null,
    }),
  );
  const id = await seed(0);
  await migrator.query(
    `insert into run_step (run_id,name,kind,started_at,wall_ms,cpu_ms,peak_rss_bytes,status)
    select $1,'tie_'||lpad(number::text,3,'0'),'dlt_resource',now(),1,number,number,'passed' from generate_series(1,105) number`,
    [id],
  );
  const report = await work.top(reader, new Map([["since", ["1h"]]]));
  expect(report.items).toHaveLength(100);
  expect(report.items[0]?.name).toBe("tie_001");
  expect(
    (
      await work.top(
        reader,
        new Map([
          ["since", ["1h"]],
          ["sort", ["cpu"]],
        ]),
      )
    ).items[0]?.name,
  ).toBe("tie_105");
  expect(
    (
      await work.top(
        reader,
        new Map([
          ["since", ["1h"]],
          ["sort", ["memory"]],
        ]),
      )
    ).items[0]?.values.peak_rss_bytes,
  ).toBe(105);
  expect((await work.run(reader, id)).items).toHaveLength(30);
  const queryId = randomUUID();
  requests.push(queryId);
  await migrator.query(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms)
    values ('person','sample','api',$1,'query','dataset','quiet','allow','ok',0)`,
    [queryId],
  );
  expect(
    (await work.top(reader, new Map([["since", ["1h"]]]))).checks[0]?.evidence,
  ).toBe("measured");
});
it("service accounts read but cannot roll back and authorizer outage fails closed", async () => {
  const enrolled = await withApiKeys({ roles: ["admin"] });
  const { key } = await enrolled.make();
  const authenticate = createAuthenticate(
    enrolled.built.auth,
    (await import("../auth/api-keys.js")).apiKeyRuntime(pool),
  );
  let service: OpsContext | undefined;
  const route = new Hono();
  route.get("/", async (c) => {
    service = context(
      await authenticate(c, resourcesFor(new URL("http://localhost:3000")).api),
    );
    return c.text("ok");
  });
  expect(
    (
      await route.request("http://localhost:3000/", {
        headers: { authorization: `Bearer ${key}` },
      })
    ).status,
  ).toBe(200);
  if (!service) throw new Error("missing service principal");
  expect(await act(service, "read", "top", () => Promise.resolve("read"))).toBe(
    "read",
  );
  await expect(
    act(service, "rollback", "rollback", () => Promise.resolve("write")),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(await auditEvents(service)).toContain(
    "deny/forbidden/service_account",
  );
  const admin = await person(["admin"]);
  expect(
    await act(admin, "rollback", "rollback", () => Promise.resolve("allowed")),
  ).toBe("allowed");
  const down = createOpsAction({
    limiter: createRateLimiter(pool),
    authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
    audit: createAuditLog(auditPool, pool),
  });
  await expect(
    down(reader, "read", "top", () => Promise.resolve("private")),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(await auditEvents(reader)).toContain(
    "deny/unavailable/authorizer_unavailable",
  );
});

it("top keeps the latest waiting entry outside the window until it is applied", async () => {
  const id = await seed(1, { kind: "prune", name: "old waiting" });
  try {
    await migrator.query(
      `update run_step set started_at=now()-interval '48 hours',
      detail=$2 where run_id=$1`,
      [
        id,
        {
          id: "old-entry",
          exclusions: [{ reason: "prune_dependent", object: "operator.child" }],
        },
      ],
    );
    expect(
      (await work.top(reader, new Map())).items.find(
        (item) => item.name === "old waiting",
      )?.values,
    ).toMatchObject({
      exclusions: "prune_dependent",
      objects: "operator.child",
    });
    await step(id, "prune outcome", "prune", 0);
    await migrator.query(
      `update run_step set detail=$2 where run_id=$1 and name='prune outcome'`,
      [id, { id: "old-entry", outcome: "applied" }],
    );
    expect(
      (await work.top(reader, new Map())).items.some(
        (item) => item.name === "old waiting",
      ),
    ).toBe(false);
  } finally {
    await migrator.query("delete from run where id=$1", [id]);
  }
});
it("top uses the database clock even when the application clock is behind", async () => {
  const id = await seed(123, { name: "database_clock" });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2000-01-01T00:00:00Z"));
  try {
    const report = await work.top(reader, new Map());
    expect(
      report.items.find((item) => item.name === "database_clock")?.values
        .wall_ms,
    ).toBe(123);
  } finally {
    vi.useRealTimers();
    await migrator.query("delete from run where id=$1", [id]);
  }
});
it("a newer prune with nothing pending clears an old waiting entry", async () => {
  const old = await seed(1, { kind: "prune", name: "cancelled waiting" });
  const cleared = await seed(0, { kind: "prune", name: "nothing pending" });
  try {
    await migrator.query(
      `update run_step set started_at=now()-interval '48 hours', detail=$2 where run_id=$1`,
      [
        old,
        {
          id: "cancelled-entry",
          exclusions: [
            { reason: "prune_dependent", object: "operator.cancelled" },
          ],
        },
      ],
    );
    await migrator.query("update run_step set detail=$2 where run_id=$1", [
      cleared,
      { outcome: "nothing_pending" },
    ]);
    expect(
      (await work.top(reader, new Map())).items.some(
        (item) => item.name === "cancelled waiting",
      ),
    ).toBe(false);
  } finally {
    await migrator.query("delete from run where id = any($1::uuid[])", [
      [old, cleared],
    ]);
  }
});

it("a run that skipped its load says so first", async () => {
  const caller = await person(["viewer", "ops_reader"]);
  const loaded = await seed(1, { job: "chain" });
  const skipped = await seed(1, { job: "chain" });
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'load','ops',now(),0,'skipped',$2)",
    [skipped, { skip_load: true }],
  );
  expect((await work.run(caller, skipped)).items[0]).toEqual({
    kind: "load",
    name: "load",
    values: { status: "skipped" },
  });
  expect(
    (await work.run(caller, loaded)).items.filter(
      (item) => item.kind === "load",
    ),
  ).toEqual([]);
});

it("last_passed exposes counts to ops readers and keys only to dataset readers", async () => {
  const caller = await person(["viewer", "ops_reader"]);
  const type = `note_${randomUUID().replaceAll("-", "")}`;
  await migrator.query(
    "insert into record_type(name,entity,key,fields,edit,publish,deployed_at) values($1,'finance.customer_id','finance.customer_id','[]','own',true,now())",
    [type],
  );
  const id = await seed(1, { job: "chain" });
  const failed = await seed(1, { job: "chain", status: "failed" });
  const bench = await seed(1, { job: "bench", trigger: "bench", scale: 1 });
  await migrator.query(
    "update run set finished_at='2099-01-01'::timestamptz where id=$1",
    [id],
  );
  await migrator.query(
    "update run set finished_at='2099-01-02'::timestamptz where id=any($1::uuid[])",
    [[failed, bench]],
  );
  const detail = {
    types: {
      [type]: {
        entity: "finance.customer_id",
        count: 1,
        keys: ["C-missing"],
        sql: "PRIVATE SQL",
      },
      private_note: { not_checked: "publish is off" },
    },
  };
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'records_orphans','ops',now(),0,'passed',$2)",
    [id, { ...detail, sql: "PRIVATE SQL", result: "PRIVATE RESULT" }],
  );
  const report = await work.run(caller, "last_passed");
  const values = report.items.find(
    (item) => item.kind === "records_orphans",
  )?.values;
  expect(values?.status).toBe("passed");
  expect(JSON.parse(String(values?.detail))).toEqual({
    types: {
      [type]: { count: 1 },
      private_note: { not_checked: "publish is off" },
    },
  });
  const allowed = await work.run(await person(["admin"]), id);
  expect(
    JSON.parse(
      String(
        allowed.items.find((item) => item.kind === "records_orphans")?.values
          .detail,
      ),
    ),
  ).toEqual({
    types: {
      [type]: { count: 1, keys: ["C-missing"] },
      private_note: { not_checked: "publish is off" },
    },
  });
  await migrator.query(
    "update record_type set entity='sales.customer_id' where name=$1",
    [type],
  );
  const changed = await work.run(caller, id);
  expect(JSON.stringify(changed)).not.toContain("C-missing");
  expect(await auditEvents(caller)).toContain(`allow/ok/${id}`);
  const audited = await migrator.query<{ resource_id: string }>(
    "select resource_id from audit_event where request_id=$1 and action='read'",
    [caller.requestId],
  );
  expect(audited.rows).toHaveLength(4);
  expect(audited.rows.every((row) => row.resource_id === id)).toBe(true);
  await migrator.query("delete from record_type where name=$1", [type]);
});

it("orphan keys require record type read and audit both resource decisions", async () => {
  const type = `note_${randomUUID().replaceAll("-", "")}`;
  // Cerbos combines roles by union: deny every role on the denied caller so
  // the shipped wildcard read allow cannot still grant through ops_reader.
  const policy = startCerbosPolicy({
    "record_type.yaml": `
    - actions: [read]
      effect: EFFECT_DENY
      roles: [viewer, ops_reader]
`,
  });
  const restricted = createAuthorizer(policy.url);
  const audited = createOpsAction({
    limiter: createRateLimiter(pool),
    authorizer: restricted,
    audit: createAuditLog(auditPool, pool),
  });
  const service = createOpsWork({
    pool: evidencePool,
    act: audited,
    gitSha: SHA,
    authorizer: restricted,
    catalog,
  });
  const id = await seed(1, { job: "chain" });
  await migrator.query(
    "insert into record_type(name,entity,key,fields,edit,publish,deployed_at) values($1,'sales.customer_id','sales.customer_id','[]','own',true,now())",
    [type],
  );
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'records_orphans','ops',now(),0,'passed',$2)",
    [
      id,
      {
        types: {
          [type]: {
            entity: "sales.customer_id",
            count: 1,
            keys: ["C-private"],
          },
        },
      },
    ],
  );
  try {
    const denied = await person(["viewer", "ops_reader"]);
    const visible = await person(["admin"]);
    for (const [caller, keys] of [
      [denied, false],
      [visible, true],
    ] as const) {
      expect(
        await restricted.authorize(caller.principal, "read", [
          recordTypeResource({
            name: type,
            entity: "sales.customer_id",
            edit: "own",
          }),
        ]),
      ).toEqual([keys]);
      const answer = await service.run(caller, id);
      const detail: unknown = JSON.parse(
        String(
          answer.items.find((item) => item.kind === "records_orphans")?.values
            .detail,
        ),
      );
      expect(detail).toEqual({
        types: {
          [type]: keys ? { count: 1, keys: ["C-private"] } : { count: 1 },
        },
      });
      const decisions = await pool.query(
        "select action,resource_kind,resource_id,decision,status from audit_event where request_id=$1 and action in ('record_read','ops_plan_query') order by resource_kind",
        [caller.requestId],
      );
      expect(decisions.rows).toEqual([
        {
          action: "ops_plan_query",
          resource_kind: "dataset",
          resource_id: "sales",
          decision: "allow",
          status: "decided",
        },
        {
          action: "record_read",
          resource_kind: "record_type",
          resource_id: type,
          decision: keys ? "allow" : "deny",
          status: keys ? "decided" : "forbidden",
        },
      ]);
    }
  } finally {
    policy.close();
    await migrator.query("delete from record_type where name=$1", [type]);
  }
});

it("orphan reports omit keys and counts that cannot be proven visible under row rules", async () => {
  const salesType = `note_${randomUUID().replaceAll("-", "")}`;
  const financeType = `note_${randomUUID().replaceAll("-", "")}`;
  const scoped = createOpsWork({
    pool: evidencePool,
    act,
    gitSha: SHA,
    authorizer,
    catalog: {
      ...catalog,
      semanticSourceDigest: "a".repeat(64),
      rowRules: (dataset) =>
        dataset === "sales"
          ? [{ field: "sales.market", attribute: "markets" }]
          : [],
    },
  });
  const id = await seed(1, { job: "chain" });
  try {
    await migrator.query(
      `insert into record_type(name,entity,key,fields,edit,publish,deployed_at)
       values ($1,'sales.customer_id','sales.customer_id','[]','own',true,now()),
              ($2,'finance.customer_id','finance.customer_id','[]','own',true,now())`,
      [salesType, financeType],
    );
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'records_orphans','ops',now(),0,'passed',$2)",
      [
        id,
        {
          types: {
            [salesType]: {
              entity: "sales.customer_id",
              count: 177,
              keys: ["C-orphan"],
            },
            [financeType]: {
              entity: "finance.customer_id",
              count: 3,
              keys: ["C-finance"],
            },
            legacy_note: {
              entity: "retired.customer_id",
              count: 4,
              keys: ["C-retired"],
            },
            unpublished_note: { not_checked: "publish is off" },
          },
        },
      ],
    );
    const { principal } = await person(["viewer", "ops_reader"]);
    const caller = { ...principal, attributes: { markets: ["DK"] } };
    const original = await work.run(context(caller), id);
    onTestFinished(
      await publishRecordRowPolicy(migrator, "sales", "a".repeat(64)),
    );
    const filtered = await scoped.run(context(caller), id);
    const stale = await work.run(context(caller), id);
    const detail = (answer: OpsReport): unknown =>
      JSON.parse(
        String(
          answer.items.find((item) => item.kind === "records_orphans")?.values
            .detail,
        ),
      );
    expect(detail(original)).toEqual({
      types: {
        [salesType]: { count: 177, keys: ["C-orphan"] },
        [financeType]: { count: 3 },
        unpublished_note: { not_checked: "publish is off" },
      },
    });
    expect(detail(stale)).toEqual(detail(filtered));
    expect(detail(filtered)).toEqual({
      types: {
        [financeType]: { count: 3 },
        unpublished_note: { not_checked: "publish is off" },
      },
    });
  } finally {
    await migrator.query("delete from record_type where name=any($1::text[])", [
      [salesType, financeType],
    ]);
  }
});
