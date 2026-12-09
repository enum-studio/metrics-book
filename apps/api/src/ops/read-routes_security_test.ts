import { DEFAULT_UI } from "../services/ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { grantAccess } from "../../test/database-grants.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { generateSpecs } from "hono-openapi";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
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
import type { AppEnv } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { queryRoutes } from "../rest/query.js";
import { createSemanticEngine } from "../semantic/engine.js";
import { createOpsAction } from "../services/ops-action.js";
import { createOpsBudgets } from "../services/ops-budgets.js";
import { createOpsHealth } from "../services/ops-health.js";
import { createOpsQueries } from "../services/ops-queries.js";
import { createOpsWork } from "../services/ops-work.js";
import { createQueryEvidence } from "../services/query-evidence.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultLinks } from "../services/query-result-links.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import {
  opsReport,
  opsQueriesReport,
  opsRunReport,
  opsWhoami,
} from "./components.js";
import { createMonitoringClient } from "./monitoring-client.js";
import { opsReadRoutes } from "./read-routes.js";

await vi.hoisted(async () => {
  await (await import("../../test/database.js")).isolateDatabase("ops_work");
});
const stringValue: unknown = expect.any(String);
const SHA = "a".repeat(40);
const RUN = randomUUID();
const DISK = randomUUID();
const REQUEST = randomUUID();
const DATASET = "ecommerce_profit";
const PATHS = [
  "/top",
  `/runs/${RUN}`,
  "/queries",
  `/diff/${SHA}`,
  "/doctor",
  "/whoami",
  "/check",
  `/disk/${REQUEST}`,
];
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  statement_timeout: 30_000,
  lock_timeout: 200,
});
const reportsPool = new pg.Pool({
  connectionString: roleUrl("api_rw"),
  max: 2,
  statement_timeout: 5000,
});
const audit = createAuditLog(auditPool, pool);
const act = createOpsAction({
  limiter: createRateLimiter(pool),
  authorizer,
  audit,
});
const catalog = {
  names: () => [DATASET],
  attributes: (name: string) =>
    Promise.resolve(
      name === DATASET ? datasetAttributes(["domain:finance"]) : null,
    ),
};
const budgets = createOpsBudgets({
  pool: reportsPool,
  act,
  gitSha: SHA,
  budgets: {
    entries: [
      {
        name: "transform",
        measure: "transform_wall_ms",
        maximum: 300000,
        selector: null,
      },
      {
        name: "quiet",
        measure: "query_p95_ms",
        maximum: 800,
        selector: "quiet",
      },
    ],
  },
});
const services = {
  work: createOpsWork({
    pool: reportsPool,
    act,
    gitSha: SHA,
    authorizer,
    catalog,
  }),
  queries: createOpsQueries({
    pool: reportsPool,
    act,
    audit,
    authorizer,
    catalog,
    gitSha: SHA,
  }),
  budgets,
  health: createOpsHealth({
    externalCheckUrl: null,
    pool: reportsPool,
    act,
    gitSha: SHA,
    budgets,
    engine: createSemanticEngine({
      weekStarts: "monday",
      anfraUrl: new URL("http://127.0.0.1:1"),
      timeoutMs: 100,
    }),
    monitoring: createMonitoringClient(null),
    projectRoot: ".metrics_book/state/no-project",
  }),
};
const built = build([]);
const authenticate = createAuthenticate(built.auth, apiKeyRuntime(pool));
const resource = resourcesFor(new URL(BASE)).api;
function appFor(identity: Built = built, selected = services) {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    const requestId = randomUUID();
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);
    await next();
  });
  app.route(
    "/api/v1/ops",
    opsReadRoutes(
      createAuthenticate(identity.auth, apiKeyRuntime(pool)),
      resource,
      selected,
    ),
  );
  return app;
}
const app = appFor();
let reader: string;
let admin: string;
const report = {
  as_of: new Date().toISOString(),
  git_sha: SHA,
  items: [
    {
      kind: "storage",
      name: "warehouse",
      values: { storage_scope: "warehouse", bytes: 123 },
    },
  ],
  checks: [],
  next_cursor: null,
};
beforeAll(async () => {
  reader = await signIn(built, ["ops_reader"]);
  admin = await signIn(built, ["admin"]);
  await migrator.query(
    `insert into run (id,job,trigger,git_sha,status,started_at,finished_at)
    values ($1,'transform','deploy',$2,'passed',now()-interval '2 days',now()-interval '2 days'),
      ($3,'transform','deploy',$4,'passed',now()-interval '25 hours',now()-interval '25 hours'),
      ($5,'ops_disk','manual',$4,'passed',now(),now())`,
    [randomUUID(), "b".repeat(40), RUN, SHA, DISK],
  );
  await migrator.query(
    `insert into run_step (run_id,name,kind,started_at,wall_ms,status,detail)
    values ($1,'build','dbt_build',now()-interval '25 hours',100,'passed','{}'),
    ($1,'orders','dbt_model',now()-interval '25 hours',100,'passed','{}'),
    ($2,'result','ops',now(),1,'passed',$3)`,
    [RUN, DISK, { result: report }],
  );
  await migrator.query(
    "insert into job_request (id,job,requested_by,run_id) values ($1,'ops_disk','sample',$2)",
    [REQUEST, DISK],
  );
});
beforeEach(async () => {
  reader = await signIn(built, ["ops_reader"]);
});
afterAll(async () => {
  await Promise.all([auditPool.end(), reportsPool.end()]);
});

async function request(
  path: string,
  headers: NonNullable<RequestInit["headers"]> = { cookie: reader },
  target = app,
) {
  return from(target, `/api/v1/ops${path}`, { headers });
}
async function auditRows(response: Response) {
  return (
    await pool.query<{ decision: string; status: string }>(
      "select decision,status from audit_event where request_id=$1 and resource_kind='ops' order by id",
      [response.headers.get("X-Request-Id")],
    )
  ).rows;
}

it("every ops read authenticates and audits policy denial", async () => {
  for (const roles of [["ops_reader"], ["admin"], ["viewer"], []]) {
    const person = await signIn(built, roles);
    const account = await withApiKeys({ roles });
    const key = await account.make();
    for (const [target, headers] of [
      [app, { cookie: person }],
      [appFor(account.built), { authorization: `Bearer ${key.key}` }],
    ] satisfies [
      ReturnType<typeof appFor>,
      NonNullable<RequestInit["headers"]>,
    ][]) {
      for (const path of PATHS) {
        const response = await request(path, headers, target);
        expect(response.status, path).toBe(
          roles.includes("ops_reader") || roles.includes("admin") ? 200 : 403,
        );
        expect(response.headers.get("cache-control")).toBe("no-store");
        if (response.status === 200) {
          const shape =
            path === "/queries"
              ? opsQueriesReport
              : path === "/whoami"
                ? opsWhoami
                : path.startsWith("/runs/")
                  ? opsRunReport
                  : opsReport;
          expect(shape.safeParse(await response.json()).success).toBe(true);
          expect(await auditRows(response)).toEqual([
            { decision: "allow", status: "decided" },
            { decision: "allow", status: "ok" },
          ]);
        } else {
          expect(await body(response)).toMatchObject({
            error: "forbidden",
            field: "permission",
            value: "read",
            rule: "ops/read",
            suggestion: stringValue,
          });
          expect(await auditRows(response)).toEqual([
            { decision: "deny", status: "forbidden" },
          ]);
        }
      }
      for (const path of [
        "/top?since=bad",
        "/runs/not-a-uuid",
        "/queries?slow=yes",
        "/diff/HEAD~1",
        "/doctor?unknown=1",
        "/whoami?unknown=1",
        "/check?unknown=1",
        "/disk/not-a-uuid",
      ]) {
        const response = await request(path, headers, target);
        expect(response.status, path).toBe(
          roles.includes("ops_reader") || roles.includes("admin") ? 400 : 403,
        );
        if (response.status === 403)
          expect(await auditRows(response)).toEqual([
            { decision: "deny", status: "forbidden" },
          ]);
      }
    }
    await migrator.query(
      "update service_account_api_key set revoked_at=now() where id=$1",
      [key.id],
    );
    for (const path of PATHS) {
      expect((await request(path)).headers.get("X-Request-Id")).toBeTruthy();
      expect((await request(path, {}, app)).status).toBe(401);
      expect(
        (
          await request(
            path,
            { authorization: `Bearer ${key.key}`, cookie: person },
            appFor(account.built),
          )
        ).status,
      ).toBe(401);
    }
  }
  const account = await enrolled({ roles: ["ops_reader"] });
  const issued = await body(await account.token(undefined, { resource: MCP }));
  expect(typeof issued.access_token).toBe("string");
  for (const path of PATHS) {
    expect(
      (
        await request(
          path,
          {
            authorization: `Bearer ${String(issued.access_token)}`,
            cookie: reader,
          },
          appFor(account.built),
        )
      ).status,
    ).toBe(401);
    expect((await request(`${path}?unknown=1`, {})).status).toBe(401);
  }
});

it("whoami returns only the caller's id, kind and roles to those who may read ops", async () => {
  for (const roles of [["viewer", "ops_reader"], ["admin"], ["viewer"], []]) {
    const account = await withApiKeys({ roles });
    const key = await account.make();
    const response = await request(
      "/whoami",
      { authorization: `Bearer ${key.key}` },
      appFor(account.built),
    );
    if (roles.includes("ops_reader") || roles.includes("admin")) {
      expect(response.status).toBe(200);
      expect(await body(response)).toEqual({
        id: account.name,
        kind: "service_account",
        roles: [...roles].sort(),
      });
    } else {
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "forbidden" });
    }
  }
  expect((await request("/whoami", {}, app)).status).toBe(401);
});

it("a run report carries the run's own start from the database", async () => {
  const response = await request(`/runs/${RUN}`);
  expect(response.status).toBe(200);
  const { started_at } = opsRunReport.parse(await response.json());
  const row = (
    await migrator.query<{ started_at: Date }>(
      "select started_at from run where id=$1",
      [RUN],
    )
  ).rows[0];
  expect(started_at).toBe(row?.started_at.toISOString());
  for (const roles of [["viewer"], []]) {
    const denied = await request(`/runs/${RUN}`, {
      cookie: await signIn(built, roles),
    });
    expect(denied.status).toBe(403);
    const refusal = await body(denied);
    expect(refusal).toMatchObject({
      error: "forbidden",
      field: "permission",
      value: "read",
      rule: "ops/read",
    });
    expect(JSON.stringify(refusal)).not.toContain("started_at");
  }
});

it("budget failure keeps all checks in a 200 response", async () => {
  for (const path of ["/check", "/doctor"]) {
    const response = await request(path);
    expect(response.status).toBe(200);
    const result = opsReport.parse(await response.json());
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "transform",
          evidence: "stale",
          passed: false,
        }),
        expect.objectContaining({
          field: "quiet",
          evidence: "no_evidence",
          passed: true,
          value: null,
        }),
      ]),
    );
    expect(
      result.checks.some(
        (check) => check.field === "transform_freshness" && !check.passed,
      ),
    ).toBe(true);
  }
});

it("rejects repeated, unknown and out-of-range inputs and non-disk requests", async () => {
  for (const path of [
    "/top?since=0h",
    "/top?since=721h",
    "/top?since=1h%0A",
    "/queries?since=24h%0A",
    "/top?since=1h&since=2h",
    "/top?sort=wall&sort=cpu",
    "/top?sort=no",
    "/top?extra=1",
    "/queries?slow=1",
    "/queries?slow=true&slow=false",
    "/queries?since=1h&since=2h",
    "/queries?extra=1",
    `/runs/${RUN}?extra=1`,
    `/disk/${REQUEST}?extra=1`,
    "/diff/aaaa",
    `/diff/${SHA}%0A`,
    "/runs/00000000-0000-0000-0000-00000000000z",
    "/check?x=1&x=2",
  ]) {
    const response = await request(path);
    expect(response.status, path).toBe(400);
    expect(await body(response)).toMatchObject({
      error: stringValue,
      field: stringValue,
      value: stringValue,
      rule: stringValue,
      suggestion: stringValue,
    });
  }
  for (const path of [
    "/top?since=1h&sort=cpu",
    "/top?since=720h&sort=memory",
    "/queries?slow=false",
    "/queries?slow=true",
  ])
    expect((await request(path)).status).toBe(200);
  const other = randomUUID();
  await migrator.query(
    "insert into job_request (id,job,requested_by) values ($1,'rollback','sample')",
    [other],
  );
  const hidden = await request(`/disk/${other}`);
  const missing = await request(`/disk/${randomUUID()}`);
  expect(hidden.status).toBe(404);
  expect(await body(hidden)).toEqual(await body(missing));
  expect((await request(`/runs/${randomUUID()}`)).status).toBe(404);
  expect((await request(`/diff/${"c".repeat(64)}`)).status).toBe(409);
});

it("authenticates before refusing foreign fetch sites and origins", async () => {
  for (const path of PATHS) {
    for (const headers of [
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "" },
      { origin: "https://attacker.invalid" },
      { origin: "null" },
    ]) {
      expect((await request(path, headers)).status).toBe(401);
      const refused = await request(path, { ...headers, cookie: reader });
      expect(refused.status).toBe(403);
      expect(await auditRows(refused)).toEqual([]);
    }
    for (const site of ["same-origin", "none"])
      expect(
        (
          await request(path, {
            cookie: reader,
            origin: BASE,
            "sec-fetch-site": site,
          })
        ).status,
      ).toBe(200);
  }
});

it("refuses reports when the final audit write fails", async () => {
  const failingAct = createOpsAction({
    limiter: createRateLimiter(pool),
    authorizer,
    audit: {
      record: async (event) => {
        if (event.status !== "ok") return audit.record(event);
        const lock = await migrator.connect();
        await lock.query("begin");
        await lock.query("lock audit_event in access exclusive mode");
        try {
          await audit.record(event);
        } finally {
          await lock.query("rollback");
          lock.release();
        }
      },
    },
  });
  const target = appFor(built, {
    ...services,
    work: createOpsWork({
      pool: reportsPool,
      act: failingAct,
      gitSha: SHA,
      authorizer,
      catalog,
    }),
  });
  const response = await request("/top", { cookie: reader }, target);
  expect(response.status).toBe(503);
  expect(await body(response)).toMatchObject({
    error: "unavailable",
    field: "request",
    value: "unavailable",
    rule: "Required services and audit persistence must be available.",
    suggestion: "Retry in a few seconds.",
  });
  expect(await auditRows(response)).toEqual([
    { decision: "allow", status: "decided" },
  ]);
});

it("documents exact operations, text booleans, named reports and refusal metadata", async () => {
  const specs = await generateSpecs(app);
  const text = JSON.stringify(specs);
  for (const id of [
    "ops_top",
    "ops_run",
    "ops_queries",
    "ops_diff",
    "ops_doctor",
    "ops_whoami",
    "ops_check",
    "ops_disk_report",
  ])
    expect(text).toContain(`"operationId":"${id}"`);
  expect(text).toContain('"enum":["true","false"]');
  const operations = Object.values(specs.paths).flatMap((path) =>
    path.get ? [path.get] : [],
  );
  for (const operation of operations) {
    expect(operation.operationId).toEqual(expect.any(String));
    expect(operation.security).toEqual([
      { bearerAuth: [] },
      { sessionCookie: [] },
    ]);
    expect(operation.responses[200]).toMatchObject({
      content: {
        "application/json": {
          schema: {
            $ref: `#/components/schemas/${
              operation.operationId === "ops_top"
                ? "OpsTopReport"
                : operation.operationId === "ops_queries"
                  ? "OpsQueriesReport"
                  : operation.operationId === "ops_whoami"
                    ? "OpsWhoami"
                    : operation.operationId === "ops_run"
                      ? "OpsRunReport"
                      : "OpsReport"
            }`,
          },
        },
      },
    });
    for (const status of [
      200, 400, 401, 403, 404, 409, 414, 429, 500, 502, 503,
    ])
      expect(operation.responses[status]).toHaveProperty(
        "headers.X-Request-Id",
      );
  }
  expect(operations.map((operation) => operation.operationId)).toContain(
    "ops_top",
  );
  expect(specs.components.schemas?.OpsTopReport).toMatchObject({
    properties: { items: { maxItems: 200 } },
  });
  expect(specs.components.schemas?.OpsReport).toMatchObject({
    properties: { items: { maxItems: 100 } },
  });
  expect(specs.components.schemas?.Refusal).toHaveProperty("required", [
    "error",
    "message",
    "field",
    "value",
    "rule",
    "suggestion",
  ]);
});

it("filters real compiled SQL using current dataset permission", async () => {
  const anfra = await warmAnfraFixture();
  try {
    const queries = createQueryService({
      ui: DEFAULT_UI,
      pool,
      authorizer,
      audit,
      catalog,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      engine: anfra.engine,
      evidence: createQueryEvidence(pool, SHA),
      results: createQueryResultStore(pool),
      publicBaseUrl: new URL(BASE),
    });
    const queryApp = appFor();
    queryApp.route(
      "/api/v1",
      queryRoutes(
        authenticate,
        resource,
        queries,
        createQueryResultLinks({ pool, auth: built.auth }),
      ),
    );
    const executed = await from(queryApp, "/api/v1/query", {
      method: "POST",
      headers: {
        cookie: admin,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        dataset: DATASET,
        aql: "explore { measures { total_gross_profit_excl_vat } }",
      }),
    });
    expect(executed.status).toBe(200);
    const stored = (
      await pool.query<{ sql: string }>(
        "select sql from query_execution order by at desc limit 1",
      )
    ).rows[0];
    if (!stored) throw new Error("Real query produced no SQL evidence");
    const denied = opsQueriesReport.parse(
      await (await request("/queries")).json(),
    );
    const permitted = await signIn(built, ["ops_reader", "finance_viewer"]);
    const visible = opsQueriesReport.parse(
      await (await request("/queries", { cookie: permitted })).json(),
    );
    const visibleValues: unknown = expect.objectContaining({
      compiled_sql: stored.sql,
      sql_redacted: false,
    });
    const hiddenValues: unknown = expect.objectContaining({
      compiled_sql: null,
      sql_hash: null,
      sql_redacted: true,
    });
    expect(visible.items.filter((item) => item.kind === "sql")).toEqual([
      expect.objectContaining({
        values: visibleValues,
      }),
    ]);
    expect(denied.items.filter((item) => item.kind === "sql")).toEqual([
      expect.objectContaining({
        values: hiddenValues,
      }),
    ]);
    for (const path of ["/top", `/runs/${RUN}`, `/diff/${SHA}`])
      expect(JSON.stringify(await (await request(path)).json())).not.toContain(
        stored.sql,
      );
  } finally {
    anfra.close();
  }
}, 180000);

it("limits each principal before policy and audit", async () => {
  for (const roles of [["ops_reader"], ["viewer"]]) {
    const cookie = await signIn(built, roles);
    let policyCalls = 0;
    const limitedAct = createOpsAction({
      authorizer: {
        hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
        authorize: (...args) => {
          policyCalls += 1;
          return authorizer.authorize(...args);
        },
      },
      audit,
      limiter: createRateLimiter(pool, { limit: 5, windowSeconds: 86400 }),
    });
    const target = appFor(built, {
      ...services,
      work: createOpsWork({
        pool: reportsPool,
        act: limitedAct,
        gitSha: SHA,
        authorizer,
        catalog,
      }),
    });
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => request("/top", { cookie }, target)),
    );
    expect(
      responses.filter(
        (response) =>
          response.status === (roles.includes("ops_reader") ? 200 : 403),
      ),
    ).toHaveLength(5);
    expect(policyCalls).toBe(5);
    const limited = responses.filter((response) => response.status === 429);
    expect(limited).toHaveLength(15);
    for (const response of limited) {
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await body(response)).toMatchObject({
        error: "rate_limited",
        field: stringValue,
        value: "exhausted",
        rule: stringValue,
        suggestion: stringValue,
      });
      expect(await auditRows(response)).toEqual([]);
    }
    expect(
      (
        await request(
          "/top",
          { cookie: await signIn(built, ["ops_reader"]) },
          target,
        )
      ).status,
    ).toBe(200);
  }
});

it("refuses query strings inside authorization before report work", async () => {
  let acquisitions = 0;
  const acquired = () => {
    acquisitions += 1;
  };
  reportsPool.on("acquire", acquired);
  try {
    for (const path of [
      `/runs/${RUN}`,
      `/diff/${SHA}`,
      "/doctor",
      "/whoami",
      "/check",
      `/disk/${REQUEST}`,
    ]) {
      const response = await request(`${path}?x=1`);
      expect(response.status, path).toBe(400);
      expect(await auditRows(response)).toEqual([
        { decision: "allow", status: "decided" },
        { decision: "allow", status: "ops_invalid_input" },
      ]);
    }
    expect(acquisitions).toBe(0);
  } finally {
    reportsPool.off("acquire", acquired);
  }
});

it("validates work inputs before acquiring report connections", async () => {
  const evidence = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 1 });
  let connections = 0;
  evidence.on("connect", () => {
    connections += 1;
  });
  const target = appFor(built, {
    ...services,
    work: createOpsWork({
      pool: evidence,
      act,
      gitSha: SHA,
      authorizer,
      catalog,
    }),
  });
  const cookie = await signIn(built, ["ops_reader"]);
  try {
    for (let index = 0; index < 20; index++)
      expect(
        (
          await request(
            ["/top?since=0h", "/runs/bad", "/diff/HEAD"][index % 3] ??
              "/runs/bad",
            { cookie },
            target,
          )
        ).status,
      ).toBe(400);
    expect(connections).toBe(0);
    for (let index = 0; index < 20; index++)
      expect((await request("/top", { cookie }, target)).status).toBe(200);
    expect(connections).toBe(1);
  } finally {
    await evidence.end();
  }
});

it("rejects dead sessions, removed people and junk bearers beside valid cookies", async () => {
  const dead = await signIn(built, ["ops_reader"]);
  expect(
    (
      await from(built.app, "/api/auth/sign-out", {
        method: "POST",
        headers: { cookie: dead, origin: BASE },
      })
    ).status,
  ).toBe(200);
  const removed = await signIn(built, ["ops_reader"]);
  const rule = built.access.assignments.at(-1);
  if (!rule) throw new Error("Missing issued person's assignment");
  built.access.assignments.splice(built.access.assignments.indexOf(rule), 1);
  await grantAccess(built.access.assignments);
  for (const path of PATHS) {
    expect((await request(path, { cookie: dead })).status).toBe(401);
    expect((await request(path, { cookie: removed })).status).toBe(403);
    expect(
      (await request(path, { cookie: reader, authorization: "Bearer junk" }))
        .status,
    ).toBe(401);
  }
});
