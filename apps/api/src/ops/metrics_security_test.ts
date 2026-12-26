import { DEFAULT_UI } from "../services/ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { idleEventLoop } from "../../test/event-loop-delay.js";
import { cerbosUrl } from "../../test/database.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  authorizer,
  body,
  build,
  enrolled,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { createApp, MAX_BODY_BYTES } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuthFailureObserver } from "../http/request-log.js";
import { createAuth, cookiePrefixFor } from "../auth/auth.js";
import { createAuthorizer } from "../access/authorize.js";
import type { ProjectAccess } from "../access/project-access.js";
import { createOpsAction } from "../services/ops-action.js";
import { createOpsBudgets } from "../services/ops-budgets.js";
import {
  createOpsMetrics,
  createOpsMetricsPool,
} from "../services/ops-metrics.js";
import type { OpsMetrics } from "../services/ops-metrics.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createSemanticEngine } from "../semantic/engine.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

await vi.hoisted(async () => {
  const database = await import("../../test/database.js");
  await database.isolateDatabase("ops_budgets");
});

const SHA = "a".repeat(40);
const stringMatcher: unknown = expect.any(String);
const PATH = "/api/v1/ops/metrics";
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  statement_timeout: 30_000,
  lock_timeout: 150,
});
const act = createOpsAction({
  limiter: createRateLimiter(pool),
  authorizer,
  audit: createAuditLog(auditPool, pool),
});
const built = build([]);
const budgets = createOpsBudgets({
  pool,
  act,
  gitSha: SHA,
  budgets: {
    entries: [
      {
        name: "spend",
        measure: "embedding_month_micro_usd",
        maximum: 5000000,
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
const metrics = createOpsMetrics({
  eventLoop: idleEventLoop,
  pool,
  act,
  budgets,
  access: built.access,
});
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: SHA,
  opsMetrics: metrics,
  apiKeys: apiKeyRuntime(pool),
});
let reader: string;
let viewer: string;
beforeAll(async () => {
  reader = await signIn(built, ["ops_reader"]);
  viewer = await signIn(built, ["viewer"]);
});
afterAll(async () => {
  await auditPool.end();
});
const scrape = (cookie = reader) => from(app, PATH, { headers: { cookie } });
function metricsApp(
  access: ProjectAccess,
  opsMetrics: OpsMetrics,
  providers: Parameters<typeof createAuth>[0]["providers"] = {},
) {
  return createApp({
    pool,
    logger,
    gitSha: SHA,
    opsMetrics,
    apiKeys: apiKeyRuntime(pool),
    auth: createAuth({
      authorizer: createAuthorizer(cerbosUrl()),
      audit: signInAudit,
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      baseUrl: new URL("http://localhost:3000"),
      secret: "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts",
      devSignIn: true,
      trustedProxies: ["127.0.0.1"],
      logger,
      access,
      providers,
    }),
  });
}
const samples = (text: string, metric: string) =>
  text
    .split("\n")
    .filter(
      (line) => line.startsWith(`${metric}{`) || line.startsWith(`${metric} `),
    );

function queryApp(dataset: string, selectedAuthorizer = authorizer) {
  return createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: SHA,
    queries: createQueryService({
      ui: DEFAULT_UI,
      pool,
      results: createQueryResultStore(pool),
      publicBaseUrl: new URL("http://localhost:3000"),
      catalog: {
        names: () => [dataset],
        attributes: (name) =>
          Promise.resolve(
            name === dataset ? datasetAttributes(["domain:finance"]) : null,
          ),
      },
      authorizer: selectedAuthorizer,
      audit: createAuditLog(auditPool, pool),
      limiter: createRateLimiter(pool),
      engine: createSemanticEngine({
        weekStarts: "monday",
        anfraUrl: new URL("http://127.0.0.1:1"),
        timeoutMs: 1000,
      }),
    }),
  });
}
const refusedQuery = (target: ReturnType<typeof createApp>, dataset: string) =>
  from(target, "/api/v1/query", {
    method: "POST",
    headers: {
      cookie: viewer,
      origin: "http://localhost:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify({ dataset, aql: "select margin" }),
  });

it("a real viewer dataset policy denial raises deny exactly once", async () => {
  const dataset = `restricted_${randomUUID().replaceAll("-", "")}`;
  const before = samples(
    await (await scrape()).text(),
    "metrics_book_audit_events_total",
  );
  expect((await refusedQuery(queryApp(dataset), dataset)).status).toBe(404);
  expect(
    (
      await pool.query(
        "select decision,reason,status from audit_event where dataset=$1",
        [dataset],
      )
    ).rows,
  ).toEqual([
    { decision: "deny", reason: "policy", status: "dataset_not_found" },
  ]);
  expect(
    samples(await (await scrape()).text(), "metrics_book_audit_events_total"),
  ).toEqual(
    before.map((line) =>
      line.includes('event="deny"')
        ? line.replace(/\d+$/, (count) => String(Number(count) + 1))
        : line,
    ),
  );
});

it("a real query Cerbos outage and a refused scrape do not raise deny", async () => {
  const dataset = `restricted_${randomUUID().replaceAll("-", "")}`;
  const before = samples(
    await (await scrape()).text(),
    "metrics_book_audit_events_total",
  );
  expect(
    (
      await refusedQuery(
        queryApp(dataset, createAuthorizer(new URL("http://127.0.0.1:1"))),
        dataset,
      )
    ).status,
  ).toBe(503);
  expect(
    (
      await pool.query(
        "select decision,reason,status from audit_event where dataset=$1",
        [dataset],
      )
    ).rows,
  ).toEqual([
    {
      decision: "deny",
      reason: "authorizer_unavailable",
      status: "unavailable",
    },
  ]);
  expect((await scrape(viewer)).status).toBe(403);
  expect(
    samples(await (await scrape()).text(), "metrics_book_audit_events_total"),
  ).toEqual(before);
});

it("viewer cannot scrape while ops reader sees the exact check value", async () => {
  for (const headers of [
    {},
    { authorization: "Bearer junk" },
    {
      cookie: `${SESSION_COOKIE}=junk`,
      origin: "http://localhost:3000",
    },
  ])
    expect((await from(app, PATH, { headers })).status).toBe(401);
  const refused = await scrape(viewer);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    error: "forbidden",
    field: "permission",
    value: "read",
    rule: "ops/read",
    suggestion: stringMatcher,
  });
  expect(
    (
      await pool.query(
        "select decision,status from audit_event where request_id=$1",
        [refused.headers.get("x-request-id")],
      )
    ).rows,
  ).toEqual([{ decision: "deny", status: "forbidden" }]);
  const id = randomUUID();
  await migrator.query(
    `insert into embedding_usage (at,provider,model,tokens,cost_micro_usd,purpose,tokens_estimated,duration_ms,request_id)
    values (date_trunc('month',now()),'openai','sample',1,9007199254740993,'query',false,1,$1)`,
    [id],
  );
  await migrator.query(
    `insert into ask_in_search_use (at,person_id,provider,model,request_id,hold_micro_usd,cost_micro_usd)
    values (date_trunc('month',now()),'sample','anthropic','sample',$1,5,3),
           (date_trunc('month',now()),'sample','anthropic','sample',$1,5,null)`,
    [id],
  );
  const observation = (await budgets.measure(new Date())).find(
    (entry) => entry.field === "spend",
  );
  expect(observation).toMatchObject({
    value: "9007199254740993",
    unit: "micro_usd",
    evidence: "measured",
    passed: false,
  });
  const response = await scrape();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(
    "text/plain; version=0.0.4; charset=utf-8",
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(text).toContain(
    `metrics_book_budget_value{name="spend"} ${String(observation?.value)}\n`,
  );
  expect(text).toContain('metrics_book_budget_limit{name="spend"} 5000000\n');
  expect(text).toContain(
    'metrics_book_budget_evidence{name="spend",state="measured"} 1\n',
  );
  expect(text).toContain('metrics_book_budget_failed{name="spend"} 1\n');
  expect(text).toContain(
    'metrics_book_budget_evidence{name="quiet",state="no_evidence"} 1\n',
  );
  expect(text).toContain('metrics_book_budget_failed{name="quiet"} 0\n');
  expect(text).not.toContain('metrics_book_budget_value{name="quiet"}');
  expect(text).toContain(
    'metrics_book_budget_evidence{name="transform_freshness",state="missing"} 1\n',
  );
  expect(text).toContain(
    'metrics_book_budget_failed{name="transform_freshness"} 1\n',
  );
  expect(text).toContain(
    "metrics_book_embedding_month_micro_usd 9007199254740993\n",
  );
  expect(text).toContain("metrics_book_ask_month_micro_usd 8\n");
  expect(samples(text, "metrics_book_query_duration_ms")).toEqual([]);
  expect(samples(text, "metrics_book_step_peak_rss_bytes")).toEqual([]);
  expect(
    (
      await pool.query(
        "select decision,status from audit_event where request_id=$1 order by id",
        [response.headers.get("x-request-id")],
      )
    ).rows,
  ).toEqual([
    { decision: "allow", status: "decided" },
    { decision: "allow", status: "ok" },
  ]);
});

it("failed auth increments only bounded process counters", async () => {
  const before = samples(
    await (await scrape()).text(),
    "metrics_book_auth_failures_total",
  );
  const failures = [
    "/api/auth/dev/sign-in",
    "/api/auth/oauth2/token",
    "/api/auth/device/code",
    "/sign-in",
  ];
  for (const path of failures) {
    const response = await from(app, path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  }
  for (const path of [
    "/api/auth/sign-in/social",
    "/api/auth/not-a-route",
    "/api/auth/callback/a/b",
    "/sign-in/extra",
    "/unrelated",
  ])
    await from(app, path, { method: "POST" });
  const after = samples(
    await (await scrape()).text(),
    "metrics_book_auth_failures_total",
  );
  const routes = [
    "/api/auth/dev/sign-in",
    "/api/auth/sign-in/social",
    "/api/auth/callback/*",
    "/api/auth/oauth2/token",
    "/api/auth/device/code",
    "/sign-in",
    "/device",
  ];
  expect(before).toHaveLength(7);
  expect(after).toEqual(
    routes.map(
      (route, index) =>
        `metrics_book_auth_failures_total{route="${route}"} ${String(Number(before[index]?.split(" ").at(-1)) + (failures.includes(route) ? 1 : 0))}`,
    ),
  );
  const fresh = createAuthFailureObserver();
  expect(fresh.snapshot()).toEqual(
    routes.map((route) => ({ route, count: 0 })),
  );
  const observe = (path: string, status: number) =>
    fresh.observe(
      new Request(`http://localhost:3000${path}`, { method: "POST" }),
      new Response(null, { status }),
    );
  await observe("/api/auth/callback/provider-chosen-by-client", 400);
  await observe("/api/auth/callback/another", 200);
  await observe("/api/auth/callback/nonexistent", 404);
  await observe("/device", 403);
  await observe("/sign-in/extra", 401);
  expect(fresh.snapshot()).toEqual(
    routes.map((route) => ({
      route,
      count: route === "/api/auth/callback/*" || route === "/device" ? 1 : 0,
    })),
  );
});

it("scrapes do not create security alert events", async () => {
  const requestId = randomUUID();
  const baseline = samples(
    await (await scrape()).text(),
    "metrics_book_audit_events_total",
  );
  await migrator.query(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
    values ('person','PRIVATE_PRINCIPAL','api',$1,'create_service_account_api_key','admin','PRIVATE_SQL','allow','decided'),
    ('person','PRIVATE_PRINCIPAL','api',$1,'create_service_account_api_key','admin','PRIVATE_SQL','allow','ok')`,
    [requestId],
  );
  const first = await (await scrape()).text();
  expect(samples(first, "metrics_book_audit_events_total")).toEqual(
    baseline.map((line) =>
      line.includes('event="deny"')
        ? line
        : line.replace(/\d+$/, (count) => String(Number(count) + 1)),
    ),
  );
  for (let index = 0; index < 3; index++) {
    const text = await (await scrape()).text();
    expect(samples(text, "metrics_book_audit_events_total")).toEqual(
      samples(first, "metrics_book_audit_events_total"),
    );
    for (const forbidden of [
      "PRIVATE_SQL",
      "PRIVATE_PRINCIPAL",
      requestId,
      "request_id",
      "principal_id",
      "job_next_deadline",
      "container_memory",
      "container_cpu",
      "disk_free_ratio",
    ])
      expect(text).not.toContain(forbidden);
  }
});

it("exports measured result percentiles and RSS with bounded catalogue labels", async () => {
  const run = randomUUID();
  await migrator.query(
    `insert into run (id,job,trigger,git_sha,started_at,finished_at,status)
    values ($1,'transform','manual',$2,now()-interval '2 minutes',now()-interval '1 minute','passed')`,
    [run, SHA],
  );
  await migrator.query(
    `insert into run_step (run_id,name,kind,started_at,wall_ms,peak_rss_bytes,status,detail)
    values ($1,'build','dbt_build',now()-interval '1 minute',12,12345,'passed','{"system_peak_buffer_memory":999999}'),
    ($1,'result','ops',now()-interval '1 minute',0,999999,'passed','{}')`,
    [run],
  );
  await migrator.query(
    `insert into catalog_node (id,kind,layer,name,dataset,datasets) values ('dataset:sales','dataset','semantic','sales','sales',array['sales'])`,
  );
  for (const [status, dataset, duration] of [
    ["ok", "sales", 1],
    ["ok", "sales", 10],
    ["decided", "sales", 99999],
    ["ok", "PRIVATE_SQL", 99999],
  ] as const)
    await migrator.query(
      `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,dataset,duration_ms)
      values ('person','sample','api',$1,'query','dataset',$2,'allow',$3,$2,$4)`,
      [randomUUID(), dataset, status, duration],
    );
  const text = await (await scrape()).text();
  expect(samples(text, "metrics_book_query_duration_ms")).toEqual([
    'metrics_book_query_duration_ms{dataset="sales",quantile="0.5"} 5.5',
    'metrics_book_query_duration_ms{dataset="sales",quantile="0.95"} 9.55',
  ]);
  expect(samples(text, "metrics_book_step_peak_rss_bytes")).toEqual([
    'metrics_book_step_peak_rss_bytes{kind="dbt_build"} 12345',
  ]);
  expect(text).toContain(
    'metrics_book_budget_evidence{name="transform_freshness",state="measured"} 1\n',
  );
  expect(text).toContain("metrics_book_queue_oldest_seconds 0\n");
  await migrator.query(
    "insert into job_request (job,args,requested_by,requested_at) values ('ops_disk','{}','sample',now()-interval '2 minutes')",
  );
  const queued = await (await scrape()).text();
  expect(
    Number(
      samples(queued, "metrics_book_queue_oldest_seconds")[0]
        ?.split(" ")
        .at(-1),
    ),
  ).toBeGreaterThanOrEqual(120);
});

it("a deploy's catalog that waits for its own chain does not age the queue", async () => {
  const [request, chain] = [randomUUID(), randomUUID()];
  const runner = await migrator.connect();
  const oldest = async () =>
    Number(
      samples(
        await (await scrape()).text(),
        "metrics_book_queue_oldest_seconds",
      )[0]
        ?.split(" ")
        .at(-1),
    );
  try {
    await migrator.query(
      "insert into job_request (id,job,args,trigger,requested_by,requested_at) values ($1,'catalog',$2,'deploy','worker',now()-interval '30 minutes')",
      [request, { git_sha: SHA }],
    );
    expect(await oldest()).toBeGreaterThanOrEqual(1800);
    await migrator.query(
      "insert into run (id,job,trigger,git_sha,status) values ($1,'chain','deploy',$2,'running')",
      [chain, SHA],
    );
    await runner.query(
      "select pg_advisory_lock(hashtext('metrics_book.run'),hashtext($1))",
      [chain],
    );
    expect(await oldest()).toBeLessThan(1800);
    await runner.query("select pg_advisory_unlock_all()");
    expect(await oldest()).toBeGreaterThanOrEqual(1800);
  } finally {
    await runner.query("select pg_advisory_unlock_all()");
    runner.release();
    await migrator.query("delete from job_request where id=$1", [request]);
    await migrator.query("delete from run where id=$1", [chain]);
  }
});

it("declared ops service credentials scrape and revoked keys have no expiry sample", async () => {
  const account = await withApiKeys({ roles: ["ops_reader"] });
  const key = await account.make();
  const service = createOpsMetrics({
    eventLoop: idleEventLoop,
    pool,
    act,
    budgets,
    access: account.built.access,
  });
  const target = createApp({
    pool,
    auth: account.built.auth,
    logger,
    gitSha: SHA,
    opsMetrics: service,
    apiKeys: apiKeyRuntime(pool),
  });
  const response = await from(target, PATH, {
    headers: { authorization: `Bearer ${key.key}` },
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  const expiry = (
    await pool.query<{ value: string }>(
      "select extract(epoch from expires_at)::text as value from service_account_api_key where id=$1",
      [key.id],
    )
  ).rows[0];
  expect(
    samples(text, "metrics_book_credential_expiry_timestamp_seconds"),
  ).toEqual([
    `metrics_book_credential_expiry_timestamp_seconds{account="${account.name}"} ${String(expiry?.value)}`,
  ]);
  await migrator.query(
    "update service_account_api_key set revoked_at=now() where id=$1",
    [key.id],
  );
  const fresh = await from(target, PATH, { headers: { cookie: reader } });
  expect(
    samples(
      await fresh.text(),
      "metrics_book_credential_expiry_timestamp_seconds",
    ),
  ).toEqual([]);
  expect(
    (
      await from(target, PATH, {
        headers: { authorization: `Bearer ${key.key}` },
      })
    ).status,
  ).toBe(401);
});

it("audit failure refuses the scrape answer", async () => {
  const lock = await migrator.connect();
  try {
    await lock.query("begin");
    await lock.query("lock audit_event in access exclusive mode");
    const response = await scrape();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: "unavailable",
      field: "request",
      value: "unavailable",
      rule: "Required services and audit persistence must be available.",
      suggestion: "Retry in a few seconds.",
    });
  } finally {
    await lock.query("rollback");
    lock.release();
  }
});

it("key pair tokens require the API audience and expose only declared expiry labels", async () => {
  const account = await enrolled({ roles: ["ops_reader"] });
  const service = createOpsMetrics({
    eventLoop: idleEventLoop,
    pool,
    act,
    budgets,
    access: account.built.access,
  });
  const target = createApp({
    pool,
    auth: account.built.auth,
    logger,
    gitSha: SHA,
    opsMetrics: service,
  });
  const apiToken = await body(await account.token());
  const mcpToken = await body(
    await account.token(undefined, {
      resource: "http://localhost:3000/api/mcp",
    }),
  );
  const response = await from(target, PATH, {
    headers: { authorization: `Bearer ${String(apiToken.access_token)}` },
  });
  expect(response.status).toBe(200);
  const expiry = (
    await pool.query<{ value: string }>(
      "select extract(epoch from created_at+$2*interval '1 day')::text as value from service_account_key where client_id=$1 and revoked_at is null",
      [`sa:${account.name}`, account.declared.max_key_age_days],
    )
  ).rows[0];
  expect(
    samples(
      await response.text(),
      "metrics_book_credential_expiry_timestamp_seconds",
    ),
  ).toEqual([
    `metrics_book_credential_expiry_timestamp_seconds{account="${account.name}"} ${String(expiry?.value)}`,
  ]);
  expect(
    (
      await from(target, PATH, {
        headers: { authorization: `Bearer ${String(mcpToken.access_token)}` },
      })
    ).status,
  ).toBe(401);
  expect(
    (await from(target, PATH, { headers: { cookie: account.cookie } })).status,
  ).toBe(200);
});

it("metrics refuses unknown query parameters with the documented envelope", async () => {
  const response = await from(app, `${PATH}?unexpected=1`, {
    headers: { cookie: reader },
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "invalid_input",
    field: "unexpected",
    value: "1",
    rule: stringMatcher,
    suggestion: stringMatcher,
  });
});

it("security totals exclude scrape refusals, outages and admin reads", async () => {
  const baseline = samples(
    await (await scrape()).text(),
    "metrics_book_audit_events_total",
  );
  expect((await scrape(viewer)).status).toBe(403);
  const outage = createOpsAction({
    limiter: createRateLimiter(pool),
    authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
    audit: createAuditLog(auditPool, pool),
  });
  const target = metricsApp(
    built.access,
    createOpsMetrics({
      eventLoop: idleEventLoop,
      pool,
      act: outage,
      budgets,
      access: built.access,
    }),
  );
  expect(
    (await from(target, PATH, { headers: { cookie: reader } })).status,
  ).toBe(503);
  const admin = await signIn(built, ["admin"]);
  expect(
    (
      await from(built.app, "/api/v1/admin/audit", {
        headers: { cookie: admin },
      })
    ).status,
  ).toBe(200);
  await migrator.query(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
    values ('person','sample','api',$1,'query','dataset','sales','deny','unavailable')`,
    [randomUUID()],
  );
  expect(
    samples(await (await scrape()).text(), "metrics_book_audit_events_total"),
  ).toEqual(baseline);
  await migrator.query(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
    values ('person','sample','api',$1,'query','dataset','sales','deny','forbidden')`,
    [randomUUID()],
  );
  expect(
    samples(await (await scrape()).text(), "metrics_book_audit_events_total"),
  ).toEqual(
    baseline.map((line) =>
      line.includes('event="deny"')
        ? line.replace(/\d+$/, (count) => String(Number(count) + 1))
        : line,
    ),
  );
});

it("auth counters distinguish callback errors from pending device logins and unserved methods", async () => {
  const target = metricsApp(built.access, metrics, {
    google: { clientId: "google-test", clientSecret: "synthetic-test-only" },
  });
  const before = samples(
    await (await scrape()).text(),
    "metrics_book_auth_failures_total",
  );
  const callback = await from(
    target,
    "/api/auth/callback/google?state=forged&code=forged",
  );
  expect(callback.status).toBe(302);
  expect(callback.headers.get("location")).toContain(
    "/api/auth/error?error=state_mismatch",
  );
  expect((await from(target, "/api/auth/callback/nonexistent")).status).toBe(
    404,
  );
  for (const path of [
    "/api/auth/callback/nonexistent",
    "/api/auth/sign-in/social",
  ])
    expect(
      (
        await from(target, path, {
          method: "POST",
          headers: { origin: "https://attacker.invalid" },
        })
      ).status,
    ).toBe(403);
  for (const path of [
    "/api/auth/oauth2/token",
    "/api/auth/dev/sign-in",
    "/api/auth/callback/google",
    "/sign-in",
    "/device",
  ])
    for (const method of ["OPTIONS", "PURGE"]) {
      const response = await from(target, path, {
        method,
        headers: {
          origin: "https://attacker.invalid",
          "content-length": String(MAX_BODY_BYTES + 1),
        },
        body: "{}",
      });
      expect(response.status).toBe(method === "OPTIONS" ? 413 : 403);
    }
  const form = (path: string, fields: Record<string, string>) =>
    from(target, path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
  const started = await body(
    await form("/api/auth/device/code", {
      client_id: "mb-cli",
      resource: "http://localhost:3000/api/v1",
      scope: "metrics:read offline_access",
    }),
  );
  expect(typeof started.device_code).toBe("string");
  for (const expected of ["authorization_pending", "slow_down"]) {
    const polled = await body(
      await form("/api/auth/oauth2/token", {
        client_id: "mb-cli",
        resource: "http://localhost:3000/api/v1",
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: String(started.device_code),
      }),
    );
    expect(polled.error).toBe(expected);
  }
  expect(
    samples(await (await scrape()).text(), "metrics_book_auth_failures_total"),
  ).toEqual(
    before.map((line) =>
      line.includes('route="/api/auth/callback/*"')
        ? line.replace(/\d+$/, (count) => String(Number(count) + 1))
        : line,
    ),
  );
});

it("expiry follows tightened age limits, live successors and declared accounts", async () => {
  const account = await withApiKeys({ roles: ["ops_reader"] });
  const expired = await account.make();
  const live = await account.make();
  await migrator.query(
    "update service_account_api_key set created_at=now()-interval '30 days',expires_at=now()-interval '1 day' where id=$1",
    [expired.id],
  );
  const access = {
    ...account.built.access,
    serviceAccounts: new Map([
      [account.name, { ...account.declared, max_key_age_days: 14 }],
    ]),
  };
  const target = metricsApp(
    access,
    createOpsMetrics({ eventLoop: idleEventLoop, pool, act, budgets, access }),
  );
  const expiry = (
    await pool.query<{ value: string }>(
      "select extract(epoch from least(expires_at,created_at+interval '14 days'))::text as value from service_account_api_key where id=$1",
      [live.id],
    )
  ).rows[0];
  const response = await from(target, PATH, {
    headers: { authorization: `Bearer ${live.key}` },
  });
  expect(response.status).toBe(200);
  expect(
    samples(
      await response.text(),
      "metrics_book_credential_expiry_timestamp_seconds",
    ),
  ).toEqual([
    `metrics_book_credential_expiry_timestamp_seconds{account="${account.name}"} ${String(expiry?.value)}`,
  ]);
  const undeclared = await scrape();
  expect(undeclared.status).toBe(200);
  expect(
    samples(
      await undeclared.text(),
      "metrics_book_credential_expiry_timestamp_seconds",
    ),
  ).toEqual([]);
  await migrator.query(
    "update service_account_api_key set created_at=created_at-interval '15 days',expires_at=expires_at-interval '15 days' where id=$1",
    [live.id],
  );
  expect(
    (
      await from(target, PATH, {
        headers: { authorization: `Bearer ${live.key}` },
      })
    ).status,
  ).toBe(401);
  const fallback = await from(target, PATH, { headers: { cookie: reader } });
  const latest = (
    await pool.query<{ value: string }>(
      "select extract(epoch from max(least(expires_at,created_at+interval '14 days')))::text as value from service_account_api_key where account=$1 and revoked_at is null",
      [account.name],
    )
  ).rows[0];
  expect(
    samples(
      await fallback.text(),
      "metrics_book_credential_expiry_timestamp_seconds",
    ),
  ).toEqual([
    `metrics_book_credential_expiry_timestamp_seconds{account="${account.name}"} ${String(latest?.value)}`,
  ]);
});

it("metric labels escape newlines, quotes and backslashes without injecting samples", async () => {
  const label = 'sales"\\\ninjected_metric 1';
  await migrator.query(
    "insert into catalog_node (id,kind,layer,name,dataset,datasets) values ($1,'dataset','semantic',$2,$2,array[$2])",
    [`dataset:${randomUUID()}`, label],
  );
  await migrator.query(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,dataset,duration_ms)
    values ('person','sample','api',$1,'query','dataset',$2,'allow','ok',$2,1)`,
    [randomUUID(), label],
  );
  const text = await (await scrape()).text();
  expect(text).toContain(String.raw`dataset="sales\"\\\ninjected_metric 1"`);
  expect(
    text.split("\n").filter((line) => line.startsWith("injected_metric")),
  ).toEqual([]);
});

it("audit totals use a partial index that excludes routine scrapes", async () => {
  expect(
    (
      await pool.query(
        "select indexname from pg_indexes where tablename='audit_event' and indexname='audit_event_security_totals_idx'",
      )
    ).rows,
  ).toEqual([{ indexname: "audit_event_security_totals_idx" }]);
  const before = samples(
    await (await scrape()).text(),
    "metrics_book_audit_events_total",
  );
  await migrator.query(`insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
    select 'person','sample','api',gen_random_uuid(),'read','ops','metrics','allow','ok' from generate_series(1,200000)`);
  await migrator.query("analyze audit_event");
  expect(
    samples(await (await scrape()).text(), "metrics_book_audit_events_total"),
  ).toEqual(before);
  const indexed = await pool.query<{ rows: number }>(
    "select reltuples::integer as rows from pg_class where relname='audit_event_security_totals_idx'",
  );
  expect(indexed.rows[0]?.rows).toBeLessThan(100);
  const telemetry = createOpsMetricsPool(roleUrl("api_rw"));
  const held = await telemetry.connect();
  try {
    const target = metricsApp(
      built.access,
      createOpsMetrics({
        eventLoop: idleEventLoop,
        pool: telemetry,
        act,
        budgets,
        access: built.access,
      }),
    );
    expect(
      (await from(target, PATH, { headers: { cookie: reader } })).status,
    ).toBe(200);
    const connection = await telemetry.connect();
    try {
      expect(
        (
          await connection.query(
            "select name from pg_prepared_statements where name='ops_audit_totals'",
          )
        ).rows,
      ).toEqual([{ name: "ops_audit_totals" }]);
      const plan = await connection.query<{ "QUERY PLAN": unknown }>(
        "explain (format json) execute ops_audit_totals",
      );
      const planText = JSON.stringify(plan.rows);
      expect(planText).toContain(
        '"Index Name":"audit_event_security_totals_idx"',
      );
      expect(
        planText
          .match(/"Index Name":"[^"]+"/g)
          ?.every(
            (name) => name === '"Index Name":"audit_event_security_totals_idx"',
          ),
      ).toBe(true);
      expect(planText).not.toContain('"Node Type":"Seq Scan"');
    } finally {
      connection.release();
    }
  } finally {
    held.release();
    await telemetry.end();
  }
});

it("the metrics pool bounds twelve queued scrapes", async () => {
  const telemetry = createOpsMetricsPool(roleUrl("api_rw"));
  expect(telemetry.options.max).toBe(2);
  expect(telemetry.options.statement_timeout).toBe(5000);
  const access = built.access;
  const service = createOpsMetrics({
    eventLoop: idleEventLoop,
    pool: telemetry,
    act,
    access,
    budgets: createOpsBudgets({
      pool: telemetry,
      act,
      gitSha: SHA,
      budgets: { entries: [] },
    }),
  });
  const target = metricsApp(access, service);
  const held = await Promise.all([telemetry.connect(), telemetry.connect()]);
  const pending = Array.from({ length: 12 }, () =>
    from(target, PATH, { headers: { cookie: reader } }),
  );
  try {
    try {
      await expect
        .poll(() => telemetry.waitingCount, { timeout: 5000 })
        .toBe(12);
    } finally {
      for (const connection of held) connection.release();
    }
    for (const response of await Promise.all(pending))
      expect(response.status).toBe(200);
  } finally {
    await telemetry.end();
  }
});

it("queued observations exclude completed legacy requests", async () => {
  const run = randomUUID();
  const request = randomUUID();
  const oldest = async () =>
    Number(
      samples(
        await (await scrape()).text(),
        "metrics_book_queue_oldest_seconds",
      )[0]
        ?.split(" ")
        .at(-1),
    );
  const before = await oldest();
  try {
    await migrator.query(
      "insert into run(id,job,trigger,git_sha,status,finished_at) values($1,'ops_disk','manual',$2,'passed',now())",
      [run, SHA],
    );
    await migrator.query(
      "insert into job_request(id,job,requested_by,run_id,requested_at) values($1,'ops_disk','legacy',$2,now()-interval '1 day')",
      [request, run],
    );
    expect(await oldest()).toBeLessThan(before + 60);
  } finally {
    await migrator.query("delete from job_request where id=$1", [request]);
    await migrator.query("delete from run where id=$1", [run]);
  }
});

it("exports the last whole minute of event-loop delay and nothing before it", async () => {
  let minute: { p99Ms: number; maxMs: number; endSeconds: number } | undefined =
    undefined;
  const service = createOpsMetrics({
    pool,
    act,
    budgets,
    access: built.access,
    eventLoop: { last: () => minute, close: () => {} },
  });
  const target = metricsApp(built.access, service);
  const before = await (
    await from(target, PATH, { headers: { cookie: reader } })
  ).text();
  expect(samples(before, "metrics_book_event_loop_delay_ms")).toEqual([]);
  expect(
    samples(
      before,
      "metrics_book_event_loop_delay_window_end_timestamp_seconds",
    ),
  ).toEqual([]);
  minute = { p99Ms: 12.5, maxMs: 340, endSeconds: 1_795_520_000 };
  const after = await (
    await from(target, PATH, { headers: { cookie: reader } })
  ).text();
  expect(samples(after, "metrics_book_event_loop_delay_ms")).toEqual([
    'metrics_book_event_loop_delay_ms{quantile="0.99"} 12.5',
    'metrics_book_event_loop_delay_ms{quantile="1"} 340',
  ]);
  expect(
    samples(
      after,
      "metrics_book_event_loop_delay_window_end_timestamp_seconds",
    ),
  ).toEqual([
    "metrics_book_event_loop_delay_window_end_timestamp_seconds 1795520000",
  ]);
});

it("exports how many anfra processes are down, and nothing while unknown", async () => {
  let down: number | undefined = undefined;
  const service = createOpsMetrics({
    pool,
    act,
    budgets,
    access: built.access,
    eventLoop: idleEventLoop,
    anfraDown: () => down,
  });
  const target = metricsApp(built.access, service);
  const read = async () =>
    samples(
      await (await from(target, PATH, { headers: { cookie: reader } })).text(),
      "metrics_book_anfra_processes_down",
    );
  expect(await read()).toEqual([]);
  down = 0;
  expect(await read()).toEqual(["metrics_book_anfra_processes_down 0"]);
  down = 2;
  expect(await read()).toEqual(["metrics_book_anfra_processes_down 2"]);
});

it("counts the queries anfra had no memory for, retried and refused", async () => {
  const service = createOpsMetrics({
    pool,
    act,
    budgets,
    access: built.access,
    eventLoop: idleEventLoop,
    anfraOutOfMemory: () => ({ retried: 3, refused: 1 }),
  });
  const text = await (
    await from(metricsApp(built.access, service), PATH, {
      headers: { cookie: reader },
    })
  ).text();
  expect(samples(text, "metrics_book_anfra_out_of_memory_total")).toEqual([
    'metrics_book_anfra_out_of_memory_total{outcome="retried"} 3',
    'metrics_book_anfra_out_of_memory_total{outcome="refused"} 1',
  ]);
});
