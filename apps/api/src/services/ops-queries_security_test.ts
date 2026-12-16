import { DEFAULT_UI } from "./ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { grantAccess } from "../../test/database-grants.js";
import { cerbosUrl } from "../../test/database.js";
import { createServer, type Socket } from "node:net";
import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { roleUrl, withLockWait } from "../../test/database.js";
import {
  authorizer,
  build,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import {
  QUERY_REST_MAX_BYTES,
  type SemanticEngine,
} from "../semantic/engine.js";
import { createLogger } from "../log.js";
import { createAuditLog } from "../audit/audit-log.js";
import { warmPrincipal } from "./answer-warm-up.js";
import { createOpsAction } from "./ops-action.js";
import type { OpsContext, OpsReport } from "./ops-contracts.js";
import { createOpsQueries } from "./ops-queries.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createQueryEvidence } from "./query-evidence.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";

await vi.hoisted(async () => {
  await (await import("../../test/database.js")).isolateDatabase("ops_work");
});
const stringValue: unknown = expect.any(String);
const SHA = "a".repeat(40);
const DATASET = "ecommerce_profit";
const auditPool = deadlinedPool(withLockWait(roleUrl("audit_writer"), 250));
const evidencePool = new pg.Pool({
  connectionString: roleUrl("api_rw"),
  application_name: "ops_queries_fixture",
  max: 1,
  statement_timeout: 30_000,
  query_timeout: 35_000,
  connectionTimeoutMillis: 2000,
});
const audit = createAuditLog(auditPool, pool);
const act = createOpsAction({
  limiter: createRateLimiter(pool),
  authorizer,
  audit,
});
let vanished = false;
const datasets = new Map([[DATASET, datasetAttributes(["domain:finance"])]]);
const fixtureCatalog = {
  names: () => [...datasets.keys()],
  attributes: (name: string) =>
    Promise.resolve(vanished ? null : (datasets.get(name) ?? null)),
};
const dependencies = {
  pool: evidencePool,
  act,
  audit,
  authorizer,
  catalog: fixtureCatalog,
  gitSha: SHA,
};
const service = createOpsQueries(dependencies);
const limiter = createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 });
let anfra: AnfraFixture | undefined;
let reader: OpsContext;
let permitted: OpsContext;
let admin: OpsContext;
let queryId: string;
let queries: ReturnType<typeof createQueryService>;
const requests: string[] = [];

function metricQueryService(show: SemanticEngine["show"], logs: string[] = []) {
  if (!anfra) throw new Error("Missing real anfra fixture");
  return createQueryService({
    ui: DEFAULT_UI,
    pool,
    authorizer,
    audit,
    catalog: fixtureCatalog,
    limiter,
    engine: { ...anfra.engine, show },
    results: createQueryResultStore(pool),
    publicBaseUrl: new URL("http://localhost:3000"),
    logger: createLogger("warn", (line) => logs.push(line)),
  });
}

async function recordedMetrics() {
  const recorded = await migrator.query<{
    request_id: string;
    metrics: string[];
  }>(
    "select request_id,metrics from audit_event where action='query' and status='ok' and principal_id=$1 order by id desc limit 1",
    [admin.principal.id],
  );
  const row = recorded.rows[0];
  if (!row) throw new Error("Missing completed query audit");
  requests.push(row.request_id);
  return row.metrics;
}

async function identity(roles: string[]) {
  const built = build([]);
  const cookie = await signIn(built, roles);
  const assignment = built.access.assignments.at(-1);
  if (!assignment) throw new Error("Missing issued identity assignment");
  const authenticate = createAuthenticate(built.auth, null);
  const context = async () => {
    await grantAccess(built.access.assignments);
    let result: OpsContext | undefined;
    const route = new Hono();
    route.get("/", async (c) => {
      const requestId = randomUUID();
      requests.push(requestId);
      result = {
        principal: await authenticate(
          c,
          resourcesFor(new URL("http://localhost:3000")).api,
        ),
        requestId,
      };
      return c.text("ok");
    });
    expect(
      (await route.request("http://localhost:3000/", { headers: { cookie } }))
        .status,
    ).toBe(200);
    if (!result) throw new Error("Missing authenticated principal");
    return result;
  };
  return { context, assignment };
}
const sqlRows = (report: OpsReport) =>
  report.items.filter((item) => item.kind === "sql");
const datasetRow = (report: OpsReport, name = DATASET) =>
  report.items.find((item) => item.kind === "dataset" && item.name === name);
async function trace() {
  const result = await migrator.query<{ request_id: string; sql: string }>(
    "select request_id,sql from query_execution where request_id=$1",
    [queryId],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Real query produced no SQL evidence");
  return row;
}
beforeAll(async () => {
  reader = await (await identity(["ops_reader"])).context();
  permitted = await (
    await identity(["ops_reader", "finance_viewer"])
  ).context();
  admin = await (await identity(["admin"])).context();
  anfra = await warmAnfraFixture();
  queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    authorizer,
    audit,
    catalog: fixtureCatalog,
    limiter,
    engine: anfra.engine,
    evidence: createQueryEvidence(evidencePool, SHA),
    results: createQueryResultStore(pool),
    publicBaseUrl: new URL("http://localhost:3000"),
  });
  await queries.queryDataset(admin.principal, {
    dataset: DATASET,
    aql: "explore { measures { total_gross_profit_excl_vat } }",
  });
  const result = await migrator.query<{ request_id: string }>(
    "select request_id from audit_event where action='query' and status='ok' and principal_id=$1",
    [admin.principal.id],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Real anfra query did not finish");
  queryId = row.request_id;
  requests.push(queryId);
}, 180_000);
beforeEach(async () => {
  await migrator.query("delete from query_execution where request_id != $1", [
    queryId,
  ]);
  await migrator.query(
    "delete from audit_event where action='query' and request_id != $1",
    [queryId],
  );
  await migrator.query(
    // Ranking fixtures need a known baseline independent of host load.
    "update audit_event set at=clock_timestamp(), duration_ms=1 where request_id=$1",
    [queryId],
  );
});
afterAll(async () => {
  anfra?.close();
  await migrator.query("delete from query_execution");
  await migrator.query("delete from query_result");
  await migrator.query("delete from query_rate");
  await migrator.query(
    "delete from audit_event where request_id=any($1::uuid[])",
    [requests],
  );
  await Promise.all([auditPool.end(), evidencePool.end()]);
});

it("ops permission alone does not reveal compiled SQL", async () => {
  const stored = await trace();
  const hidden = await service.queries(reader, new Map());
  const visible = await service.queries(permitted, new Map());
  expect(datasetRow(hidden)).toEqual(datasetRow(visible));
  expect(datasetRow(hidden)?.values.count).toBe(1);
  expect(sqlRows(hidden)).toHaveLength(1);
  expect(sqlRows(hidden)[0]?.values).toMatchObject({
    query_request_id: queryId,
    compiled_sql: null,
    sql_redacted: true,
  });
  expect(sqlRows(visible)[0]?.values).toMatchObject({
    query_request_id: queryId,
    compiled_sql: stored.sql,
    sql_redacted: false,
    git_sha: SHA,
  });
  expect(sqlRows(hidden)[0]?.values.sql_hash).toBeNull();
  expect(sqlRows(hidden)[0]?.name).toBe(queryId);
  expect(JSON.stringify(hidden)).not.toContain(
    createHash("sha256").update(stored.sql).digest("hex"),
  );
  expect(JSON.stringify(hidden)).not.toContain(stored.sql);
  expect(JSON.stringify(hidden)).not.toContain(admin.principal.id);
  expect(JSON.stringify(visible)).not.toContain("explore {");
  expect(visible.items.find((item) => item.kind === "caller")?.name).toBe(
    "person:browser",
  );
});

it("redacts historical compiled SQL and its hash as soon as its source becomes row protected", async () => {
  const protectedService = createOpsQueries({
    ...dependencies,
    catalog: {
      ...fixtureCatalog,
      rowRules: () => [{ field: "order.country", attribute: "markets" }],
    },
  });
  const visible = sqlRows(await service.queries(permitted, new Map()))[0];
  expect(visible?.values.sql_redacted).toBe(false);
  const hidden = sqlRows(
    await protectedService.queries(permitted, new Map()),
  )[0];
  expect(hidden?.values).toMatchObject({
    compiled_sql: null,
    sql_hash: null,
    sql_redacted: true,
  });
  expect(hidden?.name).toBe(queryId);
});
it("redacts SQL whose caller saw a tag in the clear that this reader sees masked", async () => {
  // The SQL of a table's Total of its shown rows holds every shown key.
  const tagged = (after: object | null) =>
    migrator.query("update audit_event set after=$2 where request_id=$1", [
      queryId,
      after === null ? null : JSON.stringify(after),
    ]);
  const seen = async (context: OpsContext) =>
    sqlRows(await service.queries(context, new Map()))[0];
  const piiReader = await (
    await identity(["ops_reader", "finance_viewer", "pii_reader"])
  ).context();
  try {
    await tagged({ unmasked: ["pii"], masked: [] });
    const hidden = await seen(permitted);
    expect(hidden?.values).toMatchObject({
      compiled_sql: null,
      sql_hash: null,
      sql_redacted: true,
    });
    expect(hidden?.name).toBe(queryId);
    expect((await seen(piiReader))?.values.sql_redacted).toBe(false);
    // A caller who saw the tag masked could filter on no value of it.
    await tagged({ unmasked: [], masked: ["pii"] });
    expect((await seen(permitted))?.values.sql_redacted).toBe(false);
  } finally {
    await tagged(null);
  }
});
it("revoked dataset access or thirty-day expiry hides SQL immediately", async () => {
  const account = await identity(["ops_reader", "finance_viewer"]);
  expect(
    sqlRows(await service.queries(await account.context(), new Map()))[0]
      ?.values.sql_redacted,
  ).toBe(false);
  account.assignment.roles = ["ops_reader"];
  const revoked = await service.queries(await account.context(), new Map());
  expect(sqlRows(revoked)[0]?.values.compiled_sql).toBeNull();
  expect(datasetRow(revoked)?.values.count).toBe(1);
  await migrator.query(
    "update query_execution set at=clock_timestamp()-interval '30 days' where request_id=$1",
    [queryId],
  );
  const expired = await service.queries(permitted, new Map());
  expect(sqlRows(expired)[0]?.values).toMatchObject({
    compiled_sql: null,
    sql_redacted: true,
  });
  expect(datasetRow(expired)?.values.count).toBe(1);
  await migrator.query(
    "update query_execution set at=clock_timestamp() where request_id=$1",
    [queryId],
  );
  vanished = true;
  try {
    expect(sqlRows(await service.queries(admin, new Map()))).toEqual(
      sqlRows(revoked),
    );
  } finally {
    vanished = false;
  }
  const stored = await trace();
  await migrator.query("delete from query_execution where request_id=$1", [
    queryId,
  ]);
  expect(sqlRows(await service.queries(permitted, new Map()))).toEqual(
    sqlRows(revoked),
  );
  await createQueryEvidence(evidencePool, SHA).record({
    request_id: queryId,
    sql: stored.sql,
  });
});

async function seed(
  duration: number | null,
  options: {
    dataset?: string | null;
    status?: string;
    decision?: string;
    metrics?: string[];
    request?: string;
    age?: string;
    hash?: string;
    principal?: [kind: "person" | "service_account", id: string];
  } = {},
) {
  const id = options.request ?? randomUUID();
  requests.push(id);
  await migrator.query(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,dataset,decision,status,duration_ms,metrics,at,sql_hash)
     values ($9,$10,'api',$1,'query','dataset',coalesce($2,'(unknown)'),$2,$3,$4,$5,$6,clock_timestamp()-$7::interval,$8)`,
    [
      id,
      options.dataset === undefined ? "timings" : options.dataset,
      options.decision ?? "allow",
      options.status ?? "ok",
      duration,
      options.metrics ?? ["metric_one", "metric_two", "metric_one"],
      options.age ?? "0 hours",
      options.hash ?? null,
      ...(options.principal ?? ["person", "private-caller"]),
    ],
  );
  return id;
}
it("percentiles ignore decisions and failed queries", async () => {
  for (const duration of [100, 200, 300, 400]) {
    const request = await seed(duration);
    await seed(duration, { request });
    await seed(9000, { request, status: "decided" });
  }
  await seed(9000, { status: "unavailable" });
  await seed(9000, { decision: "deny", status: "forbidden" });
  await seed(9000, { status: "decided" });
  await seed(9000, { age: "25 hours" });
  const report = await service.queries(reader, new Map());
  expect(datasetRow(report, "timings")?.values).toMatchObject({
    p50_ms: 250,
    p95_ms: 385,
    count: 4,
    failed_count: 1,
    wall_ms: 1000,
  });
  for (const name of ["timings.metric_one", "timings.metric_two"])
    expect(
      report.items.find((item) => item.kind === "metric" && item.name === name)
        ?.values,
    ).toMatchObject({ p50_ms: 250, p95_ms: 385, count: 4, failed_count: 1 });
  expect(
    report.items.find(
      (item) => item.kind === "caller" && item.name === "person:api",
    )?.values.count,
  ).toBe(4);
  expect(report.checks[0]?.value).toBe(5);
  await seed(null, { dataset: "unmeasured" });
  await seed(9000, { dataset: "failed_only", status: "unavailable" });
  const unknown = await service.queries(reader, new Map());
  expect(datasetRow(unknown, "unmeasured")?.values).toMatchObject({
    count: 1,
    wall_ms: null,
    p50_ms: null,
    p95_ms: null,
  });
  expect(datasetRow(unknown, "failed_only")?.values).toMatchObject({
    count: 0,
    failed_count: 1,
    wall_ms: null,
    p50_ms: null,
    p95_ms: null,
  });
});

it("requires ops permission and both audit writes", async () => {
  const read = await (await identity(["ops_reader"])).context();
  await service.queries(read, new Map());
  expect(
    (
      await pool.query<{ status: string }>(
        "select status from audit_event where request_id=$1 and action='read' and resource_kind='ops' order by id",
        [read.requestId],
      )
    ).rows.map((row) => row.status),
  ).toEqual(["decided", "ok"]);
  const denied = await (await identity(["finance_viewer"])).context();
  await expect(service.queries(denied, new Map())).rejects.toMatchObject({
    code: "forbidden",
    field: "permission",
    value: "read",
    rule: "ops/read",
    suggestion: stringValue,
  });
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query("lock query_execution in access exclusive mode");
  try {
    await expect(service.queries(denied, new Map())).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(service.queries(permitted, new Map())).rejects.toMatchObject({
      code: "unavailable",
    });
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  await lockAudit(async () => {
    await expect(service.queries(reader, new Map())).rejects.toMatchObject({
      code: "unavailable",
    });
  });
  const postAudit = createOpsQueries({
    ...dependencies,
    act: createOpsAction({
      limiter: createRateLimiter(pool),
      authorizer,
      audit: {
        record: (event) =>
          event.status === "ok"
            ? lockAudit(() => audit.record(event))
            : audit.record(event),
      },
    }),
  });
  await expect(postAudit.queries(reader, new Map())).rejects.toMatchObject({
    code: "unavailable",
  });
  const broken = createOpsQueries({
    ...dependencies,
    authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
  });
  await expect(broken.queries(permitted, new Map())).rejects.toMatchObject({
    code: "unavailable",
  });
});
async function lockAudit(work: () => Promise<void>) {
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query("lock audit_event in access exclusive mode");
  try {
    await work();
  } finally {
    await lock.query("rollback");
    lock.release();
  }
}

it("bounds inputs and distinguishes quiet windows from the slow filter", async () => {
  for (const duration of [100, 200, 300, 400]) await seed(duration);
  const invalidInputs: [string, string[]][] = [
    ["since", ["0h"]],
    ["since", ["721h"]],
    ["since", ["1h", "2h"]],
    ["slow", ["yes"]],
    ["sql", ["select secret"]],
  ];
  for (const [field, values] of invalidInputs) {
    await expect(
      service.queries(reader, new Map([[field, values]])),
    ).rejects.toMatchObject({
      code: "ops_invalid_input",
      field,
      value: stringValue,
      rule: stringValue,
      suggestion: stringValue,
    });
  }
  await seed(800, { dataset: "boundary" });
  await seed(801, { dataset: "slow" });
  const slow = await service.queries(reader, new Map([["slow", ["true"]]]));
  expect(datasetRow(slow, "boundary")).toBeUndefined();
  expect(datasetRow(slow, "slow")?.values.p95_ms).toBe(801);
  expect(datasetRow(slow, "timings")).toBeUndefined();
  const quiet = await service.queries(
    reader,
    new Map([
      ["since", ["1h"]],
      ["slow", ["false"]],
    ]),
  );
  expect(datasetRow(quiet, "timings")?.values.count).toBe(4);
  await migrator.query(
    "update audit_event set at=clock_timestamp()-interval '2 hours' where action='query'",
  );
  const empty = await service.queries(reader, new Map([["since", ["1h"]]]));
  expect(empty.items).toEqual([]);
  expect(empty.checks).toContainEqual(
    expect.objectContaining({
      evidence: "no_evidence",
      value: null,
      passed: true,
    }),
  );
});

it("caps distinct SQL hashes and reports deterministically with scalar values", async () => {
  for (let number = 0; number < 12; number++) {
    const request = await seed(1000 + number, {
      dataset: DATASET,
      hash: String(number).padStart(64, "0"),
    });
    await seed(500, {
      dataset: DATASET,
      hash: String(number).padStart(64, "0"),
    });
    await evidencePool.query(
      "insert into query_execution (request_id,sql,git_sha) values ($1,$2,$3)",
      [request, `fixture SQL ${String(number)}`, SHA],
    );
  }
  const first = await service.queries(permitted, new Map([["slow", ["true"]]]));
  expect(sqlRows(first)).toHaveLength(10);
  expect(sqlRows(first).map((item) => item.values.sql_hash)).toEqual(
    Array.from({ length: 10 }, (_, index) =>
      String(11 - index).padStart(64, "0"),
    ),
  );
  for (let number = 0; number < 105; number++)
    await seed(2000, { dataset: `cap_${String(number).padStart(3, "0")}` });
  const report = await service.queries(permitted, new Map());
  expect(report.items).toHaveLength(100);
  expect(sqlRows(report)).toHaveLength(10);
  expect(report.items).toEqual(
    (await service.queries(permitted, new Map())).items,
  );
  for (const item of report.items)
    for (const value of Object.values(item.values))
      expect(
        value === null ||
          ["string", "boolean", "number"].includes(typeof value),
      ).toBe(true);
});

it("lists a reader's SQL before the warm-up's, however much slower the warm-up ran", async () => {
  const warm = warmPrincipal({ roles: ["finance_viewer"], attributes: {} });
  const stored = await trace();
  const ranked = async (
    duration: number,
    hash: string,
    principal: ["person" | "service_account", string],
  ) => {
    const request = await seed(duration, { dataset: DATASET, hash, principal });
    await createQueryEvidence(evidencePool, SHA).record({
      request_id: request,
      sql: `fixture SQL ${hash}`,
    });
    return request;
  };
  const warmed: string[] = [];
  for (let number = 0; number < 12; number++)
    warmed.unshift(
      await ranked(2000 + number, String(number).padStart(64, "0"), [
        "service_account",
        warm.id,
      ]),
    );
  // The warm-up ran the reader's own statement too, and waited longer.
  await ranked(9000, createHash("sha256").update(stored.sql).digest("hex"), [
    "service_account",
    warm.id,
  ]);
  const listed = (report: OpsReport) =>
    sqlRows(report).map((item) => item.values.query_request_id);
  const report = await service.queries(permitted, new Map());
  expect(listed(report)).toEqual([queryId, ...warmed.slice(0, 9)]);
  expect(sqlRows(report)[0]?.values).toMatchObject({
    compiled_sql: stored.sql,
    duration_ms: 1,
    warm_up_ms: 9000,
    warm_up_only: false,
  });
  expect(sqlRows(report)[1]?.values).toMatchObject({
    duration_ms: 2011,
    warm_up_ms: 2011,
    warm_up_only: true,
  });
  // Only a service account is the warm-up; a person under its name reads.
  const person = await ranked(5, "e".repeat(64), ["person", warm.id]);
  // The reader's 1 ms was a kept answer: its SQL takes 9 s, so it ranks first.
  expect(listed(await service.queries(permitted, new Map()))).toEqual([
    queryId,
    person,
    ...warmed.slice(0, 8),
  ]);
  // SQL is slow when either ran it slowly, and the reader's run still stands
  // for it.
  const slow = await service.queries(permitted, new Map([["slow", ["true"]]]));
  expect(listed(slow)).toEqual([queryId, ...warmed.slice(0, 9)]);
  expect(sqlRows(slow)[0]?.values).toMatchObject({
    duration_ms: 1,
    warm_up_ms: 9000,
    warm_up_only: false,
  });
});

it("audits every SQL disclosure by dataset and query request and refuses failed writes", async () => {
  const context = await (
    await identity(["ops_reader", "finance_viewer"])
  ).context();
  await service.queries(context, new Map());
  expect(
    (
      await pool.query(
        "select dataset,resource_kind,resource_id,decision,status,principal_id from audit_event where request_id=$1 and action='read_query_sql'",
        [context.requestId],
      )
    ).rows,
  ).toEqual([
    {
      dataset: DATASET,
      resource_kind: "query_execution",
      resource_id: queryId,
      decision: "allow",
      status: "ok",
      principal_id: context.principal.id,
    },
  ]);
  const blocked = createOpsQueries({
    ...dependencies,
    audit: { record: (event) => lockAudit(() => audit.record(event)) },
  });
  let answer: OpsReport | undefined;
  const pending = blocked.queries(context, new Map()).then((result) => {
    answer = result;
    return result;
  });
  await expect(pending).rejects.toMatchObject({
    status: 503,
    code: "unavailable",
  });
  expect(answer).toBeUndefined();
});

it("batches distinct datasets after releasing the evidence transaction and connection", async () => {
  for (let index = 0; index < 10; index++) {
    const dataset = `batch_${String(index % 3)}`;
    datasets.set(dataset, datasetAttributes(["domain:finance"]));
    const request = await seed(2000 + index, {
      dataset,
      hash: String(index).padStart(64, "0"),
    });
    await evidencePool.query(
      "insert into query_execution (request_id,sql,git_sha) values ($1,$2,$3)",
      [request, "fixture SQL", SHA],
    );
  }
  const decisions: string[][] = [];
  const transactions: number[] = [];
  const connections: number[] = [];
  const monitored = createOpsQueries({
    ...dependencies,
    authorizer: {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      async authorize(principal, action, resources) {
        decisions.push(resources.map((resource) => resource.id));
        connections.push(evidencePool.totalCount - evidencePool.idleCount);
        const state = await migrator.query<{ count: number }>(
          "select count(*)::int as count from pg_stat_activity where application_name=$1 and xact_start is not null",
          ["ops_queries_fixture"],
        );
        transactions.push(state.rows[0]?.count ?? -1);
        return authorizer.authorize(principal, action, resources);
      },
    },
  });
  expect(sqlRows(await monitored.queries(permitted, new Map()))).toHaveLength(
    10,
  );
  expect(decisions).toHaveLength(1);
  expect(decisions[0]?.slice().sort()).toEqual([
    "batch_0",
    "batch_1",
    "batch_2",
  ]);
  expect(transactions).toEqual([0]);
  expect(connections).toEqual([0]);
});

it("a stalled Cerbos refuses the whole report without SQL or an open transaction", async () => {
  const sockets = new Set<Socket>();
  const stalled = createServer((socket) => sockets.add(socket));
  await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
  const address = stalled.address();
  if (address === null || typeof address === "string")
    throw new Error("Missing stall listener");
  const blackhole = createAuthorizer(
    new URL(`http://127.0.0.1:${String(address.port)}`),
  );
  const broken = createOpsQueries({ ...dependencies, authorizer: blackhole });
  let answer: OpsReport | undefined;
  try {
    await expect(
      broken.queries(permitted, new Map()).then((result) => {
        answer = result;
        return result;
      }),
    ).rejects.toMatchObject({ status: 503, code: "unavailable" });
    expect(answer).toBeUndefined();
    expect(
      (
        await migrator.query<{ count: number }>(
          "select count(*)::int as count from pg_stat_activity where application_name=$1 and xact_start is not null",
          ["ops_queries_fixture"],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      stalled.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});

it("null dataset query evidence does not prevent an ops report", async () => {
  const request = await seed(1000, { dataset: null, hash: "f".repeat(64) });
  const report = await service.queries(permitted, new Map());
  expect(sqlRows(report)).toHaveLength(1);
  expect(
    sqlRows(report).some((item) => item.values.query_request_id === request),
  ).toBe(false);
});

it("governed metric names are read once per dataset", async () => {
  if (!anfra) throw new Error("Missing real anfra fixture");
  const real = anfra.engine;
  const show = vi.fn<SemanticEngine["show"]>((target) => real.show(target));
  const cached = metricQueryService(show);
  for (let query = 0; query < 2; query += 1) {
    await cached.queryDataset(admin.principal, {
      dataset: DATASET,
      aql: "explore { measures { total_gross_profit_excl_vat } }",
    });
    expect(await recordedMetrics()).toEqual(["total_gross_profit_excl_vat"]);
  }
  const signal = show.mock.calls[0]?.[0].signal;
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(show).toHaveBeenCalledExactlyOnceWith({ dataset: DATASET, signal });
});

it.each(["failed", "unexpected kind"])(
  "%s metric definitions preserve query answers and retry on the next query",
  async (failure) => {
    if (!anfra) throw new Error("Missing real anfra fixture");
    const real = anfra.engine;
    const logs: string[] = [];
    let calls = 0;
    const show: SemanticEngine["show"] = async (target) => {
      calls += 1;
      if (calls > 1) return real.show(target);
      if (failure === "failed") throw new Error("private SQL transport detail");
      return { object: { kind: "repo", datasets: [] }, diagnostics: [] };
    };
    const resilient = metricQueryService(show, logs);
    const input = {
      dataset: DATASET,
      aql: "explore { measures { total_gross_profit_excl_vat } }",
    };
    const original = await real.query(admin.principal, {
      ...input,
      answerMaxBytes: QUERY_REST_MAX_BYTES,
    });
    const answer = await resilient.queryDataset(admin.principal, input);
    expect(answer.result).toEqual(original.result);
    expect(answer.columns).toEqual(original.columns);
    const page = await resilient.readQueryPage(
      admin.principal,
      answer.result_id,
      {},
    );
    expect(page.result).toEqual(original.result);
    expect(await recordedMetrics()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0] ?? "null")).toEqual({
      time: stringValue,
      level: "warn",
      msg: "Could not read governed metric names for query statistics",
      dataset: DATASET,
    });
    expect(logs.join("\n")).not.toContain(original.sql);
    expect(logs.join("\n")).not.toContain("private SQL transport detail");

    const recovered = await resilient.queryDataset(admin.principal, input);
    expect(recovered.result).toEqual(original.result);
    expect(recovered.columns).toEqual(original.columns);
    expect(await recordedMetrics()).toEqual(["total_gross_profit_excl_vat"]);
    expect(calls).toBe(2);
    expect(logs).toHaveLength(1);
  },
);

it("ad hoc AQL aliases are excluded from metric evidence", async () => {
  const input = {
    dataset: DATASET,
    aql: "explore { measures { total_gross_profit_excl_vat, m1: total_gross_profit_excl_vat * 2, total_shipping_revenue_excl_vat: total_gross_profit_excl_vat * 3 } }",
  };
  if (!anfra) throw new Error("Missing real anfra fixture");
  const original = await anfra.engine.query(admin.principal, {
    ...input,
    answerMaxBytes: QUERY_REST_MAX_BYTES,
  });
  const shown = await anfra.engine.show({ dataset: DATASET });
  const result = await queries.queryDataset(admin.principal, input);
  if (shown.object.kind !== "dataset")
    throw new Error("Missing dataset definitions");
  expect(shown.object.metrics?.map((metric) => metric.name)).toContain(
    "total_shipping_revenue_excl_vat",
  );
  expect(result.result).toEqual(original.result);
  expect(result.columns).toEqual(original.columns);
  expect(
    result.columns.some((column) => column.fieldName === "m1" && column.adhoc),
  ).toBe(true);
  const recorded = await migrator.query<{
    request_id: string;
    metrics: string[];
  }>(
    "select request_id,metrics from audit_event where action='query' and status='ok' and principal_id=$1 order by id desc limit 1",
    [admin.principal.id],
  );
  expect(recorded.rows[0]?.metrics).toEqual(["total_gross_profit_excl_vat"]);
  const id = recorded.rows[0]?.request_id;
  if (!id) throw new Error("Missing aliased query audit");
  requests.push(id);
  const aliased = await queries.queryDataset(admin.principal, {
    dataset: DATASET,
    aql: "explore { measures { m2: total_gross_profit_excl_vat } }",
  });
  expect(aliased.columns[0]?.name).toBe("m2");
  expect(aliased.columns[0]?.fieldName).toBe("total_gross_profit_excl_vat");
  const aliasAudit = await migrator.query<{
    request_id: string;
    metrics: string[];
  }>(
    "select request_id,metrics from audit_event where action='query' and status='ok' and principal_id=$1 order by id desc limit 1",
    [admin.principal.id],
  );
  expect(aliasAudit.rows[0]?.metrics).toEqual(["total_gross_profit_excl_vat"]);
  const aliasId = aliasAudit.rows[0]?.request_id;
  if (!aliasId) throw new Error("Missing direct alias audit");
  requests.push(aliasId);
  const report = await service.queries(reader, new Map());
  expect(
    report.items.find(
      (item) =>
        item.kind === "metric" &&
        item.name === `${DATASET}.total_gross_profit_excl_vat`,
    )?.values.count,
  ).toBe(3);
  expect(
    report.items.some(
      (item) =>
        item.kind === "metric" &&
        item.name === `${DATASET}.total_shipping_revenue_excl_vat`,
    ),
  ).toBe(false);
  expect(
    report.items.some(
      (item) =>
        item.kind === "metric" &&
        (item.name.endsWith(".m1") || item.name.endsWith(".m2")),
    ),
  ).toBe(false);
});

it("identical SQL on different datasets remains separate", async () => {
  const sql = "select 'same SQL in two datasets'";
  const hash = createHash("sha256").update(sql).digest("hex");
  const ids: string[] = [];
  datasets.set("ecommerce_sales", datasetAttributes(["domain:sales"]));
  for (const dataset of [DATASET, "ecommerce_sales"]) {
    const request = await seed(2000, { dataset, hash });
    ids.push(request);
    await createQueryEvidence(evidencePool, SHA).record({
      request_id: request,
      sql,
    });
  }
  const overlapping = await (
    await identity(["ops_reader", "sales_viewer"])
  ).context();
  const report = await service.queries(overlapping, new Map());
  const rows = sqlRows(report).filter(
    (item) =>
      typeof item.values.query_request_id === "string" &&
      ids.includes(item.values.query_request_id),
  );
  expect(rows).toHaveLength(2);
  expect(rows.map((item) => item.values.dataset).sort()).toEqual([
    DATASET,
    "ecommerce_sales",
  ]);
  expect(
    rows.find((item) => item.values.dataset === DATASET)?.values,
  ).toMatchObject({ compiled_sql: null, sql_hash: null });
  expect(
    rows.find((item) => item.values.dataset === "ecommerce_sales")?.values,
  ).toMatchObject({ compiled_sql: sql, sql_hash: hash });
});

it("SQL duration ties are ordered by query request id rather than hash", async () => {
  const ids = [
    "00000000-0000-4000-8000-000000000001",
    "00000000-0000-4000-8000-000000000002",
  ];
  for (const [index, request] of ids.entries()) {
    await seed(9000, {
      request,
      dataset: DATASET,
      hash: (index === 0 ? "f" : "0").repeat(64),
    });
  }
  const report = await service.queries(reader, new Map());
  expect(
    sqlRows(report)
      .slice(0, 2)
      .map((item) => item.values.query_request_id),
  ).toEqual(ids);
});

it("carries the complete window count and p95 independently of slow and grouped rows", async () => {
  await migrator.query(
    "update audit_event set duration_ms=610 where action='query'",
  );
  await seed(610);
  await seed(610);
  const result = await service.queries(reader, new Map([["slow", ["true"]]]));
  expect(result).toMatchObject({ window: { count: 3, p95_ms: 610 } });
  expect(result.items.filter((item) => item.kind === "dataset")).toEqual([]);
  await migrator.query(
    "update audit_event set at=now()-interval '2 hours' where action='query'",
  );
  expect(
    await service.queries(reader, new Map([["since", ["1h"]]])),
  ).toMatchObject({ window: { count: 0, p95_ms: null } });
});
