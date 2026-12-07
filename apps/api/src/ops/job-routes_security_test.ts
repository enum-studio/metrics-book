import { datasetAttributes } from "../../test/project-catalog.js";
import { grantAccess } from "../../test/database-grants.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { generateSpecs } from "hono-openapi";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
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
  withApiKeys,
  type Built,
} from "../../test/service-account.js";
import { type AppEnv, MAX_BODY_BYTES } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { sessionCookieName } from "../auth/auth.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { createOpsAction } from "../services/ops-action.js";
import { createOpsJobs } from "../services/ops-jobs.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { opsRequest } from "./components.js";
import { opsJobRoutes } from "./job-routes.js";

await vi.hoisted(async () => {
  await (await import("../../test/database.js")).isolateDatabase("ops_work");
});
const stringMatcher: unknown = expect.any(String);
const ROLLBACK_BODY = {
  expected_run_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
};
const SHA = "a".repeat(40);
const TARGET = "model:model.shop.orders";
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  statement_timeout: 30_000,
  lock_timeout: 200,
});
const audit = createAuditLog(auditPool, pool);
const jobs = createOpsJobs({
  pool,
  authorizer,
  gitSha: SHA,
  act: createOpsAction({ authorizer, audit, limiter: createRateLimiter(pool) }),
  catalog: {
    names: () => ["orders"],
    attributes: (name) =>
      Promise.resolve(
        name === "orders" ? datasetAttributes(["domain:sales"]) : null,
      ),
  },
});
const built = build([]);
function appFor(identity: Built = built, selected = jobs) {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    const id = randomUUID();
    c.set("requestId", id);
    c.header("X-Request-Id", id);
    await next();
  });
  app.route(
    "/api/v1/ops",
    opsJobRoutes(
      createAuthenticate(identity.auth, apiKeyRuntime(pool)),
      resourcesFor(new URL(BASE)).api,
      sessionCookieName(identity.auth),
      selected,
    ),
  );
  return app;
}
const app = appFor();
let admin: string;
let reader: string;
const submit = (job: string, payload: unknown, cookie = admin, target = app) =>
  from(target, `/api/v1/ops/jobs/${job}`, {
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
const inspect = (id: string, cookie = reader, target = app) =>
  from(target, `/api/v1/ops/requests/${id}`, { headers: { cookie } });
async function queued() {
  return (
    await pool.query<{
      id: string;
      job: string;
      args: unknown;
      trigger: string;
      requested_by: string;
    }>("select id,job,args,trigger,requested_by from job_request order by id")
  ).rows;
}
async function events(response: Response) {
  return (
    await pool.query<Record<string, unknown>>(
      "select principal_kind,principal_id,via,action,resource_kind,resource_id,decision,status,reason from audit_event where request_id=$1 order by id",
      [response.headers.get("X-Request-Id")],
    )
  ).rows;
}
async function completeRefusal(response: Response, status: number) {
  expect(response.status).toBe(status);
  const result = await body(response);
  for (const field of ["error", "message", "field", "rule", "suggestion"])
    expect(result[field]).toBeTypeOf("string");
  expect(result).toHaveProperty("value");
  return result;
}
beforeAll(async () => {
  admin = await signIn(built, ["admin"]);
  reader = await signIn(built, ["ops_reader", "viewer"]);
  await migrator.query(
    "insert into catalog_sync(git_sha,status,input_hash) values($1,'passed','job-routes-fixture')",
    [SHA],
  );
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,attrs,datasets) values('dbt_model:model.shop.orders','dbt_model','mart','model.shop.orders','{\"unique_id\":\"model.shop.orders\"}',array['orders'])",
  );
});
afterEach(async () => {
  await migrator.query("delete from job_request");
  await migrator.query("delete from run");
  await migrator.query("delete from query_rate");
});
afterAll(async () => {
  await auditPool.end();
});

it("person rollback inserts once while admin service account inserts nothing", async () => {
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie: admin }),
  });
  if (!session) throw new Error("Expected an issued person session");
  const response = await submit("rollback", ROLLBACK_BODY);
  expect(response.status).toBe(202);
  const accepted = opsRequest.parse(await response.json());
  expect(accepted).toEqual({
    request_id: stringMatcher,
    run_id: null,
    status: "queued",
    result: null,
  });
  const rows = [
    {
      id: accepted.request_id,
      job: "rollback",
      args: ROLLBACK_BODY,
      trigger: "manual",
      requested_by: session.user.id,
    },
  ];
  expect(await queued()).toEqual(rows);
  const account = await withApiKeys({ roles: ["admin"] });
  const key = await account.make();
  const denied = await from(
    appFor(account.built),
    "/api/v1/ops/jobs/rollback",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.key}`,
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  await completeRefusal(denied, 403);
  expect(await queued()).toEqual(rows);
  expect(await events(denied)).toEqual([
    {
      principal_kind: "service_account",
      principal_id: account.name,
      via: "api",
      action: "request",
      resource_kind: "ops",
      resource_id: stringMatcher,
      decision: "deny",
      status: "forbidden",
      reason: "rollback",
    },
  ]);
  expect(await events(response)).toEqual(
    ["decided", "ok"].map((status) => ({
      principal_kind: "person",
      principal_id: session.user.id,
      via: "browser",
      action: "request",
      resource_kind: "ops",
      resource_id: accepted.request_id,
      decision: "allow",
      status,
      reason: "rollback",
    })),
  );
});

it.each([
  { roles: ["viewer"], account: false, statuses: [403, 403, 403, 403, 403] },
  {
    roles: ["unassigned"],
    account: false,
    statuses: [403, 403, 403, 403, 403],
  },
  {
    roles: ["finance_viewer"],
    account: false,
    statuses: [403, 403, 403, 403, 403],
  },
  { roles: ["stranger"], account: false, statuses: [403, 403, 403, 403, 403] },
  { roles: [], account: false, statuses: [403, 403, 403, 403, 403] },
  {
    roles: ["ops_reader"],
    account: false,
    statuses: [404, 202, 403, 403, 403],
  },
  {
    roles: ["ops_reader", "viewer"],
    account: false,
    statuses: [202, 202, 403, 403, 403],
  },
  { roles: ["admin"], account: false, statuses: [202, 202, 202, 202, 202] },
  { roles: ["viewer"], account: true, statuses: [403, 403, 403, 403, 403] },
  { roles: ["ops_reader"], account: true, statuses: [403, 403, 403, 403, 403] },
  { roles: ["admin"], account: true, statuses: [403, 403, 403, 403, 403] },
])(
  "role-by-job permissions for $roles, service account=$account",
  async ({ roles, account, statuses }) => {
    const identity = account ? await withApiKeys({ roles }) : null;
    const target = identity ? appFor(identity.built) : app;
    const headers = identity
      ? { authorization: `Bearer ${(await identity.make()).key}` }
      : { cookie: await signIn(built, roles) };
    const bodies = {
      ops_explain: { target: TARGET },
      ops_disk: {},
      bench: { scale: 1 },
      rollback: ROLLBACK_BODY,
      restore_test: { backup_id: "latest" },
    };
    let count = 0;
    for (const [index, [job, payload]] of Object.entries(bodies).entries()) {
      const response = await from(target, `/api/v1/ops/jobs/${job}`, {
        method: "POST",
        headers: {
          ...headers,
          origin: BASE,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      expect(response.status, job).toBe(statuses[index]);
      if (response.status === 202) count += 1;
      expect(await queued(), job).toHaveLength(count);
      const decisions = (await events(response))
        .filter((event) => event.resource_kind === "ops")
        .map(({ decision, status, reason }) => ({ decision, status, reason }));
      expect(decisions, job).toEqual(
        response.status === 403
          ? [{ decision: "deny", status: "forbidden", reason: job }]
          : [
              { decision: "allow", status: "decided", reason: job },
              {
                decision: "allow",
                status: response.status === 202 ? "ok" : "ops_not_found",
                reason: job,
              },
            ],
      );
    }
  },
);

it("a viewer bad-body flood stops auditing at the ops request allowance", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Expected an issued person session");
  const responses: Response[] = [];
  for (let batch = 0; batch < 2; batch += 1) {
    responses.push(
      ...(await Promise.all(
        Array.from({ length: 200 }, () =>
          submit("bench", { compiled_sql: "PRIVATE INPUT" }, cookie),
        ),
      )),
    );
    for (const response of responses)
      expect([403, 429]).toContain(response.status);
    if (responses.some((response) => response.status === 429)) break;
  }
  expect(responses.some((response) => response.status === 429)).toBe(true);
  const windows = (
    await pool.query<{ count: number }>(
      "select count from query_rate where principal_id=$1 and bucket='ops_request'",
      [session.user.id],
    )
  ).rows;
  const admitted = windows.reduce(
    (count, window) => count + Math.min(window.count, 120),
    0,
  );
  expect(windows.reduce((count, window) => count + window.count, 0)).toBe(
    responses.length,
  );
  expect(responses.filter((response) => response.status === 403)).toHaveLength(
    admitted,
  );
  const decisions = (
    await pool.query<{ decision: string; status: string }>(
      "select decision,status from audit_event where principal_id=$1 and resource_kind='ops'",
      [session.user.id],
    )
  ).rows;
  expect(decisions).toEqual(
    Array.from({ length: admitted }, () => ({
      decision: "deny",
      status: "forbidden",
    })),
  );
  expect(await queued()).toEqual([]);
});

it("public job bodies cannot carry compiled SQL or arbitrary job names", async () => {
  const bodies = {
    ops_explain: { target: TARGET },
    ops_disk: {},
    bench: { scale: 0.1 },
    rollback: ROLLBACK_BODY,
    restore_test: { backup_id: "latest" },
  };
  for (const [job, payload] of Object.entries(bodies)) {
    const response = await submit(
      job,
      payload,
      job.startsWith("ops_") ? reader : admin,
    );
    expect(response.status, job).toBe(202);
    const accepted = opsRequest.parse(await response.json());
    expect(
      (await queued()).find((row) => row.id === accepted.request_id),
    ).toMatchObject({
      job,
      args: payload,
      trigger: job === "bench" ? "bench" : "manual",
    });
  }
  const rows = await queued();
  for (const [job, payload] of Object.entries(bodies)) {
    for (const field of [
      "sql",
      "compiled_sql",
      "dataset",
      "argv",
      "url",
      "path",
      "unknown",
    ]) {
      const response = await submit(job, {
        ...payload,
        [field]: "PRIVATE INPUT",
      });
      const result = await completeRefusal(response, 400);
      expect(JSON.stringify(result)).not.toContain("PRIVATE INPUT");
      expect(await queued()).toEqual(rows);
    }
  }
  for (const [job, payload] of [
    ["backup", {}],
    ["arbitrary", {}],
    ["constructor", {}],
    ["ops_explain", {}],
    ["ops_disk", { scale: 1 }],
    ["bench", { scale: true }],
    ["restore_test", { backup_id: "/tmp/backup" }],
    ["rollback", []],
  ] satisfies [string, unknown][]) {
    await completeRefusal(await submit(job, payload), 400);
    expect(await queued()).toEqual(rows);
  }
});

it("refuses upper-case rollback run ids like any other bad id without queuing", async () => {
  const rows = await queued();
  const invalid = await completeRefusal(
    await submit("rollback", { expected_run_id: "not-a-run-id" }),
    400,
  );
  const response = await submit("rollback", {
    expected_run_id: ROLLBACK_BODY.expected_run_id.toUpperCase(),
  });
  const refused = await completeRefusal(response, 400);
  expect(refused).toEqual(invalid);
  expect((await events(response)).map((event) => event.status)).toEqual([
    "decided",
    "ops_invalid_input",
  ]);
  expect(await queued()).toEqual(rows);
});

it("inspection repeats dataset authorization", async () => {
  const roles = ["ops_reader", "viewer"];
  const cookie = await signIn(built, roles);
  const response = await submit("ops_explain", { target: TARGET }, cookie);
  expect(response.status).toBe(202);
  const accepted = opsRequest.parse(await response.json());
  const runId = randomUUID();
  const report = {
    as_of: new Date().toISOString(),
    git_sha: SHA,
    items: [
      {
        kind: "plan",
        name: "orders",
        values: { plan: "PRIVATE PLAN", measured: null },
      },
    ],
    checks: [],
    next_cursor: null,
  };
  // Persisted inspection evidence only. No worker lifecycle is exercised here.
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status,finished_at) values($1,'ops_explain','manual',$2,'passed',now())",
    [runId, SHA],
  );
  await migrator.query(
    "insert into run_step(run_id,kind,name,started_at,wall_ms,status,detail) values($1,'ops','result',now(),1,'passed',$2)",
    [runId, { result: report }],
  );
  await migrator.query(
    "update job_request set run_id=$2,taken_at=now() where id=$1",
    [accepted.request_id, runId],
  );
  const visible = await inspect(accepted.request_id, cookie);
  expect(visible.status).toBe(200);
  expect(opsRequest.parse(await visible.json())).toEqual({
    request_id: accepted.request_id,
    run_id: runId,
    status: "passed",
    result: report,
  });
  roles.splice(1);
  await grantAccess(built.access.assignments);
  const hidden = await inspect(accepted.request_id, cookie);
  const missing = await inspect(randomUUID(), cookie);
  expect(hidden.status).toBe(404);
  expect(missing.status).toBe(404);
  expect(await body(hidden)).toEqual(await body(missing));
  expect(await events(hidden)).toContainEqual(
    expect.objectContaining({
      action: "ops_plan_query",
      resource_id: "orders",
      decision: "deny",
      status: "forbidden",
    }),
  );
});

it("authenticates job routes for the API audience and preserves bearer precedence", async () => {
  const account = await enrolled({ roles: ["admin"] });
  const issued = await body(await account.token(undefined, { resource: MCP }));
  for (const headers of [
    {},
    { cookie: admin, authorization: "Bearer invalid" },
    { cookie: admin, authorization: `Bearer ${String(issued.access_token)}` },
  ]) {
    const target = appFor(account.built);
    for (const [path, method] of [
      ["jobs/rollback", "POST"],
      [`requests/${randomUUID()}`, "GET"],
      ["rollback/current", "GET"],
    ] as const) {
      const response = await from(target, `/api/v1/ops/${path}`, {
        method,
        headers,
        ...(method === "POST" && { body: "{" }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("Bearer");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  }
  const accepted = opsRequest.parse(
    await (await submit("ops_disk", {}, reader)).json(),
  );
  const apiAccount = await withApiKeys({ roles: ["ops_reader"] });
  const key = await apiAccount.make();
  const inspected = await from(
    appFor(apiAccount.built),
    `/api/v1/ops/requests/${accepted.request_id}`,
    { headers: { authorization: `Bearer ${key.key}` } },
  );
  expect(inspected.status).toBe(200);
  expect(opsRequest.parse(await inspected.json())).toEqual(accepted);
  const viewer = await signIn(built, ["viewer"]);
  for (const response of [
    await submit("rollback", ROLLBACK_BODY, viewer),
    await inspect(accepted.request_id, viewer),
  ]) {
    await completeRefusal(response, 403);
    expect(await events(response)).toContainEqual(
      expect.objectContaining({ decision: "deny", status: "forbidden" }),
    );
  }
});

it("checks browser origins and fetch sites before parsing POST bodies", async () => {
  for (const extra of [
    { origin: "https://attacker.invalid" },
    { origin: "null" },
    { origin: `${BASE}/` },
    { origin: BASE, "sec-fetch-site": "cross-site" },
    { origin: BASE, "sec-fetch-site": "same-site" },
    { origin: BASE, "sec-fetch-site": "none" },
    {},
  ]) {
    const response = await from(app, "/api/v1/ops/jobs/rollback", {
      method: "POST",
      headers: { cookie: admin, "content-type": "application/json", ...extra },
      body: "{",
    });
    expect(response.status).toBe(403);
    expect(await events(response)).toEqual([]);
  }
  const accepted = await from(app, "/api/v1/ops/jobs/rollback", {
    method: "POST",
    headers: {
      cookie: admin,
      origin: BASE,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(ROLLBACK_BODY),
  });
  expect(accepted.status).toBe(202);
});

it("inspection refuses foreign sites and origins before charging or auditing", async () => {
  const accepted = opsRequest.parse(
    await (await submit("ops_disk", {}, reader)).json(),
  );
  const counters = async () =>
    (
      await pool.query<Record<string, unknown>>(
        "select principal_id,bucket,window_start,count from query_rate order by principal_id,bucket,window_start",
      )
    ).rows;
  const before = await counters();
  for (const headers of [
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "" },
    { origin: "https://attacker.invalid" },
    { origin: "null" },
  ]) {
    for (const cookie of [reader, ""]) {
      const response = await from(
        app,
        `/api/v1/ops/requests/${accepted.request_id}`,
        { headers: { ...headers, cookie } },
      );
      expect(response.status).toBe(cookie ? 403 : 401);
      expect(await events(response)).toEqual([]);
      expect(await counters()).toEqual(before);
    }
  }
  for (const site of ["same-origin", "none"]) {
    const response = await from(
      app,
      `/api/v1/ops/requests/${accepted.request_id}`,
      { headers: { cookie: reader, origin: BASE, "sec-fetch-site": site } },
    );
    expect(response.status).toBe(200);
    expect(opsRequest.parse(await response.json())).toEqual(accepted);
  }
});

it("missing operational requests have fixed actionable refusals", async () => {
  const missing = await inspect(randomUUID());
  expect(missing.status).toBe(404);
  expect(await body(missing)).toEqual({
    error: "ops_not_found",
    message:
      "No operational resource is available to you. Use an authorized request id.",
    field: "request",
    value: null,
    rule: "Operational evidence must exist and be visible to this caller.",
    suggestion: "Use the request id returned by an authorized mb ops command.",
  });
});

it("bounds JSON and returns complete stable parser refusals without queue writes", async () => {
  for (const [payload, status] of [
    ["{", 400],
    ["", 400],
    ["null", 400],
    ["{}".padEnd(MAX_BODY_BYTES + 1, " "), 413],
  ] satisfies [string, number][]) {
    const response = await from(app, "/api/v1/ops/jobs/ops_disk", {
      method: "POST",
      headers: {
        cookie: reader,
        origin: BASE,
        "content-type": "application/json",
      },
      body: payload,
    });
    const result = await body(response);
    expect(response.status).toBe(status);
    expect(result).toMatchObject({
      error: stringMatcher,
      field: "body",
      value: payload === "null" ? "(invalid)" : null,
      rule: stringMatcher,
      suggestion: stringMatcher,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await queued()).toEqual([]);
  }
  for (const response of [
    await submit("ops_disk?extra=1", {}, reader),
    await inspect(`${randomUUID()}?extra=1`),
  ]) {
    await completeRefusal(response, 400);
  }
  expect(await queued()).toEqual([]);
});

it("refuses work or its answer when audit persistence fails", async () => {
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query("lock audit_event in access exclusive mode");
  try {
    const denied = await submit("rollback", ROLLBACK_BODY);
    expect(denied.status).toBe(503);
    expect(denied.headers.get("Retry-After")).toBe("5");
    expect(await body(denied)).toEqual({
      error: "unavailable",
      message:
        "The api cannot decide or record this request right now. Retry in a few seconds.",
      field: "request",
      value: "unavailable",
      rule: "Required services and audit persistence must be available.",
      suggestion: "Retry in a few seconds.",
    });
    expect(await queued()).toEqual([]);
    expect((await inspect(randomUUID())).status).toBe(503);
  } finally {
    await lock.query("rollback");
    lock.release();
  }
});

it("documents exact job bodies, response references and common refusals", async () => {
  const specs = await generateSpecs(app);
  const post = specs.paths["/api/v1/ops/jobs/{job}"]?.post;
  const get = specs.paths["/api/v1/ops/requests/{id}"]?.get;
  expect(post).toMatchObject({
    operationId: "ops_enqueue_job",
    requestBody: {
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/OpsEnqueueBody" },
        },
      },
    },
    parameters: [
      {
        name: "job",
        schema: {
          type: "string",
          enum: [
            "ops_explain",
            "ops_disk",
            "bench",
            "rollback",
            "restore_test",
          ],
        },
      },
    ],
  });
  expect(get?.operationId).toBe("ops_request");
  for (const [operation, status] of [
    [post, 202],
    [get, 200],
  ] as const) {
    expect(operation?.security).toEqual([
      { bearerAuth: [] },
      { sessionCookie: [] },
    ]);
    expect(operation?.responses[status]).toMatchObject({
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/OpsRequest" },
        },
      },
    });
    for (const code of [
      status,
      400,
      401,
      403,
      404,
      409,
      413,
      414,
      429,
      500,
      502,
      503,
    ])
      expect(operation?.responses[code]).toHaveProperty("headers.X-Request-Id");
  }
});
