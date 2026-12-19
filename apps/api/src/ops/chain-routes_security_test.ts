import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { roleUrl } from "../../test/database.js";
import { startPolicyCerbos } from "../../test/policy-cerbos.js";
import {
  BASE,
  MCP,
  authorizer,
  body,
  build,
  enrolled,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AppEnv } from "../app.js";
import {
  type AuditLog,
  AuditUnavailable,
  createAuditLog,
} from "../audit/audit-log.js";
import { sessionCookieName } from "../auth/auth.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { createOpsAction } from "../services/ops-action.js";
import { createOpsChain } from "../services/ops-chain.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { opsChainRoutes } from "./chain-routes.js";
import { chainStarted, chainStatus } from "./components.js";

await vi.hoisted(async () => {
  await (await import("../../test/database.js")).isolateDatabase("ops_work");
});
const PATH = "/api/v1/ops/chain";
const NOW = Date.parse("2026-12-18T01:30:00Z");
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const audit = createAuditLog(auditPool, pool);
const built = build([]);
/** Says yes to everyone: what a project's own policy could get wrong. */
const permissive: Authorizer = {
  hasAdminPermission: () => Promise.resolve(true),
  authorize: (_principal, _action, resources) =>
    Promise.resolve(resources.map(() => true)),
};

function appFor({
  as,
  identity = built,
  decides = authorizer,
  records = audit,
  writes = pool,
}: {
  /** The caller, instead of who the request's own credential names. */
  as?: Principal;
  identity?: typeof built;
  decides?: Authorizer;
  records?: AuditLog;
  writes?: pg.Pool;
} = {}) {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    const id = randomUUID();
    c.set("requestId", id);
    c.header("X-Request-Id", id);
    await next();
  });
  const resource = resourcesFor(new URL(BASE)).api;
  app.route(
    "/api/v1/ops",
    opsChainRoutes(
      as === undefined
        ? createAuthenticate(identity.auth, apiKeyRuntime(pool))
        : () => Promise.resolve(as),
      resource,
      sessionCookieName(identity.auth),
      createOpsChain({
        pool: writes,
        readPool: pool,
        authorizer: decides,
        act: createOpsAction({
          authorizer: decides,
          audit: records,
          limiter: createRateLimiter(pool),
        }),
        declared: { alertRules: 2, syncs: 1 },
        now: () => NOW,
      }),
    ),
  );
  return app;
}
const app = appFor();
let admin: { cookie: string; id: string; name: string };
let reader: { cookie: string; id: string; name: string };
async function signedIn(roles: string[]) {
  const cookie = await signIn(built, roles);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Expected an issued person session");
  return { cookie, id: session.user.id, name: session.user.name };
}
const principal = (more: Partial<Principal> = {}): Principal => ({
  kind: "person",
  id: admin.id,
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
  ...more,
});
const post = (
  target = app,
  payload: unknown = {},
  { cookie = admin.cookie, query = "", headers = {} } = {},
) =>
  from(target, `${PATH}${query}`, {
    method: "POST",
    headers: {
      cookie,
      origin: BASE,
      "content-type": "application/json",
      ...headers,
    },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
const read = async (query = "", cookie = admin.cookie) =>
  chainStatus.parse(
    await (await from(app, `${PATH}${query}`, { headers: { cookie } })).json(),
  );
const queued = async () =>
  (
    await pool.query<{ id: string; args: unknown; requested_by: string }>(
      "select id,args,requested_by from job_request where job='chain' and requested_by<>'measured'",
    )
  ).rows;
const events = async (response: Response) =>
  (
    await pool.query<Record<string, unknown>>(
      "select principal_id,via,action,resource_kind,resource_id,decision,status,reason from audit_event where request_id=$1 order by id",
      [response.headers.get("X-Request-Id")],
    )
  ).rows;
const statuses = async (response: Response) =>
  (await events(response)).map(
    (row) => `${String(row.decision)} ${String(row.status)}`,
  );
/** What each audit row of a start says was confirmed. */
const kept = async (response: Response) =>
  (
    await pool.query<{ status: string; after: unknown }>(
      "select status,after from audit_event where request_id=$1 order by id",
      [response.headers.get("X-Request-Id")],
    )
  ).rows.map((row) => [row.status, row.after]);
async function run(
  job: string,
  status: "running" | "passed" | "failed",
  more: { minutes?: number; request?: string } = {},
) {
  const id = randomUUID();
  await jobs.query(
    `insert into run(id,job,trigger,git_sha,status,started_at,finished_at)
       values($1,$2,'schedule','test',$3,now()-interval '1 day',
         case when $3<>'running' then now()-interval '1 day'+make_interval(mins=>$4) end)`,
    [id, job, status, more.minutes ?? 10],
  );
  if (more.request !== undefined)
    await jobs.query(
      "update job_request set run_id=$1,taken_at=now() where id=$2",
      [id, more.request],
    );
  return id;
}
/** Gives the chains that passed the whole-chain request they ran for. */
const asked = () =>
  migrator.query(
    `insert into job_request(job,requested_by,trigger,run_id,requested_at,taken_at,completed_at)
     select 'chain','measured','schedule',id,started_at,started_at,finished_at from run
      where job='chain' and status='passed'`,
  );
async function rollbackServed(restored: string | null = randomUUID()) {
  await jobs.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'rollback','rollback',now(),1,'passed',$2)",
    [await run("rollback", "passed"), { run_id: restored }],
  );
  return restored;
}

beforeAll(async () => {
  admin = await signedIn(["admin"]);
  reader = await signedIn(["ops_reader", "viewer"]);
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,attrs,datasets) values('source:chain_fixture','source','raw','chain_fixture',$1,'{}')`,
    [
      {
        // The load at 01:40 is no chain, and 02:20 is not the next one.
        refresh_schedules: (
          [
            ["load", "40 1 * * *", 100],
            ["chain", "20 2 * * *", 140],
            ["chain", "0 2 * * *", 120],
          ] as const
        ).map(([job, cron, minute]) => ({
          job,
          cron,
          timezone: "UTC",
          upcoming: [],
          daily_minutes: [minute],
          example: false,
        })),
      },
    ],
  );
});
beforeEach(async () => {
  for (const table of ["job_request", "run", "query_rate", "chain_limit"])
    await migrator.query(`delete from ${table}`);
  await jobs.query(
    "insert into chain_limit(manual_runs,setting) values(10,'manual_runs_per_day')",
  );
  // Ten minutes is the usual here, so the run of 02:00 is out of its way at
  // 01:30. The mean would reach it.
  for (const minutes of [5, 10, 90]) await run("chain", "passed", { minutes });
  await asked();
});
afterEach(async () => {
  await migrator.query("delete from personal_alert_rule");
});
afterAll(async () => {
  await migrator.query(
    "delete from catalog_node where id='source:chain_fixture'",
  );
  await Promise.all([auditPool.end(), jobs.end()]);
});

it("starts one plain chain for an admin, and audits it under the id it answers", async () => {
  const response = await post();
  expect(response.status).toBe(202);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const started = chainStarted.parse(await response.json());
  expect(started).toMatchObject({ replaces: null, alert_rules: 2, syncs: 1 });
  expect(await queued()).toEqual([
    { id: started.request_id, args: {}, requested_by: admin.id },
  ]);
  expect(await events(response)).toEqual(
    ["decided", "ok"].map((status) => ({
      principal_id: admin.id,
      via: "browser",
      action: "request",
      resource_kind: "ops",
      resource_id: started.request_id,
      decision: "allow",
      status,
      reason: "chain",
    })),
  );
  expect(await kept(response)).toEqual([
    ["decided", null],
    ["ok", null],
  ]);
  expect((await read()).request).toMatchObject({
    id: started.request_id,
    state: "requested",
    started_at: null,
  });
});

it("refuses everyone who is not a person in their own client, whatever the policy says", async () => {
  for (const [as, reason] of [
    [
      principal({ kind: "service_account", id: "robot", via: "api" }),
      "service_account",
    ],
    [principal({ via: "mcp", client_id: "mb-mcp" }), "mcp"],
    [
      principal({
        via: "api",
        client_id: "app:planner",
        scopes: ["metrics:read", "ops:write"],
      }),
      "app",
    ],
  ] as const) {
    const response = await post(appFor({ as, decides: permissive }));
    expect(response.status, reason).toBe(403);
    expect(await body(response)).toMatchObject({
      error: "forbidden",
      rule: "ops/run and a person",
    });
    expect(await statuses(response)).toEqual(["deny forbidden"]);
  }
  const read = principal({
    via: "cli",
    client_id: "mb-cli",
    scopes: ["metrics:read"],
  });
  const unscoped = await post(appFor({ as: read, decides: permissive }));
  expect(unscoped.status).toBe(403);
  expect((await body(unscoped)).error).toBe("ops_scope_required");
  expect(await statuses(unscoped)).toEqual(["deny ops_scope_required"]);
  expect(await queued()).toEqual([]);
  const granted = { ...read, scopes: ["metrics:read", "ops:write"] };
  expect((await post(appFor({ as: granted }))).status).toBe(202);
});

it("asks for run in the shipped policy, which a project that has not synced it denies", async () => {
  const refused = await post(app, {}, { cookie: reader.cookie });
  expect(refused.status).toBe(403);
  expect(await statuses(refused)).toEqual(["deny forbidden"]);
  const viewer = await signedIn(["viewer"]);
  for (const method of ["GET", "POST"]) {
    const response = await from(app, PATH, {
      method,
      headers: { cookie: viewer.cookie, origin: BASE },
      ...(method === "POST" && { body: "{}" }),
    });
    expect(response.status, method).toBe(403);
  }
  // ops_reader reads the status, and cannot start.
  expect((await read("", reader.cookie)).start.usual_seconds).toBe(600);

  const directory = await mkdtemp(join(tmpdir(), "mb-run-policy-"));
  const policies = join(directory, "policies");
  await cp(
    fileURLToPath(
      new URL(
        "../../../../examples/ecommerce/access/policies",
        import.meta.url,
      ),
    ),
    policies,
    { recursive: true },
  );
  const file = join(policies, "ops.yaml");
  const shipped = await readFile(file, "utf8");
  const older = shipped.replace("actions: [run]", "actions: [discard]");
  expect(older).not.toBe(shipped);
  await writeFile(file, older);
  const cerbos = startPolicyCerbos({ policies });
  try {
    const unsynced = await post(
      appFor({ decides: createAuthorizer(cerbos.url) }),
    );
    expect(unsynced.status).toBe(403);
    expect((await body(unsynced)).error).toBe("forbidden");
  } finally {
    cerbos.close();
    await rm(directory, { recursive: true, force: true });
  }
  expect(await queued()).toEqual([]);
}, 60_000);

it("answers 401 without a credential for this API, an anonymous visitor and an MCP token included", async () => {
  const account = await enrolled({ roles: ["admin"] });
  const issued = await body(await account.token(undefined, { resource: MCP }));
  const anonymous = principal({
    kind: "anonymous",
    id: "anonymous",
    roles: ["anonymous"],
  });
  for (const [target, headers] of [
    [app, {}],
    [
      appFor({ identity: account.built }),
      { authorization: `Bearer ${String(issued.access_token)}` },
    ],
    [appFor({ as: anonymous, decides: permissive }), {}],
  ] as const)
    for (const method of ["GET", "POST"]) {
      const response = await from(target, PATH, {
        method,
        headers,
        ...(method === "POST" && { body: "{}" }),
      });
      expect(response.status).toBe(401);
    }
  expect(await queued()).toEqual([]);
});

it("refuses another site's page, every unknown field and every query before it counts or asks", async () => {
  for (const headers of [
    { origin: "https://attacker.invalid" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ])
    expect((await post(app, {}, { headers })).status).toBe(403);
  for (const [payload, query] of [
    [{ args: { full_refresh: true } }, ""],
    [{ full_refresh: true }, ""],
    [{ confirm: { limit: 99 } }, ""],
    [{ confirm: { rollback_run: "latest" } }, ""],
    [{ confirm: { replaces: "tonight" } }, ""],
    [[], ""],
    ["null", ""],
    [{}, "?full_refresh=true"],
  ] as const) {
    const response = await post(app, payload, { query });
    expect(response.status, JSON.stringify(payload) + query).toBe(400);
    expect((await body(response)).error).toBe("invalid_input");
    expect(await events(response)).toEqual([]);
  }
  expect((await post(app, "{")).status).toBe(400);
  expect((await post(app, "")).status).toBe(400);
  expect(await queued()).toEqual([]);
  expect((await pool.query("select from query_rate")).rowCount).toBe(0);
  for (const query of ["?id=x", "?job=load", `?id=${randomUUID()}&id=x`])
    expect(
      (
        await from(app, `${PATH}${query}`, {
          headers: { cookie: admin.cookie },
        })
      ).status,
    ).toBe(400);
  expect(
    (
      await from(app, `${PATH}?id=${randomUUID()}`, {
        headers: { cookie: admin.cookie },
      })
    ).status,
  ).toBe(404);
});

it("refuses a second run while one is pending, running or dead, and names its starter from the audit alone", async () => {
  const both = await Promise.all([post(), post()]);
  expect(both.map(({ status }) => status).sort()).toEqual([202, 409]);
  const [open] = await queued();
  if (!open) throw new Error("No run was started");
  const again = await post();
  expect(await statuses(again)).toEqual(["allow decided", "allow ops_busy"]);
  const refused = await body(again);
  expect(refused).toMatchObject({ error: "ops_busy", value: open.id });
  // The status read says the same beforehand, and never a name.
  const { blocked } = (await read()).start;
  expect(blocked).toMatchObject({ error: "ops_busy" });
  expect(JSON.stringify(blocked)).not.toContain(admin.name);
  expect(refused.message).toContain(`by ${admin.name}`);
  // A project may let others start runs: without read_access they get no name.
  const starter: Authorizer = {
    ...authorizer,
    authorize: (who, action, resources) =>
      action === "run"
        ? Promise.resolve(resources.map(() => true))
        : authorizer.authorize(who, action, resources),
  };
  const unnamed = await body(
    await post(
      appFor({ decides: starter }),
      {},
      {
        cookie: reader.cookie,
      },
    ),
  );
  expect(unnamed.message).toContain("asked for at");
  expect(unnamed.message).not.toContain(admin.name);

  const runner = await jobs.connect();
  try {
    const id = await run("chain", "running", { request: open.id });
    await runner.query(
      "select pg_advisory_lock(hashtext('metrics_book.run'),hashtext($1::text))",
      [id],
    );
    expect((await read()).request?.state).toBe("running");
    await runner.query("select pg_advisory_unlock_all()");
    expect((await read(`?id=${open.id}`)).request).toMatchObject({
      id: open.id,
      state: "stopped",
      finished_at: null,
    });
    expect((await body(await post())).message).toContain("stopped");
    await migrator.query("delete from query_rate");
    await runner.query(
      "update run set status='failed',finished_at=now() where id=$1",
      [id],
    );
  } finally {
    runner.release();
  }
  expect((await read()).request?.state).toBe("failed");
  // One works on the host while a later one waits for its lock, and a third died
  // waiting: the one that works is the one shown, and the one a start names.
  const locks = await jobs.connect();
  try {
    const alive = async (minutesAgo: number, request?: string) => {
      const id = await run("chain", "running", { request });
      await jobs.query(
        "update run set started_at=now()-make_interval(mins=>$2) where id=$1",
        [id, minutesAgo],
      );
      await locks.query(
        "select pg_advisory_lock(hashtext('metrics_book.run'),hashtext($1::text))",
        [id],
      );
      return id;
    };
    const works = await alive(90);
    const asked = await jobs.query<{ id: string }>(
      "insert into job_request(job,requested_by,trigger) values('chain','scheduler','schedule') returning id",
    );
    expect((await read()).request).toMatchObject({ id: works });
    await alive(5, asked.rows[0]?.id);
    const died = await run("chain", "running");
    await jobs.query("update run set started_at=now() where id=$1", [died]);
    expect((await read()).request).toMatchObject({
      id: works,
      state: "running",
    });
    expect(await body(await post())).toMatchObject({
      error: "ops_busy",
      value: works,
    });
    expect((await read(`?id=${died}`)).request?.state).toBe("stopped");
    await migrator.query(
      "update job_request set completed_at=now() where job='chain' and completed_at is null",
    );
    await jobs.query(
      "update run set status='failed',finished_at=now() where status='running'",
    );
  } finally {
    await locks.query("select pg_advisory_unlock_all()");
    locks.release();
  }
  await migrator.query("delete from query_rate");
  // `mbr run chain` on the host leaves a run and no request.
  const host = await run("chain", "running");
  await jobs.query("update run set started_at=now() where id=$1", [host]);
  expect((await read()).request?.id).toBe(host);
  expect(await body(await post())).toMatchObject({
    error: "ops_busy",
    value: host,
  });
  // Another waited for it in vain: the one that is going is still the one shown.
  await jobs.query(
    "insert into run(job,trigger,git_sha,status,started_at) values('chain','manual','test','skipped',now()+interval '1 second')",
  );
  expect((await read()).request).toMatchObject({ id: host });
  await jobs.query("update run set status='passed' where id=$1", [host]);
  // Asked for under the admin's id by the jobs lane: the audit knows no such start.
  await jobs.query(
    "insert into job_request(job,requested_by,trigger) values('chain',$1,'manual')",
    [admin.id],
  );
  const forged = await body(await post());
  expect(forged.error).toBe("ops_busy");
  expect(forged.message).not.toContain(admin.name);
});

it("needs the planned run it replaces confirmed, and only that one", async () => {
  // Only the last ten chains say how long one takes.
  await jobs.query(
    `insert into run(job,trigger,git_sha,status,started_at,finished_at)
     select 'chain','schedule','test','passed',at,at+case when n<=7 then interval '10 minutes' else interval '90 minutes' end
       from generate_series(1,20) n, lateral (select now()-interval '1 day'-n*interval '1 hour' as at) t`,
  );
  await migrator.query("delete from job_request");
  await asked();
  // One started on the host may have built a part: it says nothing.
  for (let part = 0; part < 10; part += 1)
    await jobs.query(
      `insert into run(job,trigger,git_sha,status,started_at,finished_at)
       values('chain','manual','test','passed',now()-interval '1 hour',now()-interval '59 minutes')`,
    );
  // 01:30 plus half an hour or more reaches the run of 02:00.
  expect((await read()).start).toMatchObject({
    replaces: null,
    usual_seconds: 600,
  });
  // With no three to measure, an hour is assumed and not claimed.
  await migrator.query("delete from job_request");
  await migrator.query("delete from run");
  const planned = "2026-12-18T02:00:00.000Z";
  expect((await read()).start).toMatchObject({
    replaces: planned,
    usual_seconds: null,
  });
  // However long the runs say they took, a start replaces no run two days away.
  const schedules = async (value: unknown) =>
    (
      await migrator.query<{ old: unknown }>(
        `update catalog_node n set attrs=$1 from catalog_node o
          where n.id='source:chain_fixture' and o.id=n.id returning o.attrs as old`,
        [value],
      )
    ).rows[0]?.old;
  const daily = await schedules({
    refresh_schedules: [
      {
        job: "chain",
        cron: "0 2 20 12 *",
        timezone: "UTC",
        upcoming: [],
        daily_minutes: [120],
        active_dates: ["2026-12-20"],
        example: false,
      },
    ],
  });
  try {
    await jobs.query(
      `insert into run(job,trigger,git_sha,status,started_at,finished_at)
       select 'chain','schedule','test','passed',now(),now()+interval '100 years' from generate_series(1,3)`,
    );
    await asked();
    expect((await read()).start).toMatchObject({
      replaces: null,
      usual_seconds: 2_147_483_647,
    });
  } finally {
    await schedules(daily);
  }
  await migrator.query("delete from job_request");
  await migrator.query("delete from run");
  const other = randomUUID();
  for (const [payload, after] of [
    [{}, null],
    [
      { confirm: { replaces: "2026-12-19T02:00:00Z" } },
      { confirmed: { replaces: "2026-12-19T02:00:00.000Z" } },
    ],
    [
      { confirm: { replaces: planned, rollback_run: other.toUpperCase() } },
      { confirmed: { replaces: planned, rollback_run: other } },
    ],
  ] as const) {
    const response = await post(app, payload);
    expect(response.status).toBe(409);
    const refused = await body(response);
    expect(refused.error).toBe("confirmation_required");
    expect(refused.suggestion).toContain(
      JSON.stringify({ confirm: { replaces: planned } }),
    );
    expect(await statuses(response)).toEqual([
      "allow decided",
      "allow confirmation_required",
    ]);
    expect(await kept(response)).toEqual([
      ["decided", after],
      ["confirmation_required", null],
    ]);
  }
  expect(await queued()).toEqual([]);
  const response = await post(app, {
    confirm: { replaces: "2026-12-18T03:00:00+01:00" },
  });
  expect(response.status).toBe(202);
  expect(await body(response)).toMatchObject({ replaces: planned });
  expect(await kept(response)).toEqual([
    ["decided", { confirmed: { replaces: planned } }],
    ["ok", null],
  ]);
});

it("refuses while a rollback is open, and publishes over a served one only when it is named", async () => {
  await jobs.query(
    "insert into job_request(job,args,requested_by) values('rollback',$1,'ada')",
    [{ expected_run_id: randomUUID() }],
  );
  expect((await body(await post())).error).toBe("rollback_pending");
  await migrator.query("delete from job_request where job='rollback'");
  // One started on the host has a run and no request.
  const host = await run("rollback", "running");
  expect((await body(await post())).error).toBe("rollback_pending");
  await jobs.query("update run set status='failed' where id=$1", [host]);
  const restored = await rollbackServed();
  expect((await read()).start.rollback_run).toBe(restored);
  expect(await body(await post())).toMatchObject({
    error: "confirmation_required",
    field: "confirm.rollback_run",
    value: restored,
  });
  const over = await post(app, { confirm: { rollback_run: restored } });
  expect(over.status).toBe(202);
  expect(await kept(over)).toEqual([
    ["decided", { confirmed: { rollback_run: restored } }],
    ["ok", null],
  ]);
});

it.each([null, "x; echo attacker #"])(
  "answers nothing about a served rollback the jobs lane named %s",
  async (named) => {
    await rollbackServed(named);
    for (const response of [
      await from(app, PATH, { headers: { cookie: admin.cookie } }),
      await post(),
    ]) {
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ error: "unavailable" });
      expect(text).not.toContain("attacker");
    }
    expect(await queued()).toEqual([]);
  },
);

it("names the rollback that died after its switch, to be confirmed", async () => {
  const restored = await run("chain", "passed");
  const died = await run("rollback", "failed");
  await migrator.query(
    "insert into publish_intent(run_id,requested_at,requested_by) values($1,now(),$2)",
    [restored, died],
  );
  expect((await read()).start.rollback_run).toBe(restored);
  expect(await body(await post())).toMatchObject({
    error: "confirmation_required",
    value: restored,
  });
  expect(
    (await post(app, { confirm: { rollback_run: restored } })).status,
  ).toBe(202);
});

it("counts what the host started in the day's runs", async () => {
  await jobs.query("update chain_limit set manual_runs=1");
  await jobs.query(
    "insert into run(job,trigger,git_sha,status) values('chain','manual','test','passed')",
  );
  expect(await body(await post())).toMatchObject({
    error: "chain_limit",
    field: "manual_runs_per_day",
    value: 1,
  });
});

it("says which setting holds the day's limit, and refuses before the worker has written one", async () => {
  await jobs.query(
    "update chain_limit set manual_runs=0,setting='max_chain_runs_per_day'",
  );
  const full = await post();
  expect(full.status).toBe(409);
  expect(await body(full)).toMatchObject({
    error: "chain_limit",
    field: "warehouse.settings.max_chain_runs_per_day",
    value: 0,
  });
  expect((await read()).start.blocked).toMatchObject({ error: "chain_limit" });
  await migrator.query("delete from chain_limit");
  expect((await read()).start.blocked?.error).toBe("chain_limit_unset");
  expect((await body(await post())).error).toBe("chain_limit_unset");
  expect(await queued()).toEqual([]);
});

it("audits the first attempt over a person's hour and no later one", async () => {
  await migrator.query("delete from chain_limit");
  for (let attempt = 0; attempt < 5; attempt += 1)
    expect((await post()).status).toBe(409);
  const [first, second] = [await post(), await post()];
  for (const response of [first, second]) {
    expect(response.status).toBe(429);
    expect((await body(response)).error).toBe("rate_limited");
  }
  expect(await statuses(first)).toEqual(["deny rate_limited"]);
  expect(await statuses(second)).toEqual([]);
  // The status read draws on another allowance.
  expect((await read()).start.usual_seconds).toBe(600);
});

it("inserts nothing without its decision row, and never loses a start it cannot confirm", async () => {
  const silent: AuditLog = {
    ...audit,
    record: () =>
      Promise.reject(new AuditUnavailable({ cause: new Error("no audit") })),
  };
  const unaudited = await post(appFor({ records: silent }));
  expect(unaudited.status).toBe(503);
  expect((await body(unaudited)).error).toBe("unavailable");
  expect(await queued()).toEqual([]);

  // The commit lands and its acknowledgement does not.
  const lossy = new pg.Pool({ connectionString: roleUrl("api_rw") });
  lossy.on("connect", (client) => {
    const query = client.query.bind(client) as (
      ...values: unknown[]
    ) => Promise<unknown>;
    Object.assign(client, {
      query: async (...values: unknown[]) => {
        const answer = await query(...values);
        if (values[0] === "commit") throw new Error("connection lost");
        return answer;
      },
    });
  });
  try {
    const lost = await post(appFor({ writes: lossy }));
    expect(lost.status).toBe(503);
    const refused = await body(lost);
    const [only, ...rest] = await queued();
    expect(rest).toEqual([]);
    expect(refused).toMatchObject({
      error: "ops_write_uncertain",
      field: "request_id",
      value: only?.id,
    });
    expect((await events(lost))[0]).toMatchObject({
      resource_id: only?.id,
      status: "decided",
    });
    expect((await read(`?id=${String(only?.id)}`)).request?.state).toBe(
      "requested",
    );
  } finally {
    await lossy.end();
  }
});

it("counts people's own enabled alert rules with the project's, and names none", async () => {
  const rule = (enabled: boolean) =>
    migrator.query(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,enabled)
         values($1,$2,'shop.orders','{"above":5}','day','warning',$3)`,
      [admin.id, `Private ${String(enabled)}`, enabled],
    );
  await rule(true);
  await rule(false);
  const { start } = await read("", reader.cookie);
  expect(start).toMatchObject({ alert_rules: 3, syncs: 1 });
});
