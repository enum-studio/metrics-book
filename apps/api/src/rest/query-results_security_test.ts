import { DEFAULT_UI } from "../services/ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import { serve } from "@hono/node-server";
import pg from "pg";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  build,
  signIn,
  from,
  pool,
  migrator,
} from "../../test/service-account.js";
import { roleUrl, cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createSemanticEngine } from "../semantic/engine.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const built = build([]);
const dataset = `stored_${randomUUID().replaceAll("-", "")}`;
const columns = [
  {
    name: "amount",
    fieldName: "amount",
    label: "Amount",
    adhoc: false,
    isMeasure: true,
    semantic_type: "number",
  },
  {
    name: "day",
    fieldName: "day",
    label: "Day",
    adhoc: false,
    isMeasure: false,
    semantic_type: "date",
  },
  {
    name: "label",
    fieldName: "label",
    label: "Label",
    adhoc: false,
    isMeasure: false,
    semantic_type: "text",
  },
];
const cells = [
  ["10.123456789012345678", "2026-02-01", 'a,"b\r\nc'],
  ["2", "2026-01-02", "Z"],
  [null, "2026-01-01", "æ"],
];
const calls: string[] = [];
let broken = false,
  revoked = false;
const upstream = createServer((request, response) => {
  calls.push(String(request.url));
  if (request.url === "/api/core.show") {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        object: {
          kind: "dataset",
          fqn: dataset,
          name: dataset,
          metrics: [
            {
              fqn: `${dataset}.amount`,
              name: "amount",
              role: "metric",
              type: "number",
              hidden: false,
            },
          ],
        },
        diagnostics: [],
      }),
    );
    return;
  }
  response.setHeader("content-type", "application/x-ndjson");
  const events = [
    { type: "compiled", sql: "select stored" },
    { type: "header", columns, fields: columns.map((column) => column.name) },
    { type: "rows", records: cells.slice(0, 1) },
    ...(broken
      ? [{ type: "end", status: "failed" }]
      : [
          { type: "rows", records: cells.slice(1) },
          {
            type: "summary",
            has_more: false,
            timings: { steps: [], end_ms: 1 },
          },
          { type: "end", status: "succeeded" },
        ]),
  ];
  response.end(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
});
let app: ReturnType<typeof createApp>;
let cookie: string, otherCookie: string;
beforeAll(async () => {
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (address === null || typeof address === "string")
    throw new Error("no listening port");
  cookie = await signIn(built, ["viewer"]);
  otherCookie = await signIn(built, ["viewer"]);
  app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    queries: createQueryService({
      ui: DEFAULT_UI,
      pool,
      results: createQueryResultStore(pool),
      catalog: {
        names: () => [dataset],
        attributes: () =>
          Promise.resolve(
            datasetAttributes(revoked ? ["domain:finance"] : ["domain:sales"]),
          ),
      },
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, pool),
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      engine: createSemanticEngine({
        weekStarts: "monday",
        anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
        timeoutMs: 30000,
      }),
      publicBaseUrl: new URL(BASE),
    }),
  });
});
afterAll(async () => {
  await migrator.query("delete from query_result where dataset = $1", [
    dataset,
  ]);
  await migrator.query("delete from audit_event where dataset = $1", [dataset]);
  await auditPool.end();
  upstream.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    upstream.close((error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
});
const page = z.object({
  result_id: z.string(),
  total_rows: z.number(),
  next_cursor: z.string().nullable(),
  result: z.object({
    records: z.array(z.array(z.union([z.string(), z.boolean(), z.null()]))),
  }),
});
const get = (path: string, credential = cookie) =>
  from(app, `/api/v1/query-results/${path}`, {
    headers: { cookie: credential },
  });
const run = (input: Record<string, unknown> = {}) =>
  from(app, "/api/v1/query", {
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ dataset, aql: "x", page_size: 1, ...input }),
  });

it("rate limits missing and owned result probes equally before lookup", async () => {
  const stored = page.parse(await (await run()).json());
  const { rows } = await migrator.query<{ principal_id: string }>(
    "select principal_id from query_result where id = $1",
    [stored.result_id],
  );
  const principal = rows[0]?.principal_id;
  const ids = [stored.result_id, randomUUID()];
  await migrator.query(
    "update query_rate set count = 1000 where principal_id = $1",
    [principal],
  );
  try {
    for (const id of ids)
      for (const suffix of ["", ".csv"]) {
        const response = await get(`${id}${suffix}`);
        expect(response.status).toBe(429);
        expect(await response.json()).toMatchObject({ error: "rate_limited" });
      }
    expect(
      (
        await migrator.query(
          "select count from query_rate where principal_id = $1",
          [principal],
        )
      ).rows,
    ).toEqual([{ count: 1004 }]);
    expect(
      (
        await migrator.query(
          "select count(*)::int as count from audit_event where resource_id = any($1::text[]) and status = 'rate_limited'",
          [ids],
        )
      ).rows,
    ).toEqual([{ count: 4 }]);
  } finally {
    await migrator.query("delete from query_rate where principal_id = $1", [
      principal,
    ]);
  }
});

it("runs once, pages every typed sort without anfra, and downloads the stored CSV bytes", async () => {
  const expected = calls.includes("/api/core.show")
    ? ["/api/core.query"]
    : ["/api/core.show", "/api/core.query"];
  const before = calls.length;
  const response = await run();
  expect(response.status).toBe(200);
  expect(calls.slice(before)).toEqual(expected);
  const first = page.parse(await response.json());
  expect(first.result.records).toEqual(cells.slice(0, 1));
  expect(first.total_rows).toBe(3);
  expect(first.next_cursor).toEqual(expect.any(String));
  for (const [sort, expected] of [
    ["amount:asc", [cells[1], cells[0], cells[2]]],
    ["day:asc", [...cells].reverse()],
    ["label:asc", [cells[1], cells[0], cells[2]]],
  ] as const) {
    const rows: unknown[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({
        page_size: "1",
        sort,
        ...(cursor === null ? {} : { cursor }),
      });
      const response = await get(`${first.result_id}?${query.toString()}`);
      expect(response.status).toBe(200);
      const result = page.parse(await response.json());
      rows.push(...result.result.records);
      cursor = result.next_cursor;
    } while (cursor !== null);
    expect(rows).toEqual(expected);
  }
  const csv = await get(`${first.result_id}.csv`);
  expect(csv.status).toBe(200);
  expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  expect(csv.headers.get("content-disposition")).toContain("attachment");
  expect(csv.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await csv.text()).toBe(
    'amount,day,label\r\n10.123456789012345678,2026-02-01,"a,""b\r\nc"\r\n2,2026-01-02,Z\r\n,2026-01-01,æ\r\n',
  );
  expect(calls.slice(before)).toEqual(expected);
  const audits = await migrator.query<{
    action: string;
    rows: number;
    bytes: string;
  }>(
    "select action, rows, bytes from audit_event where resource_id = $1 and status = 'ok' order by id",
    [first.result_id],
  );
  expect(
    audits.rows.filter((row) => row.action === "read_query_result"),
  ).toHaveLength(9);
  expect(audits.rows.at(-1)).toMatchObject({
    action: "download_query_result",
    rows: 3,
    bytes: String(
      Buffer.byteLength(
        'amount,day,label\r\n10.123456789012345678,2026-02-01,"a,""b\r\nc"\r\n2,2026-01-02,Z\r\n,2026-01-01,æ\r\n',
      ),
    ),
  });
});

it("lets a viewer with no other role download a CSV through query access", async () => {
  const stored = page.parse(await (await run()).json());
  const csv = await get(`${stored.result_id}.csv`);

  expect(csv.status).toBe(200);
  expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  expect(await csv.text()).toContain("amount,day,label\r\n");
});

it("checks credentials and ownership before rows, reauthorizes revoked grants and audits refusals", async () => {
  const stored = page.parse(await (await run()).json());
  for (const suffix of ["", ".csv"]) {
    expect((await get(`${stored.result_id}${suffix}`, "")).status).toBe(401);
    const hidden = await get(`${stored.result_id}${suffix}`, otherCookie);
    const missing = await get(`${randomUUID()}${suffix}`, otherCookie);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe(await missing.text());
    const ownership = await migrator.query(
      "select decision, status, dataset from audit_event where resource_id = $1 order by id desc limit 1",
      [stored.result_id],
    );
    expect(ownership.rows).toEqual([
      { decision: "deny", status: "not_found", dataset: null },
    ]);
    revoked = true;
    try {
      const refused = await get(`${stored.result_id}${suffix}`);
      expect(refused.status).toBe(404);
      expect(await refused.json()).toMatchObject({ error: "not_found" });
    } finally {
      revoked = false;
    }
    const rows = await migrator.query(
      "select decision, status from audit_event where resource_id = $1 order by id",
      [stored.result_id],
    );
    expect(rows.rows).toContainEqual({ decision: "deny", status: "not_found" });
  }
});

it("rolls back every stored row when anfra fails after a batch", async () => {
  const before = await migrator.query(
    "select count(*)::int as count from query_result_row",
  );
  broken = true;
  try {
    expect((await run()).status).toBe(502);
  } finally {
    broken = false;
  }
  expect(
    (
      await migrator.query(
        "select count(*)::int as count from query_result_row",
      )
    ).rows,
  ).toEqual(before.rows);
  expect(pool.totalCount - pool.idleCount).toBe(0);
});

it("sorts the first POST page and binds its cursor to that sort", async () => {
  const expected = calls.includes("/api/core.show")
    ? ["/api/core.query"]
    : ["/api/core.show", "/api/core.query"];
  const before = calls.length;
  const response = await run({ sort: "amount:asc" });
  expect(response.status).toBe(200);
  expect(calls.slice(before)).toEqual(expected);
  const first = page.parse(await response.json());
  expect(first.result.records).toEqual([cells[1]]);
  const cursor = encodeURIComponent(String(first.next_cursor));
  const next = await get(
    `${first.result_id}?cursor=${cursor}&page_size=1&sort=amount:asc`,
  );
  expect(page.parse(await next.json()).result.records).toEqual([cells[0]]);
  const mismatched = await get(
    `${first.result_id}?cursor=${cursor}&sort=day:asc`,
  );
  expect(mismatched.status).toBe(400);
  expect(await mismatched.json()).toMatchObject({ error: "invalid_cursor" });
  expect(calls.slice(before)).toEqual(expected);
});

it("refuses an oversized page with a passing page_size and no successful serve audit", async () => {
  const originals = cells.map((row) => [...row]);
  const column = columns.find((column) => column.name === "label");
  if (!column) throw new Error("missing label column");
  const label = column.label;
  try {
    column.label = "x".repeat(2500000);
    for (const row of cells) row[2] = "x".repeat(600000);
    const stored = page.parse(await (await run()).json());
    const oversized = await get(`${stored.result_id}?page_size=3`);
    expect(oversized.status).toBe(400);
    const refusal = z
      .object({ error: z.literal("answer_over_share"), suggestion: z.string() })
      .parse(await oversized.json());
    expect(refusal.suggestion).toContain("page_size");
    const served = await migrator.query(
      "select status from audit_event where resource_id = $1 and action = 'read_query_result' and status = 'ok'",
      [stored.result_id],
    );
    expect(served.rows).toEqual([]);
    const retry = await get(`${stored.result_id}?page_size=1`);
    expect(retry.status).toBe(200);
    expect(page.parse(await retry.json()).result.records).toHaveLength(1);
  } finally {
    column.label = label;
    cells.splice(0, cells.length, ...originals);
  }
});

it("limits CSV streams per owner and releases admission even before a first pull", async () => {
  const stored = page.parse(await (await run()).json());
  const first = await get(`${stored.result_id}.csv`);
  const second = await get(`${stored.result_id}.csv`);
  try {
    const refused = await get(`${stored.result_id}.csv`);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(await refused.json()).toMatchObject({ error: "busy" });
  } finally {
    await first.body?.cancel();
    await second.body?.cancel();
  }
  const retry = await get(`${stored.result_id}.csv`);
  expect(retry.status).toBe(200);
  await retry.body?.cancel();
});

it("reauthorizes before any row read and records each missing id refusal", async () => {
  const stored = page.parse(await (await run()).json());
  const locker = await migrator.connect();
  revoked = true;
  try {
    await locker.query("begin");
    await locker.query("lock table query_result_row in access exclusive mode");
    for (const suffix of ["", ".csv"]) {
      const response = await get(`${stored.result_id}${suffix}`);
      expect(response.status).toBe(404);
      const id = randomUUID();
      expect((await get(`${id}${suffix}`)).status).toBe(404);
      const audit = await migrator.query(
        "select action, decision, status from audit_event where resource_id = $1",
        [id],
      );
      expect(audit.rows).toEqual([
        {
          action: suffix ? "download_query_result" : "read_query_result",
          decision: "deny",
          status: "not_found",
        },
      ]);
    }
  } finally {
    revoked = false;
    await locker.query("rollback");
    locker.release();
  }
}, 5000);

it("refuses a stored page with a non-midnight semantic date", async () => {
  const stored = page.parse(await (await run()).json());
  await migrator.query(
    "update query_result_row set cells = jsonb_set(cells, '{1}', to_jsonb($2::text)) where result_id = $1",
    [stored.result_id, "2026-09-01T00:00:01Z"],
  );
  const response = await get(stored.result_id);
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ error: "engine_unavailable" });
});

it("refuses a tampered CSV before headers with the page's error and audit", async () => {
  const stored = page.parse(await (await run()).json());
  await migrator.query(
    "update query_result_row set cells = jsonb_set(cells, '{1}', to_jsonb($2::text)) where result_id = $1",
    [stored.result_id, "2026-09-01T00:00:01Z"],
  );
  for (const suffix of ["", ".csv"]) {
    const response = await get(`${stored.result_id}${suffix}`);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: "engine_unavailable",
    });
  }
  const audit = await migrator.query(
    "select status, rows, bytes from audit_event where resource_id = $1 and action = 'download_query_result'",
    [stored.result_id],
  );
  expect(audit.rows).toEqual([
    { status: "engine_unavailable", rows: 0, bytes: "0" },
  ]);
  const retry = await get(`${stored.result_id}.csv`);
  expect(retry.status).toBe(502);
});

it("aborts a CSV download when a later batch is tampered", async () => {
  const originals = [...cells];
  try {
    cells.splice(
      0,
      cells.length,
      ...Array.from({ length: 501 }, () => ["1", "2026-01-01", "verified"]),
    );
    const stored = page.parse(await (await run()).json());
    await migrator.query(
      "update query_result_row set cells = jsonb_set(cells, '{1}', to_jsonb($2::text)) where result_id = $1 and ordinal = 500",
      [stored.result_id, "2026-09-01T00:00:01Z"],
    );
    const response = await get(`${stored.result_id}.csv`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/csv; charset=utf-8",
    );
    const body = response.body;
    if (!body) throw new Error("Missing CSV body");
    const reader = body.getReader();
    const chunks: string[] = [];
    let cleanEnd = false;
    await expect(async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            cleanEnd = true;
            return;
          }
          chunks.push(
            new TextDecoder().decode(
              z.instanceof(Uint8Array).parse(chunk.value),
            ),
          );
        }
      } finally {
        reader.releaseLock();
      }
    }).rejects.toThrow("stored CSV.result.records[500][1]");
    expect(cleanEnd).toBe(false);
    expect(chunks).toEqual([
      "amount,day,label\r\n",
      "1,2026-01-01,verified\r\n".repeat(500),
    ]);
    const audit = await migrator.query(
      "select status, rows, bytes from audit_event where resource_id = $1 and action = 'download_query_result'",
      [stored.result_id],
    );
    expect(audit.rows).toEqual([
      {
        status: "interrupted",
        rows: 500,
        bytes: String(Buffer.byteLength(chunks.join(""))),
      },
    ]);
  } finally {
    cells.splice(0, cells.length, ...originals);
  }
});

it("aborts a tampered CSV over HTTP without a final chunk or internal error text", async () => {
  const originals = [...cells];
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected a TCP address");
    cells.splice(
      0,
      cells.length,
      ...Array.from({ length: 501 }, () => ["1", "2026-01-01", "verified"]),
    );
    const stored = page.parse(await (await run()).json());
    await migrator.query(
      "update query_result_row set cells = jsonb_set(cells, '{1}', to_jsonb($2::text)) where result_id = $1 and ordinal = 500",
      [stored.result_id, "2026-09-01T00:00:01Z"],
    );
    const path = `/api/v1/query-results/${stored.result_id}.csv`;
    const response = await fetch(
      `http://127.0.0.1:${String(address.port)}${path}`,
      {
        headers: { cookie, host: "localhost:3000" },
        signal: AbortSignal.timeout(10_000),
      },
    );
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(address.port, "127.0.0.1");
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET") reject(error);
      });
      socket.once("close", () => {
        resolve(Buffer.concat(chunks).toString());
      });
      socket.setTimeout(10_000, () =>
        socket.destroy(new Error("CSV connection did not close")),
      );
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: localhost:3000\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
      );
    });
    expect(raw).toContain("HTTP/1.1 200");
    expect(raw.toLowerCase()).toContain("transfer-encoding: chunked\r\n");
    expect(raw).toContain("amount,day,label\r\n");
    expect(raw.match(/1,2026-01-01,verified\r\n/g)).toHaveLength(500);
    expect(raw).not.toContain("0\r\n\r\n");
    expect(raw).not.toContain("stored CSV");
    expect(raw).not.toContain("Error:");
  } finally {
    cells.splice(0, cells.length, ...originals);
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});
