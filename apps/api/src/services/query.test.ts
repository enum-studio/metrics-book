import { DEFAULT_UI } from "./ui.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { compiledReach } from "../../test/warning-decisions.js";
import { rotationCases } from "../../test/test-rotation.js";
import { seedTemplateCatalog } from "../../test/template-catalog.js";
import { createQueryResultStore } from "./query-results-store.js";
import {
  resultWriterSlots,
  type ResultWriterSlots,
} from "./page-read-lanes.js";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  startAnfraFixture,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import type { Principal } from "../access/principal.js";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import {
  AnfraError,
  AnfraQueueTimeout,
  type SemanticEngine,
} from "../semantic/engine.js";
import type {
  QueryColumn,
  QueryResult,
  QueryValue,
} from "../semantic/types.js";
import { NOT_FOUND_CODES, NOT_FOUND_REFUSALS, SERVICE_CODES } from "./codes.js";
import {
  createQueryService,
  warningPlan,
  notFound,
  ServiceError,
  type QueryService,
  type QueryInput,
  wholeAnswersHeld,
} from "./query.js";
import { answerApart } from "./apart-answer.js";
import { createRateLimiter } from "./rate-limit.js";
import { successfulToolResult } from "../mcp/result.js";
import { QUERY_MCP_MAX_BYTES } from "../semantic/engine.js";

vi.setConfig({ testTimeout: 30_000 });

const PREFIX = `query-test-${randomUUID()}-`;
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
let sharedAnfra: Awaited<ReturnType<typeof warmAnfraFixture>>;
let anfraLeases = 0;
function queryFixture() {
  anfraLeases++;
  return {
    engine: { ...sharedAnfra.engine },
    close() {
      anfraLeases--;
    },
  };
}
// One case pauses anfra, in a container of its own, so queries of other cases
// on the shared fixture never meet a paused server.
let pausable: Awaited<ReturnType<typeof startAnfraFixture>> | undefined;
async function pausableFixture() {
  pausable ??= await startAnfraFixture("engine");
  return { engine: { ...pausable.engine }, container: pausable.container };
}
const catalogIds: string[] = [];
beforeAll(async () => {
  sharedAnfra = await warmAnfraFixture();
  // The real catalog's hidden definitions, relationships and dataset nodes.
  catalogIds.push(...(await seedTemplateCatalog(migrator)));
});
afterAll(async () => {
  sharedAnfra.close();
  pausable?.close();
  // Neither api_rw nor audit_writer may delete these; the migrator owns them.
  for (const statement of [
    "delete from audit_event where principal_id like $1",
    "delete from query_rate where principal_id like $1",
    "delete from query_result where principal_id like $1",
  ])
    await migrator.query(statement, [`${PREFIX}%`]);
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    catalogIds,
  ]);
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
  expect(anfraLeases).toBe(0);
});

const project = mkdtempSync(join(tmpdir(), "mb-query-"));
writeProjectCatalog(
  project,
  {
    datasets: [
      {
        name: "ecommerce_sales",
        tags: ["domain:sales"],
        template: "ecommerce@1",
      },
      {
        name: "ecommerce_profit",
        tags: ["domain:profit"],
        template: "ecommerce@1",
      },
      {
        name: "ecommerce_returns",
        tags: ["domain:returns"],
        template: "ecommerce@1",
      },
      {
        name: "ecommerce_operations",
        tags: ["domain:operations"],
        template: "ecommerce@1",
      },
      {
        name: "ecommerce_marketing",
        tags: ["domain:marketing"],
        template: "ecommerce@1",
      },
      {
        name: "ecommerce_customers",
        tags: ["domain:customers"],
        template: "ecommerce@1",
      },
      {
        name: "ecommerce_inventory",
        tags: ["domain:inventory"],
        template: "ecommerce@1",
      },
      { name: "open_sales", tags: ["domain:sales"], template: "ecommerce@1" },
      {
        name: "restricted_finance",
        tags: ["domain:finance"],
        template: "ecommerce@1",
      },
    ],
  },
  ["finance"],
);
const catalog = loadDatasetCatalog(project);
const BASE = new URL("https://metrics.example.com");

const column = (name: string, isMeasure: boolean): QueryColumn => ({
  name,
  fieldName: name,
  label: "",
  adhoc: false,
  isMeasure,
});
const answerOf = (
  columns: QueryColumn[],
  fields: string[],
  records: QueryValue[][],
  sql = "select 1",
): QueryResult => ({
  sql,
  columns,
  result: { fields, records },
  has_more: false,
  timings: { steps: [], end_ms: 1 },
});
const unused = () => Promise.reject(new Error("the test does not use this"));
function engineAnswering(result: QueryResult): SemanticEngine {
  return {
    timeoutMs: 30_000,
    weekStarts: "monday",
    show: vi.fn(() =>
      Promise.resolve({
        object: { kind: "dataset" as const, fqn: "d", name: "d" },
        diagnostics: [],
      }),
    ),
    query: vi.fn(() => Promise.resolve(result)),
    queryRows: vi.fn<SemanticEngine["queryRows"]>(
      async (_principal, input, onBatch) => {
        await onBatch(
          result.result.records.map((row) =>
            row.map((cell) =>
              typeof cell === "object" && cell !== null
                ? JSON.stringify(cell)
                : cell,
            ),
          ),
          input.signal,
        );
        return {
          columns: result.result.fields.map((name) => ({
            name,
            type: "string" as const,
          })),
          queryColumns: result.columns,
          fields: result.result.fields,
          sql: result.sql,
          timings: result.timings,
          has_more: result.has_more,
        };
      },
    ),
    compile: unused,
    lineage: unused,
    search: unused,
    validate: unused,
    status: unused,
  };
}
const service = (
  engine: SemanticEngine,
  publicBaseUrl: URL = BASE,
  wholeAnswerBytes?: { each: number; together: number },
) =>
  createQueryService({
    ...(wholeAnswerBytes !== undefined && { wholeAnswerBytes }),
    ui: DEFAULT_UI,
    pool: api,
    results: createQueryResultStore(api),
    catalog,
    authorizer: createAuthorizer(cerbosUrl()),
    engine,
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl,
  });
async function completedQuery(queries: QueryService, request: QueryInput) {
  const expires = performance.now() + 120_000;
  for (;;) {
    const result = await queries.queryDataset(person(["admin"]), request);
    if (
      !result.warnings.some((warning) => warning.code === "warnings_incomplete")
    )
      return result;
    if (performance.now() > expires)
      throw new Error("Warning work did not complete");
  }
}

const person = (roles: string[]): Principal => ({
  kind: "person",
  id: `${PREFIX}${randomUUID()}`,
  roles,
  attributes: {},
  via: "cli",
  client_id: "mb-cli",
});

/** Every byte a caller sees of a refusal: status, headers and body, as the adapter renders them. */
async function wire(call: () => Promise<unknown>) {
  const app = new Hono<AppEnv>();
  app.get("/", (c) => answer(c, async () => c.json(await call())));
  const response = await app.request("/");
  return {
    status: response.status,
    headers: [...response.headers].sort(),
    body: await response.text(),
  };
}

describe("a refusal, as the api answers it", () => {
  it("always carries error, message, field, value, rule and suggestion", async () => {
    const viewer = person(["viewer"]);
    const refused = await wire(() =>
      service(engineAnswering(answerOf([], [], []))).describeDataset(
        viewer,
        "restricted_finance",
      ),
    );
    expect(refused.status).toBe(404);
    expect(Object.keys(JSON.parse(refused.body) as object)).toEqual([
      "error",
      "message",
      "field",
      "value",
      "rule",
      "suggestion",
    ]);
    expect(JSON.parse(refused.body)).toMatchObject({
      error: "dataset_not_found",
      field: "dataset",
      value: null,
    });
    expect(
      (JSON.parse(refused.body) as { suggestion: string }).suggestion,
    ).toMatch(/List the datasets you can use/);
  });

  it("answers null where the refusal knows nothing more", async () => {
    const refused = await wire(() =>
      Promise.reject(new ServiceError(400, "invalid_limit", "limit is 1 to 5")),
    );
    expect(JSON.parse(refused.body)).toEqual({
      error: "invalid_limit",
      message: "limit is 1 to 5",
      field: null,
      value: null,
      rule: null,
      suggestion: null,
    });
  });

  it("carries the field, value, rule and suggestion it is given", async () => {
    const refused = await wire(() =>
      Promise.reject(
        new ServiceError(400, "invalid_limit", "limit is 1 to 5", undefined, {
          field: "limit",
          value: 9,
          rule: "at most 5",
          suggestion: "limit=5",
        }),
      ),
    );
    expect(JSON.parse(refused.body)).toMatchObject({
      field: "limit",
      value: 9,
      rule: "at most 5",
      suggestion: "limit=5",
    });
  });

  it.each(NOT_FOUND_CODES)(
    "%s is made by notFound() and only by it",
    (code) => {
      for (const options of [
        {},
        { field: "name", value: "restricted_finance" },
        { field: "name", suggestion: "restricted_finance" },
      ])
        expect(
          () =>
            new ServiceError(404, code, "No such item.", undefined, options),
        ).toThrow(/is made by notFound\(\), and only by it/);
    },
  );

  it.each(NOT_FOUND_CODES)(
    "%s answers the same bytes every time, naming no item",
    async (code) => {
      const first = await wire(() => Promise.reject(notFound(code)));
      const second = await wire(() => Promise.reject(notFound(code)));
      expect(second).toEqual(first);
      expect(first.status).toBe(404);
      const body = JSON.parse(first.body) as Record<string, unknown>;
      expect(body).toEqual({
        error: code,
        message: NOT_FOUND_REFUSALS[code].message,
        field: NOT_FOUND_REFUSALS[code].field,
        value: null,
        rule:
          code === "ops_not_found"
            ? "Operational evidence must exist and be visible to this caller."
            : null,
        suggestion: NOT_FOUND_REFUSALS[code].suggestion,
      });
    },
  );

  it("gives each not-found code its own field and wording", () => {
    const refusals = Object.values(NOT_FOUND_REFUSALS);
    for (const key of ["message", "field", "suggestion"] as const)
      expect(new Set(refusals.map((each) => each[key])).size).toBe(
        refusals.length,
      );
  });

  it("names the person field for unavailable access targets", () => {
    expect(notFound("access.target_unavailable").field).toBe("person");
  });
});

describe("a hidden dataset and a missing one", () => {
  const engine = engineAnswering(answerOf([], [], []));
  const viewer = person(["viewer"]);

  it.each([
    [
      "describe",
      (name: string) => service(engine).describeDataset(viewer, name),
    ],
    [
      "query",
      (name: string) =>
        service(engine).queryDataset(viewer, { dataset: name, aql: "x" }),
    ],
  ])("answer %s with the same status, headers and body", async (_, ask) => {
    const hidden = await wire(() => ask("restricted_finance"));
    for (const name of [
      "no_such_dataset",
      "a",
      "x".repeat(128),
      "not a valid name!",
      "",
    ])
      expect(await wire(() => ask(name)), JSON.stringify(name)).toEqual(hidden);
    expect(hidden.status).toBe(404);
    expect(hidden.body).not.toContain("restricted_finance");
  });
});

describe("queryDataset's answer", () => {
  const admin = person(["admin"]);
  const SQL = "select sum(net_sales) from fct_orders";
  const PLAIN = answerOf(
    [column("day", false), column("net_sales", true)],
    ["day", "net_sales"],
    [
      ["2026-09-01", "10.50"],
      ["2026-09-02", "3"],
    ],
    SQL,
  );

  it("spools an interactive answer for pagination, a sort or a truncated engine run", async () => {
    const principal = { ...admin, via: "browser" as const };
    for (const [options, truncated] of [
      [{ page_size: 1 }, false],
      [{ sort: "day:desc" }, false],
      [{}, true],
    ] as const) {
      const queries = service(
        engineAnswering({ ...PLAIN, has_more: truncated }),
      );
      const answer = await queries.queryPageDataset?.(
        principal,
        { dataset: "open_sales", aql: "x", ...options },
        {},
      );
      if (!answer?.result_id) throw new Error("Missing stored result");
      const persisted = await queries.readQueryPage(
        principal,
        answer.result_id,
        {},
      );
      expect(persisted.result.records).toEqual(PLAIN.result.records);
      expect(answer.result.records[0]).toEqual(
        PLAIN.result.records["sort" in options ? 1 : 0],
      );
      expect(answer.has_more).toBe(truncated);
      if ("page_size" in options)
        expect(answer.next_cursor).toEqual(expect.any(String));
    }
  });

  it.each(["cli", "api", "mcp", "browser"] as const)(
    "answers a %s caller's one-page read with the stored answer's rows, columns and audit, storing nothing",
    async (via) => {
      const principal = { ...admin, id: `${PREFIX}${randomUUID()}`, via };
      const queries = service(engineAnswering(PLAIN));
      const request = { dataset: "open_sales", aql: "x" };
      const stored = await queries.queryDataset(principal, request);
      const before = await api.query<{ count: number }>(
        "select count(*)::int as count from query_result where principal_id = $1",
        [principal.id],
      );
      const unstored = await queries.queryPageDataset?.(principal, request, {});
      if (!unstored) throw new Error("Missing queryPageDataset");
      const after = await api.query<{ count: number }>(
        "select count(*)::int as count from query_result where principal_id = $1",
        [principal.id],
      );
      expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
      expect(unstored.result_id).toBeNull();
      expect(unstored.next_cursor).toBeNull();
      const same = ({
        result,
        columns,
        total_rows,
        masked_fields,
        has_more,
        sql_hash,
        warnings,
      }: typeof unstored) => ({
        result,
        columns,
        total_rows,
        masked_fields,
        has_more,
        sql_hash,
        warnings,
      });
      expect(same(unstored)).toEqual(same(stored));
      const audited = await api.query(
        "select decision, reason, dataset, metrics, aql_hash, sql_hash, rows, bytes from audit_event where principal_id = $1 and action = 'query' and status = 'ok' order by id",
        [principal.id],
      );
      expect(audited.rows).toHaveLength(2);
      expect(audited.rows[1]).toEqual(audited.rows[0]);
    },
  );

  it("sends a browser's page read every row, publishing the stored answer after, and pages any other reader", async () => {
    const browser = {
      ...admin,
      id: `${PREFIX}${randomUUID()}`,
      via: "browser" as const,
    };
    const cli = {
      ...admin,
      id: `${PREFIX}${randomUUID()}`,
      via: "cli" as const,
    };
    const request = { dataset: "open_sales", aql: "x", page_size: 1 };
    const queries = service(engineAnswering(PLAIN));
    const whole = await queries.queryPageDataset?.(browser, request, {
      publishInBackground: true,
    });
    if (!whole?.result_id) throw new Error("Missing stored result");
    expect(whole.result.records).toEqual(PLAIN.result.records);
    expect(whole.total_rows).toBe(2);
    expect(whole.next_cursor).toBeNull();
    // It was sent before its stored result was published.
    expect(whole.csv_status).toBe("pending");
    // The CSV link's stored rows are the rows sent, once published.
    const persisted = await queries.readQueryPage(browser, whole.result_id, {
      page_size: 10,
    });
    expect(persisted.result.records).toEqual(whole.result.records);
    // Every other reader is paged: no other transport, kind or anonymous
    // reader gets a whole answer.
    for (const other of [
      cli,
      { ...admin, id: `${PREFIX}${randomUUID()}`, via: "api" as const },
      { ...admin, id: `${PREFIX}${randomUUID()}`, via: "mcp" as const },
      {
        ...admin,
        kind: "service_account" as const,
        id: `${PREFIX}${randomUUID()}`,
        via: "api" as const,
      },
    ]) {
      const paged = await queries.queryPageDataset?.(other, request, {
        publishInBackground: true,
      });
      expect(paged?.result.records, other.via).toEqual([
        PLAIN.result.records[0],
      ]);
      expect(paged?.next_cursor, other.via).toEqual(expect.any(String));
    }
    expect(wholeAnswersHeld()).toBe(0);
    const audited = await api.query<{ rows: number }>(
      "select rows from audit_event where principal_id = any($1) and action = 'query' and status = 'ok' order by id",
      [[browser.id, cli.id]],
    );
    expect(audited.rows).toEqual([{ rows: 2 }, { rows: 2 }]);
  });

  it("gives back a whole answer's reservation when its read fails", async () => {
    const browser = {
      ...admin,
      id: `${PREFIX}${randomUUID()}`,
      via: "browser" as const,
    };
    const engine = engineAnswering(PLAIN);
    // anfra sends a batch, then fails: the whole answer held rows by then.
    engine.queryRows = async (_principal, input, onBatch) => {
      await onBatch([["2026-09-01", "10.50"]], input.signal);
      throw new AnfraError("core.query", 502, null, "req_probe", undefined);
    };
    await expect(
      service(engine).queryPageDataset?.(
        browser,
        { dataset: "open_sales", aql: "x", page_size: 1 },
        { publishInBackground: true },
      ),
    ).rejects.toThrow();
    expect(wholeAnswersHeld()).toBe(0);
  });

  const browserReader = () => ({
    ...admin,
    id: `${PREFIX}${randomUUID()}`,
    via: "browser" as const,
  });
  const twoRows = { dataset: "open_sales", aql: "x", page_size: 1 };

  it("pages a browser's answer past the whole-answer bound, storing every row and cutting none", async () => {
    const browser = browserReader();
    // One row of PLAIN fits 30 serialized bytes; both do not.
    const queries = service(engineAnswering(PLAIN), BASE, {
      each: 30,
      together: 1024 * 1024,
    });
    const paged = await queries.queryPageDataset?.(browser, twoRows, {
      publishInBackground: true,
    });
    if (!paged?.result_id || paged.next_cursor === null)
      throw new Error("Missing paged answer");
    expect(paged.result.records).toEqual([PLAIN.result.records[0]]);
    expect(paged.total_rows).toBe(2);
    // Its stored result is written after the answer leaves.
    expect(paged.csv_status).toBe("pending");
    const rest = await queries.readQueryPage(browser, paged.result_id, {
      cursor: paged.next_cursor,
      page_size: 1,
    });
    expect([...paged.result.records, ...rest.result.records]).toEqual(
      PLAIN.result.records,
    );
    expect(rest.next_cursor).toBeNull();
    expect(wholeAnswersHeld()).toBe(0);
  });

  it("pages a browser's answer while other whole answers hold the in-flight budget, and sends it whole once they leave", async () => {
    // Each answer of PLAIN is about 40 serialized bytes: one fits, two do not.
    const bounds = { each: 1024, together: 60 };
    const gate = Promise.withResolvers<undefined>();
    const held = Promise.withResolvers<undefined>();
    const slow = engineAnswering(PLAIN);
    const rows = engineAnswering(PLAIN);
    slow.queryRows = (principal, input, onBatch) =>
      rows.queryRows(principal, input, async (batch, signal) => {
        await onBatch(batch, signal);
        held.resolve(undefined);
        await gate.promise;
      });
    const first = service(slow, BASE, bounds).queryPageDataset?.(
      browserReader(),
      twoRows,
      { publishInBackground: true },
    );
    await held.promise;
    expect(wholeAnswersHeld()).toBeGreaterThan(0);
    const queries = service(engineAnswering(PLAIN), BASE, bounds);
    const pressed = await queries.queryPageDataset?.(browserReader(), twoRows, {
      publishInBackground: true,
    });
    expect(pressed?.result.records).toEqual([PLAIN.result.records[0]]);
    expect(pressed?.total_rows).toBe(2);
    expect(pressed?.next_cursor).toEqual(expect.any(String));
    gate.resolve(undefined);
    const whole = await first;
    expect(whole?.result.records).toEqual(PLAIN.result.records);
    expect(whole?.next_cursor).toBeNull();
    expect(wholeAnswersHeld()).toBe(0);
    const again = await queries.queryPageDataset?.(browserReader(), twoRows, {
      publishInBackground: true,
    });
    expect(again?.result.records).toEqual(PLAIN.result.records);
    expect(again?.next_cursor).toBeNull();
  });

  it("gives a page read's writer slot back once its writer holds no connection, whether the read succeeds or fails", async () => {
    const one = resultWriterSlots(1);
    const taken = { now: 0, most: 0 };
    const slots: ResultWriterSlots = {
      async acquire(signal) {
        const release = await one.acquire(signal);
        taken.now += 1;
        taken.most = Math.max(taken.most, taken.now);
        let held = true;
        return () => {
          if (held) taken.now -= 1;
          held = false;
          release();
        };
      },
    };
    const browser = browserReader();
    const options = { publishInBackground: true, resultWriters: slots };
    const queries = service(engineAnswering(PLAIN));
    const stored = await queries.queryPageDataset?.(browser, twoRows, options);
    if (!stored?.result_id) throw new Error("Missing stored result");
    expect(taken.most).toBe(1);
    // Reading it waits for its publication, which frees the slot.
    await queries.readQueryPage(browser, stored.result_id, { page_size: 2 });
    await vi.waitFor(() => {
      expect(taken.now).toBe(0);
    });
    const failing = engineAnswering(PLAIN);
    failing.queryRows = async (_principal, input, onBatch) => {
      await onBatch(PLAIN.result.records as string[][], input.signal);
      throw new AnfraError("core.query", 502, null, "req_probe", undefined);
    };
    await expect(
      service(failing).queryPageDataset?.(browserReader(), twoRows, options),
    ).rejects.toThrow();
    await vi.waitFor(() => {
      expect(taken.now).toBe(0);
    });
    // The only slot is free again: a further read stores without waiting.
    const next = await queries.queryPageDataset?.(
      browserReader(),
      twoRows,
      options,
    );
    expect(next?.result_id).toEqual(expect.any(String));
  });

  it("stores the whole run and returns only its first page", async () => {
    const engine = engineAnswering(PLAIN);
    const unusedQuery = vi.spyOn(engine, "query");
    const asked = await service(engine).queryDataset(admin, {
      dataset: "open_sales",
      aql: "x",
      page_size: 1,
    });
    expect(asked.result.records).toEqual([PLAIN.result.records[0]]);
    expect(asked.total_rows).toBe(2);
    expect(asked.next_cursor).toEqual(expect.any(String));
    const stored = await api.query<{ total_rows: number; bytes: string }>(
      "select total_rows, bytes from query_result where id = $1",
      [asked.result_id],
    );
    expect(stored.rows).toEqual([
      {
        total_rows: 2,
        bytes: String(
          PLAIN.result.records.reduce(
            (bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row)),
            0,
          ),
        ),
      },
    ]);
    expect(unusedQuery).not.toHaveBeenCalled();
    const audited = await api.query<{ rows: number; bytes: string }>(
      "select rows, bytes from audit_event where principal_id = $1 and action = 'query' and status = 'ok' order by id desc limit 1",
      [admin.id],
    );
    expect(audited.rows).toEqual([{ rows: 2, bytes: stored.rows[0]?.bytes }]);
  });

  it("cuts MCP pages at their escaped serialized size", async () => {
    const result = answerOf(
      [column("label", false)],
      ["label"],
      Array.from({ length: 200 }, () => ['"'.repeat(9000)]),
    );
    const asked = await service(engineAnswering(result)).queryDataset(
      admin,
      { dataset: "open_sales", aql: "x" },
      { answerMaxBytes: QUERY_MCP_MAX_BYTES },
    );
    expect(asked.total_rows).toBe(200);
    expect(asked.next_cursor).toEqual(expect.any(String));
    expect(
      Buffer.byteLength(JSON.stringify(successfulToolResult(asked))),
    ).toBeLessThanOrEqual(QUERY_MCP_MAX_BYTES);
  });

  it("refuses an MCP page when one cell cannot fit and removes its result", async () => {
    const principal = person(["viewer"]);
    const result = answerOf(
      [column("label", false)],
      ["label"],
      [['"'.repeat(400000)]],
    );
    await expect(
      service(engineAnswering(result)).queryDataset(
        principal,
        { dataset: "open_sales", aql: "x" },
        { answerMaxBytes: QUERY_MCP_MAX_BYTES },
      ),
    ).rejects.toMatchObject({
      code: "answer_too_large",
      field: "answer_bytes",
    });
    expect(
      (
        await api.query("select id from query_result where principal_id = $1", [
          principal.id,
        ])
      ).rows,
    ).toEqual([]);
  });

  it("deletes a completed result if its result audit fails", async () => {
    const principal = person(["viewer"]);
    const failingPool = new pg.Pool({
      connectionString: roleUrl("audit_writer"),
    });
    const engine = engineAnswering(PLAIN);
    const stream = engine.queryRows.bind(engine);
    engine.queryRows = async (...args) => {
      const answer = await stream(...args);
      await failingPool.end();
      return answer;
    };
    const queries = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      catalog,
      authorizer: createAuthorizer(cerbosUrl()),
      engine,
      audit: createAuditLog(failingPool, api),
      limiter: createRateLimiter(api),
      publicBaseUrl: BASE,
    });
    await expect(
      queries.queryDataset(principal, { dataset: "open_sales", aql: "x" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(
      (
        await api.query("select id from query_result where principal_id = $1", [
          principal.id,
        ])
      ).rows,
    ).toEqual([]);
  });

  it("holds no result connection while waiting for the first batch", async () => {
    const entered = Promise.withResolvers<undefined>();
    const engine = engineAnswering(PLAIN);
    engine.queryRows = (_principal, input) =>
      new Promise((_resolve, reject) => {
        input.signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Query canceled", "AbortError"));
          },
          { once: true },
        );
        entered.resolve(undefined);
      });
    const controller = new AbortController();
    const pending = service(engine).queryDataset(
      person(["viewer"]),
      { dataset: "open_sales", aql: "x" },
      { responseSignal: controller.signal },
    );
    const failure = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    try {
      await entered.promise;
      expect(api.totalCount - api.idleCount).toBe(0);
    } finally {
      controller.abort();
      await failure;
    }
  });

  it("carries the hash of the SQL and never the SQL", async () => {
    const asked = await service(engineAnswering(PLAIN)).queryDataset(admin, {
      dataset: "open_sales",
      aql: "x",
    });
    expect(asked.sql_hash).toBe(createHash("sha256").update(SQL).digest("hex"));
    expect(asked).not.toHaveProperty("sql");
    expect(JSON.stringify(asked)).not.toContain("fct_orders");
  });

  it("links to the catalog page that reruns the query", async () => {
    const asked = await service(engineAnswering(PLAIN)).queryDataset(admin, {
      dataset: "open_sales",
      aql: "metrics { net_sales } | by day & 1",
    });
    expect(asked.link).toBe(
      `https://metrics.example.com/catalog/datasets/open_sales?aql=${encodeURIComponent("metrics { net_sales } | by day & 1")}`,
    );
  });

  it("gives a null link past 2048 characters, and a link at 2048", async () => {
    const prefix =
      "https://metrics.example.com/catalog/datasets/open_sales?aql=";
    const exactly = "a".repeat(2048 - prefix.length);
    const at = await service(engineAnswering(PLAIN)).queryDataset(admin, {
      dataset: "open_sales",
      aql: exactly,
    });
    expect(at.link).toHaveLength(2048);
    const over = await service(engineAnswering(PLAIN)).queryDataset(admin, {
      dataset: "open_sales",
      aql: `${exactly}a`,
    });
    expect(over.link).toBeNull();
    // Encoding counts: 700 spaces are 2100 characters of %20.
    const encoded = await service(engineAnswering(PLAIN)).queryDataset(admin, {
      dataset: "open_sales",
      aql: " ".repeat(700),
    });
    expect(encoded.link).toBeNull();
  });

  it("builds the link on the base URL it is given", async () => {
    const asked = await service(
      engineAnswering(PLAIN),
      new URL("http://localhost:3000"),
    ).queryDataset(admin, { dataset: "open_sales", aql: "x" });
    expect(asked.link).toBe(
      "http://localhost:3000/catalog/datasets/open_sales?aql=x",
    );
  });

  describe("the repeated_total warning", () => {
    const warningsOf = async (result: QueryResult) =>
      (
        await service(engineAnswering(result)).queryDataset(admin, {
          dataset: "open_sales",
          aql: "x",
        })
      ).warnings;
    const BY_CHANNEL = [column("channel", false), column("conversion", true)];
    const FIELDS = ["channel", "conversion"];

    it("fires on a total repeated under a varying dimension", async () => {
      const warnings = await warningsOf(
        answerOf(BY_CHANNEL, FIELDS, [
          ["email", "0.03"],
          ["paid", "0.03"],
          ["organic", "0.03"],
        ]),
      );
      expect(warnings).toHaveLength(1);
      const [warning] = warnings;
      expect(warning).toMatchObject({
        code: "repeated_total",
        field: "conversion",
        value: "0.03",
      });
      if (warning?.code !== "repeated_total")
        throw new Error("Expected repeated_total");
      expect(warning.message).toContain("conversion is 0.03 in every row");
      expect(warning.rule).toContain("repeats the fact's total");
      expect(warning.suggestion).toContain("dimension related to the fact");
    });

    it("reads columns by name, not by position", async () => {
      const warnings = await warningsOf(
        answerOf(
          [column("conversion", true), column("channel", false)],
          ["channel", "conversion"],
          [
            ["email", "0.03"],
            ["paid", "0.03"],
          ],
        ),
      );
      expect(
        warnings.map((each) => ("field" in each ? each.field : undefined)),
      ).toEqual(["conversion"]);
    });

    it("warns for each measure that repeats and not for one that varies", async () => {
      const warnings = await warningsOf(
        answerOf(
          [
            column("channel", false),
            column("sessions", true),
            column("orders", true),
            column("rate", true),
          ],
          ["channel", "sessions", "orders", "rate"],
          [
            ["email", "100", "5", "0.05"],
            ["paid", "100", "7", "0.05"],
          ],
        ),
      );
      expect(
        warnings.map((each) => ("field" in each ? each.field : undefined)),
      ).toEqual(["sessions", "rate"]);
    });

    it.each([
      [
        "a real breakdown",
        answerOf(BY_CHANNEL, FIELDS, [
          ["email", "0.03"],
          ["paid", "0.05"],
        ]),
      ],
      ["one row", answerOf(BY_CHANNEL, FIELDS, [["email", "0.03"]])],
      ["no rows", answerOf(BY_CHANNEL, FIELDS, [])],
      [
        "a dimension with one value",
        answerOf(BY_CHANNEL, FIELDS, [
          ["email", "0.03"],
          ["email", "0.03"],
        ]),
      ],
      [
        "no dimension at all",
        answerOf(
          [column("conversion", true)],
          ["conversion"],
          [["0.03"], ["0.03"]],
        ),
      ],
      [
        "a measure that is null in every row",
        answerOf(BY_CHANNEL, FIELDS, [
          ["email", null],
          ["paid", null],
        ]),
      ],
    ])("stays quiet on %s", async (_, result) => {
      expect(await warningsOf(result)).toEqual([]);
    });
  });
});

describe("an AQL that is not well-formed text", () => {
  const admin = person(["admin"]);

  it("is refused before anfra runs, audited, with the fields an agent needs", async () => {
    const query = vi.fn(() => Promise.resolve(answerOf([], [], [])));
    const engine = { ...engineAnswering(answerOf([], [], [])), query };
    const refused = await wire(() =>
      service(engine).queryDataset(admin, {
        dataset: "open_sales",
        aql: "metrics { n } \uD800",
      }),
    );
    expect(query).not.toHaveBeenCalled();
    expect(refused.status).toBe(400);
    const body = JSON.parse(refused.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      error: "invalid_query",
      field: "aql",
      value: null,
    });
    expect(typeof body.rule).toBe("string");
    expect(typeof body.suggestion).toBe("string");
    const { rows } = await migrator.query<{ decision: string; status: string }>(
      "select decision, status from audit_event where principal_id = $1 order by id",
      [admin.id],
    );
    expect(rows).toEqual([
      { decision: "allow", status: "decided" },
      { decision: "deny", status: "invalid_query" },
    ]);
  });

  it("lets a pair through: an emoji is text", async () => {
    const asked = await service(
      engineAnswering(answerOf([], [], [])),
    ).queryDataset(admin, { dataset: "open_sales", aql: "x \u{1F600}" });
    expect(asked.warnings).toEqual([]);
  });
});

describe("codes.ts", () => {
  it("lists every code the sources give a ServiceError", () => {
    const listed = new Set<string>(SERVICE_CODES);
    const root = join(import.meta.dirname, "..");
    const sources = (readdirSync(root, { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts") && !/test\.ts$/.test(file))
      .map((file) => readFileSync(join(root, file), "utf8"));
    const used = sources.flatMap((text) =>
      [
        ...text.matchAll(/new ServiceError\(\s*\d{3},\s*"([a-z_]+)"/g),
        ...text.matchAll(/\brefuse\(\s*"([a-z_]+)"/g),
      ].map((found) => found[1] as string),
    );
    expect(used.length).toBeGreaterThan(20);
    expect(used.filter((code) => !listed.has(code))).toEqual([]);
  });
});

it("a query queue timeout answers 503 unavailable with a retry suggestion", async () => {
  const engine = engineAnswering(answerOf([], [], []));
  engine.queryRows = () => Promise.reject(new AnfraQueueTimeout());
  const response = await wire(() =>
    service(engine).queryDataset(person(["viewer"]), {
      dataset: "open_sales",
      aql: "explore {}",
      limit: 1000,
    }),
  );
  expect(response.status).toBe(503);
  expect(JSON.parse(response.body)).toMatchObject({
    error: "unavailable",
    suggestion: "Retry in a few seconds.",
  });
});

it("an ordinary engine failure keeps answering 502 engine_unavailable", async () => {
  const engine = engineAnswering(answerOf([], [], []));
  engine.queryRows = () =>
    Promise.reject(
      Object.assign(new Error("ordinary engine failure"), {
        status: 503,
        name: "AnfraQueueTimeout",
      }),
    );
  const response = await wire(() =>
    service(engine).queryDataset(person(["viewer"]), {
      dataset: "open_sales",
      aql: "explore {}",
      limit: 1000,
    }),
  );
  expect(response.status).toBe(502);
  expect(JSON.parse(response.body)).toMatchObject({
    error: "engine_unavailable",
  });
});

it.each([
  [422, "query_failed", 400, "engine_query_failed"],
  [422, "query_invalid", 400, "invalid_query"],
  [500, "internal_server_error", 502, "engine_unavailable"],
  [503, "sidecar_unavailable", 502, "engine_unavailable"],
] as const)(
  "anfra's %i %s answers %i %s",
  async (anfraStatus, anfraCode, status, code) => {
    const engine = engineAnswering(answerOf([], [], []));
    engine.queryRows = () =>
      Promise.reject(
        new AnfraError(
          "core.query",
          anfraStatus,
          anfraCode,
          "req_probe",
          undefined,
        ),
      );
    const response = await wire(() =>
      service(engine).queryDataset(person(["viewer"]), {
        dataset: "open_sales",
        aql: "explore {}",
        limit: 1000,
      }),
    );
    expect(response.status).toBe(status);
    const body = JSON.parse(response.body) as Record<string, unknown>;
    expect(body.error).toBe(code);
    if (code === "engine_query_failed")
      expect(body).toEqual({
        error: "engine_query_failed",
        message:
          "The data source failed to run the query; the AQL itself was accepted.",
        field: "dataset",
        value: null,
        rule: "A query runs only against marts the warehouse has built and can read.",
        suggestion:
          "Check the warehouse and the dataset's models with mb ops doctor --json and mb ops run --json, then retry.",
      });
  },
);

it("says the engine is busy, not broken, when a query ran out of memory", async () => {
  const engine = engineAnswering(answerOf([], [], []));
  const message =
    "run query: Out of Memory Error: failed to pin block of size 256.0 KiB (427.8 MiB/428.0 MiB used)";
  engine.queryRows = () =>
    Promise.reject(
      new AnfraError(
        "core.query",
        422,
        "query_failed",
        "req_probe",
        undefined,
        "out_of_memory",
        { fields: { code: "query_failed", message } },
      ),
    );
  const response = await wire(() =>
    service(engine).queryDataset(person(["viewer"]), {
      dataset: "open_sales",
      aql: "explore {}",
      limit: 1000,
    }),
  );
  expect(response.status).toBe(503);
  const body = JSON.parse(response.body) as Record<string, unknown>;
  expect(body).toMatchObject({
    error: "engine_out_of_memory",
    message: "The query engine is too busy right now. Try again in a moment.",
  });
  expect(JSON.stringify(body)).toContain("Out of Memory Error");
});

it("omits child copies of parent keys and dates from engine.show", async () => {
  const fixture = queryFixture();
  try {
    for (const dataset of [
      "ecommerce_sales",
      "ecommerce_customers",
      "ecommerce_inventory",
      "ecommerce_marketing",
      "ecommerce_site",
      "ecommerce_returns",
      "ecommerce_operations",
      "ecommerce_profit",
    ]) {
      const { object } = await fixture.engine.show({ dataset });
      if (object.kind !== "dataset") throw new Error("Expected a dataset");
      const fields = object.models?.flatMap((model) =>
        model.fields.map((field) => field.fqn),
      );
      if (dataset !== "ecommerce_inventory")
        expect(fields).toContain("fct_orders_base__orders.order_created_date");
      if (dataset === "ecommerce_customers")
        expect(fields).toContain(
          "fct_ecommerce_high_level__cohort_months.cohort_month_start_date",
        );
      if (
        [
          "ecommerce_marketing",
          "ecommerce_operations",
          "ecommerce_sales",
          "ecommerce_site",
        ].includes(dataset)
      )
        expect(fields).toContain("fct_orders_base__orders.customer_id");
      for (const name of [
        "fct_orders_base__returns.order_id",
        "fct_orders_base__returns.order_line_id",
        "fct_orders_base__returns.product_id",
        "fct_orders_base__returns.variant_id",
        "fct_orders_base__returns.order_created_date",
        "fct_orders_base__returns.is_sold_item",
        "fct_orders_base__order_costs.order_id",
        "fct_orders_base__order_costs.order_created_date",
        "fct_orders_base__order_costs.is_cancelled_order",
        "fct_service_base__complaints.order_id",
        "fct_ecommerce_high_level__customer_lifetimes.customer_first_order_date",
        "fct_ecommerce_high_level__customer_lifetimes.customer_id",
        "fct_ecommerce_high_level__order_line_profits.order_created_date",
        "fct_ecommerce_high_level__order_line_profits.product_id",
        "fct_ecommerce_high_level__order_line_profits.variant_id",
        "fct_ecommerce_high_level__variant_days.product_id",
        "fct_ecommerce_high_level__variant_days.variant_id",
        "fct_orders_base__customer_months.customer_first_order_date",
        "fct_orders_base__customer_months.customer_id",
        "fct_orders_base__order_lines.is_cancelled_order",
        "fct_orders_base__refund_lines.is_cancelled_order",
        "fct_orders_base__order_lines.customer_id",
        "fct_orders_base__order_lines.order_created_date",
        "fct_orders_base__order_lines.order_id",
        "fct_orders_base__order_lines.product_id",
        "fct_orders_base__order_lines.variant_id",
        "fct_orders_base__order_lines.order_created_timestamp",
        "fct_orders_base__refund_lines.is_sold_item",
        "fct_orders_base__refund_lines.order_created_date",
        "fct_orders_base__refund_lines.order_id",
        "fct_orders_base__refund_lines.order_line_id",
      ])
        expect(fields).not.toContain(name);
    }
  } finally {
    fixture.close();
  }
}, 300_000);

it("warns when real gross profit repeats under return reasons", async () => {
  const fixture = queryFixture();
  try {
    const result = await service(fixture.engine).queryDataset(
      person(["admin"]),
      {
        dataset: "ecommerce_profit",
        aql: "explore { dimensions { c: fct_orders_base__returns.return_reason } measures { total_gross_profit_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
      },
    );
    expect(result.result.records).toHaveLength(6);
    // anfra 0.24.0 describes a bare dataset metric as a measure.
    expect(
      result.columns.find(
        (column) => column.fieldName === "total_gross_profit_excl_vat",
      ),
    ).toMatchObject({ isMeasure: true });
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: "repeated_total",
        field: "total_gross_profit_excl_vat",
        value: "13810.7864",
      }),
    );
  } finally {
    fixture.close();
  }
}, 300_000);

it("warns for shorthand model measures without holding the result transaction", async () => {
  const fixture = queryFixture();
  const principal = person(["admin"]);
  const show = fixture.engine.show.bind(fixture.engine);
  let lookups = 0;
  const signals: (AbortSignal | undefined)[] = [];
  fixture.engine.show = async (target) => {
    signals.push(target.signal);
    lookups++;
    const stored = await api.query(
      "select total_rows from query_result where principal_id = $1",
      [principal.id],
    );
    expect(stored.rows).toEqual([]);
    return show(target);
  };
  try {
    const result = await service(fixture.engine).queryDataset(principal, {
      dataset: "ecommerce_profit",
      aql: "explore { dimensions { c: fct_orders_base__returns.return_reason } measures { fct_orders_base__orders.number_of_orders } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
    });
    expect(lookups).toBe(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    const stored = await api.query(
      "select total_rows from query_result where principal_id = $1",
      [principal.id],
    );
    expect(stored.rows).toEqual([{ total_rows: 6 }]);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: "repeated_total",
        // anfra 0.24.0 names the model apart; the warning names the AQL field.
        field: "fct_orders_base__orders.number_of_orders",
        value: "180",
      }),
    );
  } finally {
    fixture.engine.show = show;
    fixture.close();
  }
}, 300_000);

it("refuses unrelated return and order-cost dimensions with anfra's message, once and audited", async () => {
  // anfra decides which fields join; its classified refusal is not retried.
  const fixture = queryFixture();
  const admin = person(["admin"]);
  const fetched = vi.spyOn(globalThis, "fetch");
  try {
    const response = await wire(() =>
      service(fixture.engine).queryDataset(admin, {
        dataset: "ecommerce_profit",
        aql: "explore { dimensions { fct_orders_base__returns.return_reason, fct_orders_base__order_costs.order_cost_type } measures { total_gross_profit_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
      }),
    );
    expect(response.status).toBe(400);
    expect(response.body).toContain("separately");
    const body = JSON.parse(response.body) as {
      detail?: { message: string };
    };
    expect(body).toMatchObject({ error: "unrelated_dimensions", field: "aql" });
    expect(body.detail?.message).toContain("Relationship not found");
    const queries = fetched.mock.calls.filter(([request]) =>
      new URL(
        request instanceof Request ? request.url : String(request),
      ).pathname.endsWith("/core.query"),
    );
    expect(queries).toHaveLength(1);
    // Decided by Cerbos and audited before anfra was asked.
    const { rows } = await migrator.query<{ decision: string; status: string }>(
      "select decision, status from audit_event where principal_id = $1 order by id",
      [admin.id],
    );
    expect(rows).toEqual([
      { decision: "allow", status: "decided" },
      { decision: "allow", status: "unrelated_dimensions" },
    ]);
  } finally {
    fetched.mockRestore();
    fixture.close();
  }
}, 300_000);

it("cancels a finished data read when the query client disconnects", async () => {
  const fixture = queryFixture();
  const queryRows = fixture.engine.queryRows.bind(fixture.engine);
  const disconnected = new AbortController();
  let forwardedAbort = false;
  fixture.engine.queryRows = async (principal, input, onBatch) => {
    const result = await queryRows(principal, input, onBatch);
    disconnected.abort();
    forwardedAbort = input.signal.aborted;
    return result;
  };
  try {
    await expect(
      service(fixture.engine).queryDataset(
        person(["admin"]),
        {
          dataset: "ecommerce_profit",
          aql: "explore { dimensions { c: fct_orders_base__returns.return_reason } measures { total_gross_profit_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
        },
        { responseSignal: disconnected.signal },
      ),
    ).rejects.toThrow();
    expect(forwardedAbort).toBe(true);
  } finally {
    fixture.engine.queryRows = queryRows;
    fixture.close();
  }
}, 300_000);

it("cancels metadata reads while the real anfra server is unresponsive", async () => {
  const fixture = await pausableFixture();
  const container = fixture.container;
  try {
    execFileSync("docker", ["pause", container]);
    const cancelled = new AbortController();
    const request = fixture.engine.show({
      dataset: "ecommerce_profit",
      signal: cancelled.signal,
    });
    const timer = setTimeout(() => {
      cancelled.abort();
    }, 50);
    try {
      await expect(request).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      clearTimeout(timer);
    }
  } finally {
    execFileSync("docker", ["unpause", container]);
  }
}, 300_000);

it("redacts cross-dataset links in anfra dataset descriptions", async () => {
  const fixture = queryFixture();
  const id = "metric:ecommerce_sales.total_net_sales_excl_vat";
  await migrator.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', $2, $3, array[$3])",
    [id, "total_net_sales_excl_vat", "ecommerce_sales"],
  );
  try {
    const result = JSON.stringify(
      await service(fixture.engine).describeDataset(
        person(["sales_viewer"]),
        "ecommerce_sales",
      ),
    );
    expect(result).not.toContain("/number_of_ordering_customers)");
    expect(result).toContain("another metric");
    expect(result).toContain(
      "(/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat)",
    );
  } finally {
    fixture.close();
    await migrator.query("delete from catalog_node where id = $1", [id]);
  }
}, 300_000);

const scopeInputs = [
  "apps/api/src/services/query.test.ts",
  "apps/api/src/services/query.ts",
  "apps/api/test/test-rotation.ts",
  "templates/ecommerce/semantic/",
];
it(`identifies ignored filters and breakdowns with real metric scopes ${rotationCases(
  ["scopes"],
  1,
  scopeInputs,
)
  .map(([label]) => label)
  .join(", ")}`, async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  const reason = "fct_orders_base__returns.return_reason";
  try {
    const scopes = [
      [
        "ecommerce_profit",
        "total_gross_profit_excl_vat",
        reason,
        "size_too_small",
        true,
      ],
      [
        "ecommerce_profit",
        "total_expected_contribution_before_marketing_excl_vat",
        reason,
        "size_too_small",
        true,
      ],
      [
        "ecommerce_profit",
        "total_gross_profit_excl_vat",
        "fct_orders_base__orders.sales_channel",
        "web",
        false,
      ],
      [
        "ecommerce_returns",
        "return_rate_items",
        reason,
        "size_too_small",
        false,
      ],
      [
        "ecommerce_operations",
        "on_time_delivery_rate",
        "fct_service_base__complaints.complaint_category",
        "late_delivery",
        true,
      ],
    ] as const;
    const selected = new Set(
      rotationCases(
        scopes
          .filter((_, index) => index !== 0 && index !== 2)
          .map((scope) => scope[1]),
        1,
        scopeInputs,
      ).map(([, value]) => value),
    );
    for (const [
      index,
      [dataset, metric, field, value, warned],
    ] of scopes.entries()) {
      expect(
        !(await compiledReach(fixture.engine, dataset, metric, field)),
        `${dataset}.${metric}:${field}`,
      ).toBe(warned);
      if (index !== 0 && index !== 2 && !selected.has(metric)) continue;
      const result = await completedQuery(queries, {
        dataset,
        aql: `explore { measures { ${metric} } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01, ${field} == '${value}' } }`,
      });
      expect(
        result.warnings.some(
          (warning) =>
            warning.code === "filter_not_applied" &&
            warning.field === field &&
            "metric" in warning &&
            warning.metric === metric,
        ),
      ).toBe(warned);
    }
    // A page's figures, asked without a query, get the same answers.
    for (const dataset of new Set(scopes.map(([name]) => name))) {
      const own = scopes.filter(([name]) => name === dataset);
      const missed = await queries.fieldsMissed?.(
        person(["admin"]),
        dataset,
        [...new Set(own.map(([, metric]) => metric))],
        [...new Set(own.map(([, , field]) => field))],
        AbortSignal.timeout(30_000),
      );
      for (const [, metric, field, , warned] of own)
        expect(
          missed?.some(
            (each) => each.metric === metric && each.field === field,
          ),
          `${dataset}.${metric}:${field}`,
        ).toBe(warned);
    }
    const transformed = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: "explore { measures { aliased: total_gross_profit_excl_vat } }",
      input: {
        filters: [
          { field: reason, operator: "is", values: ["size_too_small"] },
        ],
        conditions: [],
        sorts: [],
        dateDrills: [],
      },
    });
    expect(transformed.warnings).toContainEqual(
      expect.objectContaining({
        code: "filter_not_applied",
        field: reason,
        metric: "total_gross_profit_excl_vat",
      }),
    );
    const literal = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: "explore { measures { total_gross_profit_excl_vat } }",
      input: {
        filters: [],
        conditions: [
          { expr: `fct_orders_base__orders.sales_channel == '${reason}'` },
        ],
        sorts: [],
        dateDrills: [],
      },
    });
    expect(literal.warnings).toEqual([]);
    const empty = await completedQuery(queries, {
      dataset: "ecommerce_customers",
      aql: "explore { dimensions { fct_orders_base__orders.order_id } measures { repeat_purchase_rate_within_90_days } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
    });
    expect(empty.result.records).toEqual([]);
    expect(empty.warnings).toEqual([]);
    const nulls = await completedQuery(queries, {
      dataset: "ecommerce_customers",
      aql: "explore { dimensions { fct_orders_base__orders.order_id } measures { number_of_ordering_customers, repeat_purchase_rate_within_90_days } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
    });
    expect(nulls.result.records.length).toBeGreaterThan(0);
    const repeatRate = nulls.result.fields.indexOf(
      "repeat_purchase_rate_within_90_days",
    );
    expect(nulls.result.records.every((row) => row[repeatRate] === null)).toBe(
      true,
    );
    expect(
      nulls.warnings.some(
        (warning) =>
          warning.code === "breakdown_not_applied" &&
          "metric" in warning &&
          warning.metric === "repeat_purchase_rate_within_90_days",
      ),
    ).toBe(false);
    // One rate, whatever day a customer was created: it keeps its value in
    // every row beside other measures, so the reader is told.
    const repeated = await completedQuery(queries, {
      dataset: "ecommerce_customers",
      aql: "explore { dimensions { dim_customers_base__customers.customer_created_date } measures { number_of_ordering_customers, cohort_retention_rate } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
    });
    expect(
      repeated.warnings.some(
        (warning) =>
          warning.code === "breakdown_not_applied" &&
          "metric" in warning &&
          warning.metric === "cohort_retention_rate",
      ),
    ).toBe(true);
    const cohort = await completedQuery(queries, {
      dataset: "ecommerce_customers",
      aql: "explore { dimensions { dim_customers_base__customers.customer_created_date } measures { cohort_net_sales_retention_rate } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }",
    });
    expect(
      cohort.warnings.some(
        (warning) => warning.code === "breakdown_not_applied",
      ),
    ).toBe(false);
    expect(
      cohort.warnings.find((w) => w.code === "warnings_not_checked")
        ?.suggestion,
    ).toContain("dimensionalize");
    const result = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { dimensions { ${reason}, fct_orders_base__orders.sales_channel } measures { total_gross_profit_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }`,
    });
    expect(result.warnings.map((w) => w.code)).toEqual([
      "warnings_not_checked",
    ]);
    expect(
      result.warnings.some((warning) => warning.code === "repeated_total"),
    ).toBe(false);
  } finally {
    fixture.close();
  }
}, 300_000);

it("returns finished answers within the warning budget and completes the relationship read later", async () => {
  const fixture = queryFixture();
  const gate = Promise.withResolvers<undefined>();
  const clock = vi.spyOn(performance, "now");
  const timeout = vi.spyOn(globalThis, "setTimeout");
  const queryRows = fixture.engine.queryRows.bind(fixture.engine);
  // A still clock lets the whole budget show in the timer.
  fixture.engine.queryRows = async (...args) => {
    const result = await queryRows(...args);
    clock.mockReturnValue(0);
    return result;
  };
  // Holds the catalog's relationship read, which warning decisions wait for.
  const pool = new Proxy(api, {
    get(target, property, receiver) {
      if (property !== "query")
        return Reflect.get(target, property, receiver) as unknown;
      return async (text: unknown, values?: unknown[]) => {
        if (typeof text === "string" && text.includes("kind = 'relationship'"))
          await gate.promise;
        return (await target.query(text as string, values)) as unknown;
      };
    },
  });
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(api),
    catalog,
    authorizer: createAuthorizer(cerbosUrl()),
    engine: fixture.engine,
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: BASE,
  });
  const request = {
    dataset: "ecommerce_profit",
    aql: "explore { measures { total_gross_profit_excl_vat } filters { fct_orders_base__returns.return_reason == 'size_too_small' } }",
  };
  try {
    const result = await queries.queryDataset(person(["admin"]), request);
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), 300);
    clock.mockRestore();
    timeout.mockRestore();
    fixture.engine.queryRows = queryRows;
    expect(result.result.records).toHaveLength(1);
    expect(result.warnings.map((warning) => warning.code)).toEqual([
      "warnings_incomplete",
    ]);
    expect(result.warnings[0]?.suggestion).toContain("Repeat");
    gate.resolve(undefined);
    await expect
      .poll(
        async () => {
          const warmed = await queries.queryDataset(person(["admin"]), request);
          return warmed.warnings.map((warning) => warning.code);
        },
        { timeout: 30_000 },
      )
      .toEqual(["filter_not_applied"]);
  } finally {
    gate.resolve(undefined);
    clock.mockRestore();
    timeout.mockRestore();
    fixture.engine.queryRows = queryRows;
    fixture.close();
  }
}, 300_000);

it("does not check multi-field breakdowns with several measures", async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  const reason = "fct_orders_base__returns.return_reason";
  const channel = "fct_orders_base__orders.sales_channel";
  const gross = "total_gross_profit_excl_vat";
  const month =
    "dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01";
  async function query(measures: string, dimensions: string, condition = "") {
    return completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { dimensions { ${dimensions} } measures { ${measures} } filters { ${month}${condition ? ", " + condition : ""} } }`,
    });
  }

  try {
    for (const measures of [
      gross,
      "total_expected_contribution_before_marketing_excl_vat, total_expected_contribution_profit_excl_vat",
      `${gross}, extra: count(fct_orders_base__orders.order_id)`,
    ]) {
      const result = await query(measures, `${reason}, ${channel}`);
      expect(result.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
      if (measures === gross) {
        const row = result.result.records.find(
          (row) => row[0] === "size_too_small" && row[1] === "web",
        );
        expect(Number(row?.[2])).toBeCloseTo(6549.23, 2);
      }
    }
  } finally {
    fixture.close();
  }
}, 300_000);

const REASON = "fct_orders_base__returns.return_reason";
const CHANNEL = "fct_orders_base__orders.sales_channel";
const AUGUST =
  "dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01";

it.each([
  ["alone", REASON + " == VALUE", 13810.7864, 13810.7864, "filter_not_applied"],
  [
    "comma",
    CHANNEL + " == 'web', " + REASON + " == VALUE",
    6549.23,
    6549.23,
    "filter_not_applied",
  ],
  [
    "same-field and",
    REASON + " == VALUE and " + REASON + " != 'other'",
    13810.7864,
    13810.7864,
    "filter_not_applied",
  ],
  [
    "or channel",
    REASON + " == VALUE or " + CHANNEL + " == 'web'",
    6549.23,
    13810.7864,
    "warnings_not_checked",
  ],
  [
    "or date",
    REASON +
      " == VALUE or dim_ecommerce_high_level__dates.calendar_date == @2026-08-04",
    663.976,
    5501.4888,
    "warnings_not_checked",
  ],
  [
    "and channel",
    CHANNEL + " == 'web' and " + REASON + " == VALUE",
    0,
    6549.23,
    "warnings_not_checked",
  ],
] as const)(
  "decides both values of %s",
  async (_name, condition, absent, present, code) => {
    const fixture = queryFixture();
    const queries = service(fixture.engine);
    try {
      for (const [value, total] of [
        ["no_such_reason", absent],
        ["size_too_small", present],
      ] as const) {
        const result = await completedQuery(queries, {
          dataset: "ecommerce_profit",
          aql: `explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST}, ${condition.replace("VALUE", `'${value}'`)} } }`,
        });
        expect(Number(result.result.records[0]?.[0])).toBeCloseTo(total, 3);
        expect(result.warnings.map((w) => w.code)).toEqual([code]);
      }
    } finally {
      fixture.close();
    }
  },
  300_000,
);

const DATASET_NODE =
  "insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs) values ('dataset:ecommerce_profit', 'dataset', 'semantic', 'ecommerce_profit', 'ecommerce_profit', array['ecommerce_profit'], $1) on conflict (id) do update set attrs = excluded.attrs";
const RETURNS_FILTER = {
  dataset: "ecommerce_profit",
  aql: `explore { measures { total_gross_profit_excl_vat } filters { ${REASON} == 'size_too_small' } }`,
};

it("leaves a filter unchecked where it meets a join the catalog leaves out", async () => {
  // The catalog job names a many_to_many join's models on the dataset node
  // and writes no relationship for it, so the walk cannot say it stops there.
  // A catalog without the marker, as an older runner wrote it, is unread.
  const fixture = queryFixture();
  const {
    rows: [seeded],
  } = await migrator.query<{ attrs: Record<string, unknown> }>(
    "delete from catalog_node where id = 'dataset:ecommerce_profit' returning attrs",
  );
  if (!seeded) throw new Error("The seeded catalog has no ecommerce_profit");
  expect(seeded.attrs.uncatalogued_joins).toEqual([]);
  const older = Object.fromEntries(
    Object.entries(seeded.attrs).filter(
      ([key]) => key !== "uncatalogued_joins",
    ),
  );
  const codes = async () =>
    (
      await completedQuery(service(fixture.engine), RETURNS_FILTER)
    ).warnings.map((w) => w.code);
  try {
    expect(await codes()).toEqual(["warnings_not_checked"]);
    for (const [marker, code] of [
      [undefined, "warnings_not_checked"],
      [null, "warnings_not_checked"],
      [[], "filter_not_applied"],
      [
        [["fct_orders_base__order_lines", "fct_orders_base__returns"]],
        "warnings_not_checked",
      ],
      // Even taken both ways, this join leads the filter to no order.
      [[["fct_orders_base__returns", "rates"]], "filter_not_applied"],
    ] as const) {
      await migrator.query(DATASET_NODE, [
        JSON.stringify(
          marker === undefined
            ? older
            : { ...older, uncatalogued_joins: marker },
        ),
      ]);
      expect(await codes()).toEqual([code]);
    }
  } finally {
    await migrator.query(DATASET_NODE, [JSON.stringify(seeded.attrs)]);
    fixture.close();
  }
}, 300_000);

it("sorts a dataset's measures into queries by the joins the catalog holds", async () => {
  const fixture = queryFixture();
  const day = "dim_ecommerce_high_level__dates.calendar_date";
  const daysWith = (field: string) =>
    `count_distinct(${day}) | with_relationships(relationship(${field} > ${day}, true, 'two_way'))`;
  const sold = daysWith("fct_orders_base__order_lines.order_created_date");
  const stocked = daysWith(
    "fct_ecommerce_high_level__variant_days.calendar_date",
  );
  try {
    const groups = await service(fixture.engine).measureGroups?.(
      "ecommerce_inventory",
      AbortSignal.timeout(30_000),
    );
    const brand = "dim_products_base__variants.brand";
    const plain = "inventory_turnover_ratio";
    expect(groups?.([sold, plain, stocked, sold], [day, brand])).toEqual([
      [sold, plain],
      [stocked],
    ]);
    // Without a filter past the days there is nothing to list.
    expect(groups?.([sold, plain, stocked], [day])).toEqual([
      [sold, plain, stocked],
    ]);
    // Nobody can tell where the definitions cannot be read.
    fixture.engine.show = () => Promise.reject(new Error("anfra is away"));
    const unknown = await service(fixture.engine).measureGroups?.(
      "ecommerce_inventory",
      AbortSignal.timeout(30_000),
    );
    expect(unknown?.([sold, plain, sold], [day])).toEqual([[sold], [plain]]);
    // A slow read is no answer: the callers keep the measures together.
    fixture.engine.show = () => new Promise(() => undefined);
    await expect(
      service(fixture.engine).measureGroups?.(
        "ecommerce_inventory",
        AbortSignal.timeout(500),
      ),
    ).rejects.toThrow();
  } finally {
    fixture.close();
  }
}, 300_000);

it("refuses measures one query would answer wrong, and says when it cannot tell", async () => {
  // Two measures that list the days of one channel's orders by different
  // joins (shared-lists.ts). anfra never sees the made up join: the query is
  // refused before it compiles.
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  const day = "dim_ecommerce_high_level__dates.calendar_date";
  const created = `fct_orders_base__orders.order_created_date > ${day}`;
  const placed = `count_distinct(${day}) | with_relationships(relationship(${created}, true, 'two_way'))`;
  const open = `count_distinct(${day}) | with_relationships(relationship(${created}, false), relationship('order_open_on', true))`;
  const ask = (measures: string, filter = "") =>
    completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { ${measures} } ${filter} }`,
    });
  const web = "filters { fct_orders_base__orders.sales_channel == 'web' }";
  const {
    rows: [seeded],
  } = await migrator.query<{ attrs: Record<string, unknown> }>(
    "select attrs from catalog_node where id = 'dataset:ecommerce_profit'",
  );
  if (!seeded) throw new Error("The seeded catalog has no ecommerce_profit");
  const orders = "fct_orders_base__orders";
  const dates = "dim_ecommerce_high_level__dates";
  let dropped: { node: unknown }[] = [];
  try {
    await migrator.query(DATASET_NODE, [
      JSON.stringify({
        ...seeded.attrs,
        uncatalogued_joins: [[dates, orders]],
        uncatalogued_join_states: [
          { name: "order_open_on", models: [orders, dates], active: false },
        ],
      }),
    ]);
    const refused = await ask(`a: ${placed}, b: ${open}`, web).catch(
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({
      code: "measures_not_together",
      status: 400,
    });
    // A page's reader sees the message.
    expect((refused as ServiceError).message).toContain(
      "a and b cannot be shown together yet. Each number is right",
    );
    // The next query to send is in the refusal, word for word.
    const suggestion = (refused as ServiceError).suggestion ?? "";
    expect(suggestion).toContain(`(1) a: ${placed}`);
    expect(suggestion).toContain(`(2) b: ${open}`);
    await expect(ask(`x: (${placed}) + (${open})`, web)).rejects.toMatchObject({
      code: "measure_counts_two_ways",
    });
    // Each on its own runs, and so do two that need no list.
    expect((await ask(`a: ${placed}`, web)).result.records).toHaveLength(1);
    const plain = await ask(
      "total_gross_profit_excl_vat, total_cost_of_goods_sold_excl_vat",
      web,
    );
    expect(plain.warnings).toEqual([]);
    // A join the catalog does not hold: anfra answers, and nobody can say
    // whether the two may stand together.
    ({ rows: dropped } = await migrator.query<{ node: unknown }>(
      "delete from catalog_node where id = $1 returning to_jsonb(catalog_node) as node",
      [
        `relationship:ecommerce_profit/fct_orders_base__order_lines.order_id>${orders}.order_id`,
      ],
    ));
    expect(dropped).toHaveLength(1);
    const lines = `total_gross_profit_excl_vat | with_relationships(fct_orders_base__order_lines.order_id > ${orders}.order_id)`;
    const unsure = await completedQuery(service(fixture.engine), {
      dataset: "ecommerce_profit",
      aql: `explore { measures { a: ${lines}, b: total_cost_of_goods_sold_excl_vat } }`,
    });
    expect(
      unsure.warnings.some(
        ({ code, suggestion }) =>
          code === "warnings_not_checked" && suggestion.includes(lines),
      ),
    ).toBe(true);
  } finally {
    for (const { node } of dropped)
      await migrator.query(
        "insert into catalog_node (id, kind, layer, name, label, description, attrs, dataset, datasets, template, search_text, embedding, embedding_model, embedding_hash, synced_at) select id, kind, layer, name, label, description, attrs, dataset, datasets, template, search_text, embedding, embedding_model, embedding_hash, synced_at from jsonb_populate_record(null::catalog_node, $1::jsonb)",
        [JSON.stringify(node)],
      );
    await migrator.query(DATASET_NODE, [JSON.stringify(seeded.attrs)]);
    fixture.close();
  }
}, 300_000);

describe("a total the breakdown does not split", () => {
  // Ad spend has no order. anfra joins its one total to the first list of
  // orders alone, so an order only a later list holds had none.
  const spend = "total_marketing_spend_excl_vat";
  const efficiency = "acquisition_marketing_efficiency_ratio";
  const cost = "customer_acquisition_cost_excl_vat";
  const variance = `plan_variance_of_${spend}`;
  const four = [spend, efficiency, cost, variance];
  const order = "fct_orders_base__orders.order_id";
  // A month whose orders fit one page, with one that has no net sales.
  const date = "dim_ecommerce_high_level__dates.calendar_date";
  const ask = (measures: readonly string[], by: readonly string[] = [order]) =>
    `explore { dimensions { ${by.map((field, at) => `by${String(at)}: ${field}`).join(", ")} } measures { ${measures.join(", ")} } filters { ${date} | month() == @2026-08-01 } }`;
  /** Each measure's values by its row's breakdowns, without the empty ones. */
  const valuesOf = ({
    columns,
    result: { fields, records },
  }: Pick<QueryResult, "columns" | "result">): Record<
    string,
    Record<string, unknown>
  > => {
    const by = columns.filter(({ isMeasure }) => !isMeasure).length;
    return Object.fromEntries(
      columns
        .filter(({ isMeasure }) => isMeasure)
        .map(({ name }) => [
          name,
          Object.fromEntries(
            records
              .map((row): [string, unknown] => [
                JSON.stringify(row.slice(0, by)),
                row[fields.indexOf(name)],
              ])
              .filter(([, value]) => value !== null),
          ),
        ]),
    );
  };

  it("is there in every order, asked beside others as alone", async () => {
    const fixture = queryFixture();
    const queries = service(fixture.engine);
    const run = (aql: string) =>
      completedQuery(queries, {
        dataset: "ecommerce_marketing",
        aql,
        page_size: 1000,
      });
    try {
      const alone: ReturnType<typeof valuesOf> = {};
      for (const measure of four)
        Object.assign(alone, valuesOf(await run(ask([measure]))));
      // What anfra answers when nothing stops it, so the case stays a real one.
      const wrong = valuesOf(
        await fixture.engine.query(person(["admin"]), {
          dataset: "ecommerce_marketing",
          aql: ask(four),
          answerMaxBytes: 16_000_000,
        }),
      );
      const orders = Object.keys(wrong[variance] ?? {});
      expect(orders.length).toBeGreaterThan(
        Object.keys(wrong[spend] ?? {}).length,
      );
      expect(new Set(Object.values(wrong[variance] ?? {})).size).toBe(2);

      const refused = await run(ask(four)).catch((error: unknown) => error);
      expect(refused).toMatchObject({
        code: "measures_not_together",
        status: 400,
        suggestion: expect.stringContaining(`(3) ${spend}`) as string,
      });
      expect((refused as ServiceError).rule).toContain("does not split");
      // A page asks the queries the refusal names, and joins their rows.
      const asked: string[] = [];
      const whole = await answerApart(ask(four), (aql) => {
        asked.push(aql);
        return run(aql);
      });
      expect(asked).toHaveLength(4);
      expect(whole.columns.map(({ name }) => name)).toEqual(["by0", ...four]);
      const together = valuesOf(whole);
      for (const measure of four)
        for (const [row, value] of Object.entries(together[measure] ?? {}))
          expect([measure, row, value]).toEqual([
            measure,
            row,
            alone[measure]?.[row],
          ]);
      // Every order the answer shows has the total, and no cost is missing.
      expect(Object.keys(together[spend] ?? {})).toHaveLength(
        whole.result.records.length,
      );
      expect(together[cost]).toEqual(alone[cost]);
      expect(together[efficiency]).toEqual(alone[efficiency]);
      expect(Object.keys(together[spend] ?? {})).toEqual(
        expect.arrayContaining(orders),
      );
    } finally {
      fixture.close();
    }
  }, 300_000);

  it("fills a row the total alone does not have", async () => {
    // Orders whose customer's consent nobody knows. The plan lists the values
    // of the customer table, and they are not among them.
    const fixture = queryFixture();
    const queries = service(fixture.engine);
    const plan = "plan_number_of_new_customers";
    const returning = "number_of_returning_customers";
    const run = (aql: string) =>
      completedQuery(queries, {
        dataset: "ecommerce_customers",
        aql,
        page_size: 1000,
      });
    const consent = "dim_customers_base__customers.has_marketing_consent";
    const unknown = JSON.stringify([null]);
    try {
      const alone = valuesOf(await run(ask([plan], [consent])))[plan] ?? {};
      const [total] = new Set(Object.values(alone));
      expect(total).toBeDefined();
      expect(alone).not.toHaveProperty([unknown]);
      const measures = [
        "repeat_purchase_rate_within_90_days",
        "average_365_day_net_sales_per_new_customer_excl_vat",
        plan,
        returning,
      ];
      const asked: string[] = [];
      const together = valuesOf(
        await answerApart(ask(measures, [consent]), (aql) => {
          asked.push(aql);
          return run(aql);
        }),
      );
      expect(asked.length).toBeGreaterThan(1);
      expect(together[returning]).toHaveProperty([unknown]);
      expect(together[plan]).toHaveProperty([unknown], total);
      expect(new Set(Object.values(together[plan] ?? {}))).toEqual(
        new Set([total]),
      );
    } finally {
      fixture.close();
    }
  }, 300_000);

  it.each(["person", "anonymous"] as const)(
    "is asked apart for the %s reader as queries of that reader, each audited",
    async (kind) => {
      const fixture = queryFixture();
      const principal: Principal = { ...person(["viewer"]), kind };
      try {
        const queries = service(fixture.engine);
        const measures = [spend, efficiency, cost];
        const answer = await answerApart(ask(measures), (aql) =>
          queries.queryDataset(principal, {
            dataset: "ecommerce_marketing",
            aql,
            page_size: 1000,
          }),
        );
        expect(answer.result.records.filter((row) => row[1] === null)).toEqual(
          [],
        );
        const { rows } = await migrator.query<{ kind: string; status: string }>(
          "select principal_kind as kind, status from audit_event where principal_id = $1 and action = 'query' and status <> 'decided' order by at",
          [principal.id],
        );
        expect(rows).toEqual(
          ["measures_not_together", ...measures.map(() => "ok")].map(
            (status) => ({ kind, status }),
          ),
        );
      } finally {
        fixture.close();
      }
    },
    300_000,
  );

  it("stands beside measures of one list, and beside other totals, in one query", async () => {
    const fixture = queryFixture();
    const queries = service(fixture.engine);
    try {
      for (const measures of [
        [spend, efficiency],
        [spend, cost],
        [spend, variance],
        [spend, variance, efficiency],
        // The breakdown splits all three.
        [spend, "average_cost_per_click_excl_vat", "click_through_rate"],
      ]) {
        const by =
          measures.length === 3 && measures[1] !== variance
            ? "fct_marketing_base__ad_spend.platform"
            : order;
        const together = await completedQuery(queries, {
          dataset: "ecommerce_marketing",
          aql: ask(measures, [by]),
        });
        expect(together.total_rows).toBeGreaterThan(0);
      }
    } finally {
      fixture.close();
    }
  }, 300_000);

  it("varies by the breakdown that splits it, and no warning says otherwise", async () => {
    const fixture = queryFixture();
    try {
      const answer = await completedQuery(service(fixture.engine), {
        dataset: "ecommerce_marketing",
        aql: `explore { dimensions { ${date} | month(), ${order} } measures { ${spend}, ${efficiency} } filters { ${date} >= @2026-07-01, ${date} <= @2026-08-31 } }`,
        page_size: 1000,
      });
      const values = Object.values(valuesOf(answer)[spend] ?? {});
      expect(values.length).toBeGreaterThan(2);
      expect(new Set(values).size).toBe(2);
      expect(answer.warnings.map(({ code }) => code)).not.toContain(
        "breakdown_not_applied",
      );
    } finally {
      fixture.close();
    }
  }, 300_000);

  it("is told apart from SQL that cannot be read, which the answer says", async () => {
    const sql =
      "select a.x, max(a.y) as m, max(b.y) as n from a full join (select 1 as x, 2 as y) b on a.x = b.x group by 1";
    const answers = engineAnswering(
      answerOf(
        [column("x", false), column("m", true), column("n", true)],
        ["x", "m", "n"],
        [["1", "2", "3"]],
        sql,
      ),
    );
    const answer = await service({
      ...answers,
      compile: () => Promise.resolve({ sql, sql_hash: "hash" }),
      queryRows: async (principal, input, onBatch) => {
        await input.verifyPlan?.(sql);
        return answers.queryRows(principal, input, onBatch);
      },
    }).queryDataset(person(["admin"]), {
      dataset: "open_sales",
      aql: "explore { dimensions { x: a.x } measures { m, n } }",
    });
    expect(
      answer.warnings.filter(
        (warning) =>
          warning.code === "warnings_not_checked" &&
          warning.suggestion.includes("total the breakdown does not split"),
      ),
    ).toHaveLength(1);
  });

  it("is kept where one of two breakdowns splits it", async () => {
    // Spend has a month and no order.
    const fixture = queryFixture();
    const queries = service(fixture.engine);
    const month = `${date} | month()`;
    try {
      await expect(
        completedQuery(queries, {
          dataset: "ecommerce_marketing",
          aql: ask([spend, efficiency, cost], [month, order]),
        }),
      ).rejects.toMatchObject({ code: "measures_not_together" });
    } finally {
      fixture.close();
    }
  }, 300_000);
});

it("reads whether a join the catalog leaves out is on", async () => {
  // Off in the dataset, as the catalog job writes it, the join carries nothing.
  const fixture = queryFixture();
  const models = ["fct_orders_base__returns", "fct_orders_base__order_lines"];
  const mark = (pairs: string[][], states: unknown[]) =>
    migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('uncatalogued_joins', $1::jsonb, 'uncatalogued_join_states', $2::jsonb) where id = 'dataset:ecommerce_profit'",
      [JSON.stringify(pairs), JSON.stringify(states)],
    );
  try {
    for (const [active, code] of [
      [true, "warnings_not_checked"],
      [false, "filter_not_applied"],
    ] as const) {
      await mark([models.toSorted()], [{ name: "in_force", models, active }]);
      expect(
        (
          await completedQuery(service(fixture.engine), RETURNS_FILTER)
        ).warnings.map((w) => w.code),
      ).toEqual([code]);
    }
  } finally {
    await mark([], []);
    fixture.close();
  }
}, 300_000);

it("claims no missed filter where metrics with other joins share a query", async () => {
  // Through a range join, anfra can hand one metric the days a filter chose
  // for the other. Orders reach the contribution and miss its plan.
  const fixture = queryFixture();
  const ACTUAL = "total_expected_contribution_profit_excl_vat";
  const PLAN = "plan_total_expected_contribution_profit_excl_vat";
  const CHANNEL = "fct_orders_base__orders.sales_channel";
  const mark = (pairs: string[][]) =>
    migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('uncatalogued_joins', $1::jsonb) where id = 'dataset:ecommerce_profit'",
      [JSON.stringify(pairs)],
    );
  const missed = async (...metrics: string[]) => {
    const queries = service(fixture.engine);
    const { warnings } = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { ${metrics.join(", ")} } filters { ${CHANNEL} == 'web' } }`,
    });
    const page = await queries.fieldsMissed?.(
      person(["admin"]),
      "ecommerce_profit",
      metrics,
      [CHANNEL],
      AbortSignal.timeout(30_000),
    );
    return {
      query: warnings.flatMap((each) =>
        each.code === "filter_not_applied" ? [each.metric] : [],
      ),
      unchecked: warnings.some((each) => each.code === "warnings_not_checked"),
      page: page?.map((each) => each.metric),
    };
  };
  const claimed = { query: [PLAN], unchecked: false, page: [PLAN] };
  try {
    expect(await missed(ACTUAL, PLAN)).toEqual(claimed);
    await mark([["rates", "tariffs"]]);
    expect(await missed(ACTUAL, PLAN)).toEqual({
      query: [],
      unchecked: true,
      page: [],
    });
    expect(await missed(PLAN)).toEqual(claimed);
  } finally {
    await mark([]);
    fixture.close();
  }
}, 300_000);

it("claims no missed filter where a metric lists rows beside a breakdown", async () => {
  // The metric finds the latest month first. anfra finds it together with the
  // breakdown's values, through whatever connects them.
  const fixture = queryFixture();
  const dataset = "ecommerce_customers";
  const ACTIVE = "number_of_active_customers";
  const CHANNEL = "fct_orders_base__orders.sales_channel";
  try {
    const queries = service(fixture.engine);
    const codes = async (by: string) =>
      (
        await completedQuery(queries, {
          dataset,
          aql: `explore { ${by} measures { ${ACTIVE} } filters { ${CHANNEL} == 'web' } }`,
        })
      ).warnings.map(({ code }) => code);
    expect(await codes("")).toContain("filter_not_applied");
    const beside = await codes(
      "dimensions { dim_customers_base__customers.customer_country_code }",
    );
    expect(beside).toContain("warnings_not_checked");
    expect(beside).not.toContain("filter_not_applied");
    // A page does not say how its blocks split a figure.
    const page = await queries.fieldsMissed?.(
      person(["admin"]),
      dataset,
      [ACTIVE],
      [CHANNEL],
      AbortSignal.timeout(30_000),
    );
    expect(page).toEqual([]);
  } finally {
    fixture.close();
  }
}, 300_000);

it("names what misses a metric over rows beside a month filter", async () => {
  // Found by the warning oracle: nearly every query has a month filter, and a
  // share still repeats under a breakdown that does not split it.
  const fixture = queryFixture();
  const STOCK = "latest_total_stock_value_at_cost_excl_vat";
  const ORDERED = "fct_orders_base__order_lines.sales_channel";
  const SHARE = "share_of_total_net_sales_excl_vat";
  const SERIES = "fct_planning_base__daily_targets.series";
  try {
    const queries = service(fixture.engine);
    const warnings = async (dataset: string, aql: string) =>
      (await completedQuery(queries, { dataset, aql })).warnings;
    const stock = await warnings(
      "ecommerce_inventory",
      `explore { measures { ${STOCK} } filters { ${AUGUST}, ${ORDERED} == 'web' } }`,
    );
    expect(stock).toContainEqual(
      expect.objectContaining({
        code: "filter_not_applied",
        field: ORDERED,
        metric: STOCK,
      }),
    );
    const share = await warnings(
      "ecommerce_sales",
      `explore { dimensions { ${SERIES} } measures { ${SHARE} } filters { ${AUGUST} } }`,
    );
    expect(share).toContainEqual(
      expect.objectContaining({
        code: "breakdown_not_applied",
        field: SERIES,
        metric: SHARE,
      }),
    );
  } finally {
    fixture.close();
  }
}, 300_000);

it("reads relationships again once a later catalog sync passes", async () => {
  // A read taken before the post-deploy catalog job holds only for its sync.
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  const syncs: string[] = [];
  const passed = async () => {
    const { rows } = await migrator.query<{ id: string }>(
      "insert into catalog_sync (git_sha, status, finished_at) values ('3b5aa24', 'passed', now()) returning id",
    );
    syncs.push(...rows.map((r) => r.id));
  };
  const marker = (pairs: string[][]) =>
    migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('uncatalogued_joins', $1::jsonb) where id = 'dataset:ecommerce_profit'",
      [JSON.stringify(pairs)],
    );
  const codes = async () =>
    (await completedQuery(queries, RETURNS_FILTER)).warnings.map((w) => w.code);
  try {
    await passed();
    expect(await codes()).toEqual(["filter_not_applied"]);
    await marker([
      ["fct_orders_base__order_lines", "fct_orders_base__returns"],
    ]);
    // Within one sync the cached read stands.
    expect(await codes()).toEqual(["filter_not_applied"]);
    await passed();
    const [unchecked, ...rest] = (await completedQuery(queries, RETURNS_FILTER))
      .warnings;
    expect(rest).toEqual([]);
    expect(unchecked?.code).toBe("warnings_not_checked");
    // The join is named apart from the definitions the api cannot read.
    expect(unchecked?.suggestion).toContain(
      "(such as keep_grains, dimensionalize or of_all of a whole model), a field that could reach a metric only through a many-to-many join,",
    );
  } finally {
    await marker([]);
    await migrator.query(
      "delete from catalog_sync where id = any($1::uuid[])",
      [syncs],
    );
    fixture.close();
  }
}, 300_000);

it("settles local OR partners and scope overrides within ten tries", async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  try {
    for (const aql of [
      `dimension fct_orders_base__orders.local_channel = fct_orders_base__orders.sales_channel; explore { measures { total_gross_profit_excl_vat } filters { ${REASON} == 'no_such_reason' or fct_orders_base__orders.local_channel == 'web' } }`,
      `explore { measures { x: total_gross_profit_excl_vat | with_relationships(fct_orders_base__order_lines.order_id > fct_orders_base__orders.order_id) } filters { ${REASON} == 'size_too_small' } }`,
      `explore { measures { x: total_gross_profit_excl_vat | of_all(${REASON}) } filters { ${REASON} == 'size_too_small' } }`,
    ]) {
      let settled = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        const answer = await queries.queryDataset(person(["admin"]), {
          dataset: "ecommerce_profit",
          aql,
        });
        if (answer.warnings.some((w) => w.code === "warnings_incomplete"))
          continue;
        expect(answer.warnings.map((w) => w.code)).toEqual([
          "warnings_not_checked",
        ]);
        expect(answer.warnings[0]?.suggestion).toContain(
          "Repeating will not help",
        );
        settled = true;
        break;
      }
      expect(settled).toBe(true);
    }
  } finally {
    fixture.close();
  }
}, 300_000);

it.each([false, true])(
  "answers an over-cap valid query with a terminal warning (empty: %s)",
  async (empty) => {
    const fixture = queryFixture();
    const queries = service(fixture.engine);
    try {
      const answer = await queries.queryDataset(person(["admin"]), {
        dataset: "ecommerce_profit",
        aql:
          " ".repeat(65536) +
          (empty
            ? "explore { dimensions { fct_orders_base__orders.order_id } filters { fct_orders_base__orders.order_id == 'no_such_order' } }"
            : "explore { measures { total_gross_profit_excl_vat } }"),
      });
      expect(answer.result.records).toHaveLength(empty ? 0 : 1);
      expect(answer.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
      expect(answer.warnings[0]?.suggestion).toMatch(
        /too long.*Repeating will not help/s,
      );
    } finally {
      fixture.close();
    }
  },
  300_000,
);

it("keeps silent on a filter that reaches the metric directly", async () => {
  const fixture = queryFixture();
  try {
    const result = await completedQuery(service(fixture.engine), {
      dataset: "ecommerce_profit",
      aql: `explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST}, ${CHANNEL} == 'web' or ${CHANNEL} == 'store' } }`,
    });
    expect(result.warnings).toEqual([]);
  } finally {
    fixture.close();
  }
}, 300_000);

it("decides a pair whatever the literal, without compiling", async () => {
  const fixture = queryFixture();
  const compile = fixture.engine.compile.bind(fixture.engine);
  const predicates: string[] = [];
  fixture.engine.compile = (input) => {
    predicates.push(input.aql);
    return compile(input);
  };
  try {
    const queries = service(fixture.engine);
    for (const value of ["size_too_small", "no_such_reason"]) {
      const answer = await completedQuery(queries, {
        dataset: "ecommerce_profit",
        aql: `explore { measures { total_gross_profit_excl_vat } filters { ${REASON} == '${value}' } }`,
      });
      expect(answer.warnings).toContainEqual(
        expect.objectContaining({ code: "filter_not_applied", field: REASON }),
      );
    }
    expect(predicates).toEqual([]);
    const ignored = "fct_orders_base__returns.return_status";
    const both = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { total_gross_profit_excl_vat } filters { ${REASON} == 'no_such_reason' , ${ignored} == 'no_such_status' } }`,
    });
    expect(both.warnings.map((w) => w.code)).toEqual([
      "filter_not_applied",
      "filter_not_applied",
    ]);
    expect(predicates).toEqual([]);
    const peers = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { total_gross_profit_excl_vat } filters { ${REASON} == 'no_such_reason' , ${CHANNEL} == 'web' } }`,
    });
    expect(peers.warnings).toContainEqual(
      expect.objectContaining({ code: "filter_not_applied", field: REASON }),
    );
    expect(predicates).toEqual([]);
    await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { total_gross_profit_excl_vat } filters { ${REASON} == 'size_too_small' , ${CHANNEL} == 'store' } }`,
    });
    expect(predicates).toEqual([]);
  } finally {
    fixture.close();
  }
}, 300_000);

it("warns on a customer month field with no second compile counter to normalize", async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  const metric = "number_of_returning_customers";
  try {
    const aql = `explore { measures { ${metric} } filters { ${AUGUST}`;
    const baseline = await completedQuery(queries, {
      dataset: "ecommerce_customers",
      aql: aql + " } }",
    });
    const filtered = await completedQuery(queries, {
      dataset: "ecommerce_customers",
      aql:
        aql +
        ", fct_orders_base__customer_months.month_start_date == @2026-08-01 } }",
    });
    expect(filtered.result.records).toEqual(baseline.result.records);
    expect(filtered.warnings).toContainEqual(
      expect.objectContaining({
        code: "filter_not_applied",
        field: "fct_orders_base__customer_months.month_start_date",
        metric,
      }),
    );
  } finally {
    fixture.close();
  }
}, 300_000);

describe("a filter that reaches a metric across a fan-out", () => {
  const DATES = "dim_ecommerce_high_level__dates";
  const COHORTS = "fct_ecommerce_high_level__acquisition_cohorts";
  // The catalog seeded in beforeAll holds the template's relationships.
  it("names the cohort relationship and leaves a direct date filter quiet", async () => {
    const fixture = queryFixture();
    try {
      const queries = service(fixture.engine);
      for (const filter of [
        `${DATES}.calendar_date == @2026-08-15`,
        `${DATES}.calendar_date == @2026-08-20`,
        `${DATES}.calendar_date | month() == @2026-08-01`,
      ]) {
        const answer = await completedQuery(queries, {
          dataset: "ecommerce_customers",
          aql: `explore { measures { cohort_retention_rate } filters { ${filter} } }`,
        });
        expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(0.61, 12);
        expect(answer.warnings).toEqual([
          expect.objectContaining({
            code: "filter_applied_through_relationship",
            field: `${DATES}.calendar_date`,
            metric: "cohort_retention_rate",
            relationship: `${DATES}.calendar_month_start_date > ${COHORTS}.cohort_month_start_date`,
          }),
        ]);
      }
      const direct = await completedQuery(queries, {
        dataset: "ecommerce_profit",
        aql: `explore { measures { total_gross_profit_excl_vat } filters { ${DATES}.calendar_date == @2026-08-15 } }`,
      });
      expect(direct.warnings).toEqual([]);
    } finally {
      fixture.close();
    }
  }, 300_000);
});

it("says plainly which queries are not checked, and that repeating will not help", async () => {
  const fixture = queryFixture();
  try {
    const queries = service(fixture.engine);
    for (const measure of [
      "x: total_gross_profit_excl_vat * 1",
      `x: total_gross_profit_excl_vat | of_all(${REASON})`,
      `total_gross_profit_excl_vat, x: total_gross_profit_excl_vat | of_all(${REASON})`,
      "x: total_gross_profit_excl_vat | with_relationships(fct_orders_base__order_lines.order_id > fct_orders_base__orders.order_id)",
      "fct_orders_base__order_lines.total_net_sales_excl_vat",
    ]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const answer = await queries.queryDataset(person(["admin"]), {
          dataset: "ecommerce_profit",
          aql: `explore { measures { ${measure} } filters { ${REASON} == 'size_too_small' } }`,
        });
        expect(answer.warnings.map((w) => w.code)).toEqual([
          "warnings_not_checked",
        ]);
        expect(answer.warnings[0]?.suggestion).toContain(
          "Repeating will not help",
        );
      }
    }
    const expression = await queries.queryDataset(person(["admin"]), {
      dataset: "ecommerce_profit",
      aql: `explore { measures { x: total_gross_profit_excl_vat * 1 } filters { ${AUGUST}, ${REASON} == 'size_too_small' } }`,
    });
    expect(Number(expression.result.records[0]?.[0])).toBeCloseTo(
      13810.7864,
      3,
    );
    expect(expression.warnings[0]?.suggestion).toContain("Ad hoc expressions");
  } finally {
    fixture.close();
  }
}, 300_000);

it("does not check a transformed date and reason breakdown", async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  try {
    const answer = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { dimensions { dim_ecommerce_high_level__dates.calendar_date | month(), ${REASON} } measures { total_gross_profit_excl_vat } filters { ${AUGUST} } }`,
    });
    expect(answer.result.records.length).toBeGreaterThan(0);
    expect(
      answer.warnings
        .filter((w) => w.code !== "repeated_total")
        .map((w) => w.code),
    ).toEqual(["warnings_not_checked"]);
  } finally {
    fixture.close();
  }
}, 240_000);

it("does not claim certainty for clauses combining distinct fields", async () => {
  const fixture = queryFixture();
  const compile = fixture.engine.compile.bind(fixture.engine);
  let calls = 0;
  fixture.engine.compile = (input) => {
    calls++;
    return compile(input);
  };
  const queries = service(fixture.engine);
  try {
    for (const [expression, expected] of [
      [
        `case(when: ${CHANNEL} == 'web' or ${CHANNEL} == 'store', then: ${REASON} == VALUE, else: false)`,
        9208.746,
      ],
      [
        `case(when: ${CHANNEL} == 'web', then: ${REASON} == VALUE, else: false)`,
        6549.23,
      ],
      [`concat(${CHANNEL}, ${REASON}) == 'webVALUE'`, 6549.23],
    ] as const) {
      for (const reason of ["no_such_reason", "size_too_small"]) {
        const condition = expression.includes("concat")
          ? expression.replace("VALUE", reason)
          : expression.replace("VALUE", `'${reason}'`);
        const answer = await completedQuery(queries, {
          dataset: "ecommerce_profit",
          aql: `explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST}, ${condition} } }`,
        });
        expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(
          reason === "no_such_reason" ? 0 : expected,
          3,
        );
        expect(answer.warnings.map((w) => w.code)).toEqual([
          "warnings_not_checked",
        ]);
      }
    }
    const answer = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST}, ${REASON} == ${CHANNEL} } }`,
    });
    expect(Number(answer.result.records[0]?.[0])).toBe(0);
    expect(calls).toBe(0);
    expect(answer.warnings.map((w) => w.code)).toEqual([
      "warnings_not_checked",
    ]);
  } finally {
    fixture.close();
  }
}, 300_000);

it("refuses local shadowing before catalog warning decisions", async () => {
  const fixture = queryFixture();
  try {
    for (const declaration of [
      `dimension ${CHANNEL} = 'web';`,
      "metric total_gross_profit_excl_vat = 1;",
    ])
      await expect(
        fixture.engine.compile({
          dataset: "ecommerce_profit",
          aql: `${declaration} explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST} } }`,
        }),
      ).rejects.toMatchObject({ status: 422 });
  } finally {
    fixture.close();
  }
}, 300_000);

it("caches every uncompileable field as terminal after its first refusal", async () => {
  const fixture = queryFixture();
  const compile = fixture.engine.compile.bind(fixture.engine);
  let calls = 0;
  fixture.engine.compile = (input) => {
    calls++;
    return compile(input);
  };
  const queries = service(fixture.engine);
  try {
    for (const [index, gap] of [
      " . ",
      "\n.",
      " // c\n.",
      ".",
      "\n . ",
    ].entries()) {
      const local = `fct_orders_base__orders.local_channel_${String(index)}`;
      const aql = `dimension fct_orders_base__orders${gap}local_channel_${String(index)} = ${CHANNEL}; explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST}, ${local} == 'web' } }`;
      let settled = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        const answer = await queries.queryDataset(person(["admin"]), {
          dataset: "ecommerce_profit",
          aql,
        });
        expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(6549.23, 3);
        if (answer.warnings.some((w) => w.code === "warnings_incomplete"))
          continue;
        expect(answer.warnings.map((w) => w.code)).toEqual([
          "warnings_not_checked",
        ]);
        const before = calls;
        await queries.queryDataset(person(["admin"]), {
          dataset: "ecommerce_profit",
          aql,
        });
        expect(calls).toBe(before);
        settled = true;
        break;
      }
      expect(settled).toBe(true);
    }
  } finally {
    fixture.close();
  }
}, 300_000);

it("does not check a valid filter whose trailing backslash hides later fields", async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  try {
    const answer = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST}, ${CHANNEL} == 'web\\', ${REASON} != null } }`,
    });
    expect(answer.warnings.map((w) => w.code)).toEqual([
      "warnings_not_checked",
    ]);
    expect(answer.warnings[0]?.suggestion).toContain("Repeating will not help");
  } finally {
    fixture.close();
  }
}, 300_000);

it("keeps calls whole across argument commas", () => {
  const plan = warningPlan(
    `explore { filters { case(when: ${CHANNEL} == 'web' or ${CHANNEL} == 'store', then: ${REASON} == 'size_too_small', else: false) } }`,
  );
  expect(plan.unchecked).toBeDefined();
});

it("settles a query wider than the refused-decision cache", async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  try {
    const { object } = await fixture.engine.show({
      dataset: "ecommerce_profit",
    });
    if (object.kind !== "dataset" || !object.metrics)
      throw new Error("Missing profit metrics");
    const measures = object.metrics.map((m) => m.name);
    const fields = Array.from(
      { length: 16 },
      (_, i) => `fct_orders_base__orders.local_${String(i)}`,
    );
    expect(measures.length * fields.length).toBeGreaterThan(256);
    const aql =
      fields.map((field) => `dimension ${field} = ${CHANNEL};`).join("\n") +
      `explore { measures { ${measures.join(", ")} } filters { ${AUGUST}, ${fields.map((field) => `(${field} == null or ${field} != null)`).join(", ")} } }`;
    const baseline = await fixture.engine.query(person(["admin"]), {
      dataset: "ecommerce_profit",
      aql,
      answerMaxBytes: 1024 * 1024,
    });
    let settled = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      const answer = await queries.queryDataset(person(["admin"]), {
        dataset: "ecommerce_profit",
        aql,
      });
      expect(answer.result.records).toHaveLength(1);
      expect(answer.result.fields).toEqual(baseline.result.fields);
      answer.result.records[0]?.forEach((cell, index) => {
        const expected = baseline.result.records[0]?.[index];
        if (expected === null) expect(cell).toBeNull();
        else expect(Number(cell)).toBeCloseTo(Number(expected), 6);
      });
      if (answer.warnings.some((w) => w.code === "warnings_incomplete")) {
        await new Promise((resolve) => setTimeout(resolve, 1050));
        continue;
      }
      expect(answer.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
      settled = true;
      break;
    }
    expect(settled).toBe(true);
  } finally {
    fixture.close();
  }
}, 300_000);

it.each([
  ["total_gross_profit_excl_vat", `${CHANNEL} == 'web\\', ${REASON} != null`],
  [`x: total_gross_profit_excl_vat | of_all(${REASON})`, `${CHANNEL} == 'web'`],
])(
  "keeps terminal plan warnings on an empty answer: %s / %s",
  async (measure, condition) => {
    const fixture = queryFixture();
    const queries = service(fixture.engine);
    try {
      const answer = await queries.queryDataset(person(["admin"]), {
        dataset: "ecommerce_profit",
        aql: `explore { dimensions { fct_orders_base__orders.order_id } measures { ${measure} } filters { ${AUGUST}, fct_orders_base__orders.order_id == 'no_such_order', ${condition} } }`,
      });
      expect(answer.result.records).toEqual([]);
      expect(answer.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
    } finally {
      fixture.close();
    }
  },
  300_000,
);

describe("fail-closed filter shapes", () => {
  const M = "total_gross_profit_excl_vat";
  const AUG = AUGUST;
  const Q = (body: string, extra = "") =>
    `explore { ${extra} measures { ${M} } filters { ${AUG}, ${body} } }`;
  const shapes = z
    .array(
      z.object({
        name: z.string(),
        aql: z.string(),
        dataset: z.string(),
        value: z.string().nullable(),
        error: z.string().nullable(),
        codes: z.array(z.string()),
      }),
    )
    .parse(
      JSON.parse(
        readFileSync(
          new URL("../../../../stack/e2e/warning_shapes.json", import.meta.url),
          "utf8",
        ),
      ),
    );
  let fixture: ReturnType<typeof queryFixture>;
  let queries: ReturnType<typeof service>;
  beforeAll(() => {
    fixture = queryFixture();
    queries = service(fixture.engine);
  }, 240_000);
  afterAll(() => {
    fixture.close();
  });
  it.each(shapes)(
    "classifies $name without a false warning",
    async ({ aql, dataset, error, codes, value }) => {
      const request = { dataset, aql };
      if (error) {
        const [status, code] = error.split(" ");
        await expect(
          queries.queryDataset(person(["admin"]), request),
        ).rejects.toMatchObject({ status: Number(status), code });
        return;
      }
      if (aql.includes("size_too_small")) {
        const opposite = await completedQuery(queries, {
          ...request,
          aql: aql.replaceAll("size_too_small", "no_such_reason"),
        });
        expect(opposite.warnings.map((w) => w.code).sort()).toEqual(
          codes.toSorted(),
        );
      }
      const answer = await completedQuery(queries, request);
      expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(
        Number(value),
        5,
      );
      expect(answer.warnings.map((w) => w.code).sort()).toEqual(
        codes.toSorted(),
      );
    },
    240_000,
  );
  it.each([" ", "\n", " // c\n"])(
    "does not guess a field across %s before its dot",
    async (space) => {
      const answer = await completedQuery(queries, {
        dataset: "ecommerce_profit",
        aql: Q(
          `fct_orders_base__returns${space}.return_reason == 'size_too_small'`,
        ),
      });
      expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(13810.7864, 5);
      expect(answer.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
    },
  );
});

it("decides warnings when every compile fails", async () => {
  const fixture = queryFixture();
  let calls = 0;
  fixture.engine.compile = () => {
    calls++;
    return Promise.reject(new Error("compile failure"));
  };
  const queries = service(fixture.engine);
  try {
    const answer = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { total_gross_profit_excl_vat } filters { ${AUGUST}, ${REASON} == 'size_too_small' } }`,
    });
    expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(13810.7864, 5);
    expect(answer.warnings).toEqual([
      expect.objectContaining({ code: "filter_not_applied", field: REASON }),
    ]);
    expect(calls).toBe(0);
  } finally {
    fixture.close();
  }
}, 240_000);

it.each([
  "unclassified == fct_orders_base__returns.return_reason",
  "concat(unclassified, fct_orders_base__returns.return_reason) == 'x'",
  "fct_orders_base__returns.return_reason == 'x' or unclassified == 'web'",
  ".fct_orders_base__returns.return_reason == null",
])("does not guess unclassified filter text: %s", (condition) => {
  expect(
    warningPlan(`explore { filters { ${condition} } }`).unchecked,
  ).toBeDefined();
});

it("checks an or filter on one field, and reports one over several as not checked", () => {
  const plain = { field: CHANNEL, operator: "is", values: ["web"] };
  const plan = (...fields: string[]) =>
    warningPlan("explore { measures { m } }", {
      filters: [
        { or: fields.map((field) => ({ filters: [{ ...plain, field }] })) },
      ],
      conditions: [],
      sorts: [],
      dateDrills: [],
    });
  expect(plan(CHANNEL, CHANNEL)).toMatchObject({
    filters: new Set([CHANNEL]),
    unchecked: undefined,
  });
  expect(plan(CHANNEL, REASON)).toMatchObject({
    filters: new Set([CHANNEL, REASON]),
    unchecked: expect.stringContaining("could not be proved") as string,
  });
});

it("does not assume a field-free bracketed clause is checked", () => {
  expect(warningPlan("explore { filters { (true) } }").unchecked).toBeDefined();
});

describe("isolated warning decisions", () => {
  let fixture: ReturnType<typeof queryFixture>;
  let queries: ReturnType<typeof service>;
  const gross = "total_gross_profit_excl_vat";
  const date = "fct_orders_base__returns.return_requested_date";
  beforeAll(() => {
    fixture = queryFixture();
    queries = service(fixture.engine);
  }, 240_000);
  afterAll(() => {
    fixture.close();
  });
  it.each([
    [`${CHANNEL} == 'web' and ${REASON} is VALUE`, "null", "not null"],
    [
      `${CHANNEL} == 'web' and fct_orders_base__returns.returned_quantity > VALUE`,
      "1000",
      "0",
    ],
    [`${CHANNEL} == 'web' and ${date} >= VALUE`, "@2099-01-01", "@2000-01-01"],
    [
      `${CHANNEL} == 'web' and VALUE == ${REASON}`,
      "'no_such_reason'",
      "'size_too_small'",
    ],
    [
      `${CHANNEL} == 'web' and ${REASON} == VALUE == true`,
      "'no_such_reason'",
      "'size_too_small'",
    ],
  ])(
    "does not check either value in %s",
    async (condition, absent, present) => {
      for (const [value, total] of [
        [absent, 0],
        [present, 6549.23],
      ] as const) {
        const answer = await completedQuery(queries, {
          dataset: "ecommerce_profit",
          aql: `explore { measures { ${gross} } filters { ${AUGUST}, ${condition.replace("VALUE", value)} } }`,
        });
        expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(total, 4);
        expect(answer.warnings.map((w) => w.code)).toEqual([
          "warnings_not_checked",
        ]);
      }
    },
  );
  it("does not check explore relationship overrides", async () => {
    for (const [value, total] of [
      ["no_such_reason", 0],
      ["size_too_small", 1066.9974],
    ] as const) {
      const answer = await completedQuery(queries, {
        dataset: "ecommerce_profit",
        aql: `explore { measures { ${gross} } filters { ${AUGUST}, ${REASON} == '${value}' } relationships { fct_orders_base__returns.order_id - fct_orders_base__orders.order_id } }`,
      });
      expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(total, 4);
      expect(answer.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
    }
  });
  it("does not check structured aggregate filters", async () => {
    for (const [value, total] of [
      ["1000000", 0],
      ["0", 13810.7864],
    ] as const) {
      const answer = await completedQuery(queries, {
        dataset: "ecommerce_profit",
        aql: `explore { measures { ${gross} } filters { ${AUGUST} } }`,
        input: {
          conditions: [],
          sorts: [],
          dateDrills: [],
          filters: [
            {
              field: REASON,
              operator: "greater_than",
              values: [value],
              aggregation: "count",
            },
          ],
        },
      });
      expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(total, 4);
      expect(answer.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
    }
  });
  it("does not mistake an expression alias for the governed metric", async () => {
    // The 8 November additive null handling decision in docs/decisions/anfra.md
    // accepts zero for an ad hoc empty sum + 0 under anfra 0.18.0.
    for (const [value, total] of [
      ["no_such_reason", 0],
      ["size_too_small", 60.02],
    ] as const) {
      const answer = await completedQuery(queries, {
        dataset: "ecommerce_profit",
        aql: `explore { measures { ${gross}: total_return_costs_excl_vat + 0 } filters { ${AUGUST}, ${REASON} == '${value}' } }`,
      });
      expect(answer.result.records[0]?.[0]).not.toBeNull();
      expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(total, 4);
      expect(answer.warnings.map((w) => w.code)).toEqual([
        "warnings_not_checked",
      ]);
    }
  });
  it("does not check multiple explores", async () => {
    const answer = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { ${gross} } filters { ${AUGUST}, ${CHANNEL} == 'web' } }; explore { measures { ${gross} } filters { ${AUGUST} } }`,
    });
    expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(13810.7864, 4);
    expect(answer.warnings.map((w) => w.code)).toEqual([
      "warnings_not_checked",
    ]);
  });
  it.each([
    `${REASON} like '%small'`,
    `${REASON} ilike '%small'`,
    `${REASON} not like '%small'`,
    `${date} matches @2026-08`,
    `${date} matches @2026-08-01 - 2026-08-31`,
  ])("checks supported one-field syntax: %s", async (condition) => {
    const answer = await completedQuery(queries, {
      dataset: "ecommerce_profit",
      aql: `explore { measures { ${gross} } filters { ${AUGUST}, ${condition} } }`,
    });
    expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(13810.7864, 4);
    expect(answer.warnings.map((w) => w.code)).toEqual(["filter_not_applied"]);
  });
  it("checks a single breakdown followed by a trailing comma", () => {
    expect(
      warningPlan(`explore { dimensions { ${REASON}, } }`).unchecked,
    ).toBeUndefined();
  });
});

it("marks an empty catalog read as not checked", async () => {
  const fixture = queryFixture();
  const queries = service(fixture.engine);
  const { rows } = await migrator.query(
    "delete from catalog_node where kind in ('dimension', 'relationship') returning *",
  );
  try {
    const answer = await completedQuery(queries, {
      dataset: "ecommerce_customers",
      aql: "explore { measures { cohort_retention_rate } filters { dim_ecommerce_high_level__dates.calendar_date == @2026-08-15 } }",
    });
    expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(0.61, 12);
    expect(answer.warnings.map((w) => w.code)).toEqual([
      "warnings_not_checked",
    ]);
  } finally {
    await migrator.query(
      "insert into catalog_node (id, kind, layer, name, label, description, attrs, dataset, datasets, template, search_text, embedding, embedding_model, embedding_hash, synced_at) select id, kind, layer, name, label, description, attrs, dataset, datasets, template, search_text, embedding, embedding_model, embedding_hash, synced_at from jsonb_populate_recordset(null::catalog_node, $1::jsonb)",
      [JSON.stringify(rows)],
    );
    fixture.close();
  }
}, 240_000);
