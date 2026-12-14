import { DEFAULT_UI } from "./ui.js";
import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { copyProjectCatalog } from "../../test/project-catalog.js";
import {
  API,
  BASE,
  MCP,
  enrolled,
  from,
  migrator,
  pool,
} from "../../test/service-account.js";
import { createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { loadReportCatalog } from "../access/report-catalog.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import { createCatalogService } from "./catalog.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createQueryEvidence } from "./query-evidence.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { createReportService } from "./reports.js";
import { createSearchService } from "./search.js";

const GIT_SHA = "0123456789abcdef0123456789abcdef01234567";
const AQL = "explore { measures { total_net_sales_excl_vat } }";
const INPUT = { dataset: "ecommerce_sales", aql: AQL };
const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "query-evidence-"));
copyProjectCatalog(
  root,
  new URL("../../test/cli/query-datasets.json", import.meta.url),
  ["finance"],
);
writeFileSync(join(root, "catalog/reports.json"), '{"reports":[]}');
const auditPool = deadlinedPool(roleUrl("audit_writer"));
const tracePool = new pg.Pool({
  connectionString: roleUrl("api_rw"),
  statement_timeout: 1000,
  query_timeout: 2000,
});
const evidence = createQueryEvidence(tracePool, GIT_SHA);
const directIds: string[] = [];
const logs: string[] = [];
const logger = createLogger("debug", (line) => logs.push(line));
let identity: Awaited<ReturnType<typeof enrolled>> | undefined;
const identityId = () => {
  if (identity === undefined)
    throw new Error("The test identity has not enrolled");
  return identity.name;
};
let anfra: AnfraFixture | undefined;
let app: ReturnType<typeof createApp>;
let limiter: ReturnType<typeof createRateLimiter>;
let apiToken: string, mcpToken: string;
let anfraOrigin: string | undefined;
let executions = 0;
let afterTrace: (() => Promise<void>) | undefined;
const requests = channel("undici:request:create");
// Match the CLI fixture's creation observer: an aborted attempt still counts.
const observe = (message: unknown) => {
  const parsed = z
    .object({ request: z.object({ origin: z.string(), path: z.string() }) })
    .safeParse(message);
  if (!parsed.success) return;
  const request = parsed.data.request;
  if (anfraOrigin === undefined && request.path === "/api/core.status")
    anfraOrigin = request.origin;
  if (request.origin === anfraOrigin && request.path === "/api/core.query")
    executions++;
};

beforeAll(async () => {
  requests.subscribe(observe);
  anfra = await warmAnfraFixture();
  identity = await enrolled();
  const token = z.object({ access_token: z.string() });
  apiToken = token.parse(
    await (await identity.token(undefined, { resource: API })).json(),
  ).access_token;
  mcpToken = token.parse(
    await (await identity.token(undefined, { resource: MCP })).json(),
  ).access_token;
  const authorizer = createAuthorizer(cerbosUrl());
  const audit = createAuditLog(auditPool, pool);
  const catalog = loadDatasetCatalog(root);
  limiter = createRateLimiter(pool, {
    limit: 1000,
    windowSeconds: 86400,
  });
  const common = { authorizer, audit, catalog };
  const reports = createReportService({
    ui: DEFAULT_UI,
    ...common,
    pool,
    reports: loadReportCatalog(root),
    projectRoot: root,
  });
  app = createApp({
    pool,
    auth: identity.built.auth,
    gitSha: GIT_SHA,
    logger,
    catalog: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      ...common,
      pool,
    }),
    reports,
    search: createSearchService({
      ...common,
      pool,
      reports,
      limiter,
      embedder: null,
    }),
    queries: createQueryService({
      ui: DEFAULT_UI,
      ...common,
      pool,
      results: createQueryResultStore(pool),
      engine: anfra.engine,
      evidence: {
        async record(input) {
          await evidence.record(input);
          await afterTrace?.();
        },
      },
      limiter,
      publicBaseUrl: new URL(BASE),
    }),
  });
}, 180_000);

afterAll(async () => {
  requests.unsubscribe(observe);
  anfra?.close();
  if (identity !== undefined) {
    await migrator.query(
      "delete from query_execution where request_id in (select request_id from audit_event where principal_id = $1)",
      [identity.name],
    );
    await migrator.query("delete from query_result where principal_id = $1", [
      identity.name,
    ]);
    await migrator.query("delete from query_rate where principal_id = $1", [
      identity.name,
    ]);
    await migrator.query("delete from audit_event where principal_id = $1", [
      identity.name,
    ]);
  }
  await migrator.query(
    "delete from query_execution where request_id = any($1::uuid[])",
    [directIds],
  );
  await Promise.all([auditPool.end(), tracePool.end()]);
  rmSync(root, { recursive: true, force: true });
});

const run = (input = INPUT) =>
  from(app, "/api/v1/query", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
const callMcp = (input = INPUT) =>
  from(app, "/api/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${mcpToken}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "localhost:3000",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "query", arguments: input },
    }),
  });
const auditRows = async () =>
  (
    await migrator.query<{
      request_id: string;
      decision: string;
      status: string;
      reason: string | null;
      sql_hash: string | null;
      error: string | null;
    }>(
      "select request_id, decision, status, reason, sql_hash, error from audit_event where principal_id = $1 and action = 'query' order by id",
      [identityId()],
    )
  ).rows;
const hash = (sql: string) => createHash("sha256").update(sql).digest("hex");
async function rejectsSafely(pending: Promise<void>, code: string) {
  await expect(pending).rejects.toMatchObject({ code, message: code });
  await expect(pending).rejects.not.toHaveProperty("cause");
}

it("stores real compiled SQL under the audit id without returning it", async () => {
  const before = (await auditRows()).length;
  const started = executions;
  const rest = await run();
  expect(rest.status).toBe(200);
  const restText = await rest.text();
  const restAnswer = z
    .object({ sql_hash: z.string() })
    .parse(JSON.parse(restText));
  const mcp = await callMcp();
  expect(mcp.status).toBe(200);
  const mcpText = await mcp.text();
  const mcpAnswer = z
    .object({
      result: z.object({
        structuredContent: z.object({ sql_hash: z.string() }),
      }),
    })
    .parse(JSON.parse(mcpText)).result.structuredContent;
  const events = (await auditRows()).slice(before);
  expect(events.map((event) => event.status)).toEqual([
    "decided",
    "ok",
    "decided",
    "ok",
  ]);
  expect(executions - started).toBe(2);
  for (const [index, answer] of [restAnswer, mcpAnswer].entries()) {
    const decision = events[index * 2];
    const success = events[index * 2 + 1];
    expect(success?.request_id).toBe(decision?.request_id);
    const { rows } = await pool.query<{
      sql: string;
      git_sha: string;
      fresh: boolean;
    }>(
      "select sql, git_sha, at >= now() - interval '1 minute' as fresh from query_execution where request_id = $1",
      [success?.request_id],
    );
    expect(rows).toHaveLength(1);
    const trace = rows[0];
    if (trace === undefined) throw new Error("Missing query evidence");
    expect(trace.git_sha).toBe(GIT_SHA);
    expect(trace.fresh).toBe(true);
    expect(hash(trace.sql)).toBe(answer.sql_hash);
    expect(success?.sql_hash).toBe(answer.sql_hash);
    expect(trace.sql.length).toBeGreaterThan(0);
    expect(trace.sql).toContain("fct_orders_base__order_lines");
  }
  // Leak assertions use only the fixture's synthetic table name and AQL.
  for (const wire of [
    restText,
    mcpText,
    JSON.stringify(logs),
    JSON.stringify(events),
  ]) {
    expect(wire).not.toMatch(/"sql"\s*:/);
    expect(wire).not.toContain("fct_orders_base__order_lines");
  }
  expect(JSON.stringify(events)).not.toContain(AQL);
  expect(JSON.stringify(logs)).not.toContain(AQL);
});

it("returns the id that explain accepts, over REST and MCP", async () => {
  const before = (await auditRows()).length;
  const rest = z
    .object({ request_id: z.uuid() })
    .parse(await (await run()).json());
  const mcp = z
    .object({
      result: z.object({
        structuredContent: z.object({ request_id: z.uuid() }),
      }),
    })
    .parse(await (await callMcp()).json()).result.structuredContent;
  const events = (await auditRows()).slice(before);
  expect([rest.request_id, mcp.request_id]).toEqual([
    events[1]?.request_id,
    events[3]?.request_id,
  ]);
  const { rows } = await pool.query(
    "select 1 from query_execution where request_id = any($1::uuid[])",
    [[rest.request_id, mcp.request_id]],
  );
  expect(rows).toHaveLength(2);
});

async function traceFailure(transport: "REST" | "MCP") {
  const before = (await auditRows()).length;
  const started = executions;
  const lock = await migrator.connect();
  try {
    await lock.query("begin");
    await lock.query("lock table query_execution in access exclusive mode");
    const response = transport === "REST" ? await run() : await callMcp();
    const message =
      "The api cannot decide or record this request right now. Retry in a few seconds.";
    const detail = {
      field: "request",
      value: "unavailable",
      rule: "Required services and audit persistence must be available.",
      suggestion: "Retry in a few seconds.",
    };
    if (transport === "REST") {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "unavailable",
        message,
        ...detail,
      });
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { code: "unavailable", ...detail },
        },
      });
    }
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  expect(executions - started).toBe(1);
  const events = (await auditRows()).slice(before);
  expect(events.map(({ decision, status }) => ({ decision, status }))).toEqual([
    { decision: "allow", status: "decided" },
    { decision: "allow", status: "unavailable" },
  ]);
  expect(events[1]?.request_id).toBe(events[0]?.request_id);
  expect(events[1]?.error).toBe("query_evidence_unavailable");
  expect(
    (
      await pool.query(
        "select request_id from query_execution where request_id = $1",
        [events[0]?.request_id],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await pool.query(
        "select id from query_result where principal_id = $1 and created_at >= (select at from audit_event where request_id = $2 order by id limit 1)",
        [identityId(), events[0]?.request_id],
      )
    ).rows,
  ).toEqual([]);
  expect(JSON.stringify(events)).not.toContain(AQL);
  expect(JSON.stringify(logs)).not.toContain("fct_orders_base__order_lines");
}

it("trace failure records one failed result without repeating engine work", () =>
  traceFailure("REST"));
it("MCP trace failure records one failed result without repeating engine work", () =>
  traceFailure("MCP"));

it("denied queries write no trace or engine attempt and look like missing datasets", async () => {
  const before = (await auditRows()).length;
  const started = executions;
  const denied = await run({ dataset: "ecommerce_profit", aql: AQL });
  const missing = await run({ dataset: "missing_dataset", aql: AQL });
  expect(denied.status).toBe(404);
  expect(missing.status).toBe(404);
  expect(await denied.text()).toBe(await missing.text());
  expect(executions).toBe(started);
  const events = (await auditRows()).slice(before);
  expect(
    events.map(({ decision, status, reason }) => ({
      decision,
      status,
      reason,
    })),
  ).toEqual([
    { decision: "deny", status: "dataset_not_found", reason: "policy" },
    { decision: "deny", status: "dataset_not_found", reason: "not_found" },
  ]);
  expect(
    (
      await pool.query(
        "select request_id from query_execution where request_id = any($1::uuid[])",
        [events.map((event) => event.request_id)],
      )
    ).rows,
  ).toEqual([]);
});

it("keeps persisted SQL out of successful statistics when the result audit fails", async () => {
  const before = (await auditRows()).length;
  const started = executions;
  const lock = await migrator.connect();
  afterTrace = async () => {
    await lock.query("begin");
    await lock.query("lock table audit_event in access exclusive mode");
  };
  try {
    const response = await run();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "unavailable" });
  } finally {
    afterTrace = undefined;
    await lock.query("rollback");
    lock.release();
  }
  const events = (await auditRows()).slice(before);
  expect(events.map((event) => event.status)).toEqual(["decided"]);
  expect(executions - started).toBe(1);
  expect(
    (
      await pool.query(
        "select request_id from query_execution where request_id = $1",
        [events[0]?.request_id],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await pool.query(
        "select count(*)::integer as successes from audit_event where request_id = $1 and status = 'ok'",
        [events[0]?.request_id],
      )
    ).rows,
  ).toEqual([{ successes: 0 }]);
});

it("lets Postgres bound evidence at 256 KiB and refuses oversized UTF-8 with a safe code", async () => {
  const requestId = randomUUID();
  const oversizedId = randomUUID();
  directIds.push(requestId, oversizedId);
  const sql = "é".repeat(128 * 1024);
  await evidence.record({ request_id: requestId, sql });
  const stored = await pool.query<{ sql: string }>(
    "select sql from query_execution where request_id = $1",
    [requestId],
  );
  expect(stored.rows).toEqual([{ sql }]);
  await rejectsSafely(
    evidence.record({ request_id: oversizedId, sql: `${sql}a` }),
    "query_evidence_too_large",
  );
  expect(
    (
      await pool.query(
        "select request_id from query_execution where request_id = $1",
        [oversizedId],
      )
    ).rows,
  ).toEqual([]);
});

it("records concurrent evidence in one insert and refuses only a batch's own bad rows", async () => {
  // A pool that counts its statements, so the test sees the round trips.
  const counted = new pg.Pool({ connectionString: roleUrl("api_rw") });
  const statements: string[] = [];
  const query = counted.query.bind(counted) as (
    ...request: unknown[]
  ) => Promise<unknown>;
  (counted as { query: unknown }).query = (...request: unknown[]) => {
    statements.push(String(request[0]));
    return query(...request);
  };
  const batched = createQueryEvidence(counted, GIT_SHA);
  try {
    const good = Array.from({ length: 5 }, () => randomUUID());
    directIds.push(...good);
    await Promise.all(
      good.map((request_id, at) =>
        batched.record({ request_id, sql: `select ${String(at)}` }),
      ),
    );
    // Recorded in one turn of the event loop: one insert holds them all.
    expect(statements).toHaveLength(1);
    expect(
      (
        await pool.query<{ sql: string }>(
          "select sql from query_execution where request_id = any($1::uuid[]) order by sql",
          [good],
        )
      ).rows.map((row) => row.sql),
    ).toEqual(good.map((_, at) => `select ${String(at)}`));

    // A batch holding a duplicate id and an oversized plan: each of those
    // callers is refused as alone, with its own safe code, and the others
    // are recorded.
    const kept = [randomUUID(), randomUUID()];
    const oversized = randomUUID();
    directIds.push(...kept, oversized);
    statements.length = 0;
    const [first, duplicate, tooLarge, second] = [
      batched.record({ request_id: kept[0] ?? "", sql: "select 'kept'" }),
      batched.record({ request_id: good[0] ?? "", sql: "select 'again'" }),
      batched.record({
        request_id: oversized,
        sql: "é".repeat(128 * 1024) + "a",
      }),
      batched.record({ request_id: kept[1] ?? "", sql: "select 'kept'" }),
    ];
    // Every caller's promise is handled at once: whichever row settles
    // first, none is left unhandled while another is awaited.
    await Promise.all([
      first,
      second,
      rejectsSafely(duplicate, "query_evidence_unavailable"),
      rejectsSafely(tooLarge, "query_evidence_too_large"),
    ]);
    // The batch, then each of its four rows alone.
    expect(statements).toHaveLength(5);
    expect(
      (
        await pool.query<{ request_id: string; sql: string }>(
          "select request_id, sql from query_execution where request_id = any($1::uuid[]) order by request_id",
          [[...kept, oversized, good[0]]],
        )
      ).rows,
    ).toEqual(
      [
        { request_id: kept[0], sql: "select 'kept'" },
        { request_id: kept[1], sql: "select 'kept'" },
        { request_id: good[0], sql: "select 0" },
      ].sort((left, right) =>
        (left.request_id ?? "").localeCompare(right.request_id ?? ""),
      ),
    );
  } finally {
    await counted.end();
  }
});

it("discards SQL-bearing constraint errors and refuses duplicate request ids", async () => {
  const requestId = randomUUID();
  directIds.push(requestId);
  const sql = "select 'synthetic_query_evidence_literal'";
  const invalid = createQueryEvidence(tracePool, "invalid");
  await rejectsSafely(
    invalid.record({ request_id: requestId, sql }),
    "query_evidence_unavailable",
  );
  expect(
    (
      await pool.query(
        "select request_id from query_execution where request_id = $1",
        [requestId],
      )
    ).rows,
  ).toEqual([]);
  await evidence.record({ request_id: requestId, sql });
  await rejectsSafely(
    evidence.record({ request_id: requestId, sql: "select 2" }),
    "query_evidence_unavailable",
  );
  expect(
    (
      await pool.query(
        "select sql from query_execution where request_id = $1",
        [requestId],
      )
    ).rows,
  ).toEqual([{ sql }]);
});

it.each(["REST", "MCP"] as const)(
  "refuses oversized real compiled SQL permanently over %s",
  async (transport) => {
    if (anfra === undefined) throw new Error("anfra has not started");
    const measures = Array.from(
      { length: 2600 },
      (_, index) => `sales_${String(index)}: total_net_sales_excl_vat`,
    ).join(",\n");
    const input = {
      dataset: INPUT.dataset,
      aql: `explore { measures { ${measures} } }`.padEnd(99_000, " "),
    };
    expect(Buffer.byteLength(input.aql)).toBe(99_000);
    const compiled = await anfra.engine.compile(input);
    expect(Buffer.byteLength(compiled.sql)).toBeGreaterThan(256 * 1024);
    const before = (await auditRows()).length;
    const started = executions;
    const response =
      transport === "REST" ? await run(input) : await callMcp(input);
    const detail = {
      field: "aql",
      value: null,
      rule: "Compiled SQL is at most 256 KiB (262,144 bytes).",
      suggestion: "Select fewer measures or simplify the AQL.",
    };
    if (transport === "REST") {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "query_sql_too_large",
        ...detail,
      });
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: {
          isError: true,
          structuredContent: { code: "query_sql_too_large", ...detail },
        },
      });
    }
    expect(executions - started).toBe(1);
    const events = (await auditRows()).slice(before);
    expect(events.map((event) => event.status)).toEqual([
      "decided",
      "query_sql_too_large",
    ]);
    expect(events[1]?.request_id).toBe(events[0]?.request_id);
    expect(events[1]?.error).toBe("query_evidence_too_large");
    expect(
      (
        await pool.query(
          "select request_id from query_execution where request_id = $1",
          [events[0]?.request_id],
        )
      ).rows,
    ).toEqual([]);
  },
);

const SQL_ERROR =
  "select 'synthetic_engine_error_sql' from synthetic_private_table";
it.each([
  new Error(SQL_ERROR),
  Object.assign(new Error(SQL_ERROR), { code: SQL_ERROR }),
])(
  "audits a fixed safe code for SQL-bearing engine errors %#",
  async (error) => {
    if (anfra === undefined) throw new Error("anfra has not started");
    const before = (await auditRows()).length;
    const engine = anfra.engine;
    const queryRows = engine.queryRows.bind(engine);
    const { runCompiled } = engine;
    engine.queryRows = () => Promise.reject(error);
    engine.runCompiled = () => Promise.reject(error);
    try {
      const response = await run();
      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain(SQL_ERROR);
    } finally {
      engine.queryRows = queryRows;
      engine.runCompiled = runCompiled;
    }
    const events = (await auditRows()).slice(before);
    expect(events.map((event) => event.status)).toEqual([
      "decided",
      "engine_unavailable",
    ]);
    expect(events[1]?.error).toBe("engine_error");
    expect(JSON.stringify(events)).not.toContain(SQL_ERROR);
    expect(JSON.stringify(logs)).not.toContain(SQL_ERROR);
  },
);

it("audits a fixed safe code for SQL-bearing pre-engine failures", async () => {
  const before = (await auditRows()).length;
  const take = limiter.take.bind(limiter);
  limiter.take = () => Promise.reject(new Error(SQL_ERROR));
  try {
    const response = await run();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(SQL_ERROR);
  } finally {
    limiter.take = take;
  }
  const events = (await auditRows()).slice(before);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    decision: "deny",
    reason: "rate_limit_unavailable",
    error: "engine_error",
  });
  expect(JSON.stringify(events)).not.toContain(SQL_ERROR);
  expect(JSON.stringify(logs)).not.toContain(SQL_ERROR);
});
