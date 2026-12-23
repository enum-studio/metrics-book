import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createLogger } from "../log.js";
import type { Principal } from "../access/principal.js";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import {
  AnswerTooLarge,
  createAnfraSender,
  createAnfraStreamSender,
  anfraProcesses,
  createSemanticEngine,
  type SemanticEngine,
} from "./engine.js";

// The engine against the real anfra image, serving the template's dev build
// as templates/ecommerce/semantic/scripts/dev_anfra.py does. Every case only
// reads, so the file uses its Vitest worker's warm anfra.

const SALES = `explore {
  measures { total_net_sales_excl_vat }
  dimensions { order_month: dim_ecommerce_high_level__dates.calendar_date | month() }
}`;

let fixture: AnfraFixture | undefined;
let engine: SemanticEngine;
const requests: Request[] = [];
const fetch = globalThis.fetch;
const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
  if (input instanceof Request) requests.push(input.clone());
  return fetch(input, init);
});

beforeAll(async () => {
  fixture = await warmAnfraFixture();
  engine = fixture.engine;
}, 300_000);

afterAll(() => {
  spy.mockRestore();
});

const principal: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};

test("cart abandonment is missing when there are no carts", async () => {
  for (const filter of [
    "dim_ecommerce_high_level__dates.calendar_date == @2026-08-01, " +
      "dim_ecommerce_high_level__dates.calendar_date == @2026-08-02",
    "fct_web_analytics_base__daily_sessions.channel == 'no_such_channel'",
    "fct_web_analytics_base__daily_sessions.sessions_with_add_to_cart == 0",
  ]) {
    const result = await engine.query(principal, {
      dataset: "ecommerce_site",
      aql: `explore { measures { cart_abandonment_rate } filters { ${filter} } }`,
      answerMaxBytes: 8 * 1024 * 1024,
    });
    expect(result.result.records).toEqual([[null]]);
  }
});

test("queryRows counts column metadata against the same byte cap as rows", async () => {
  let label = "column label";
  let cell = "1";
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/x-ndjson");
    response.end(
      [
        { type: "compiled", sql: "select 1" },
        {
          type: "header",
          fields: ["amount"],
          columns: [
            {
              name: "amount",
              fieldName: "amount",
              label,
              adhoc: false,
              isMeasure: true,
              semantic_type: "number",
            },
          ],
        },
        { type: "rows", records: [[cell]] },
        { type: "summary", has_more: false, timings: { steps: [], end_ms: 1 } },
        { type: "end", status: "succeeded" },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no listening port");
  const engine = createSemanticEngine({
    weekStarts: "monday",
    anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
    timeoutMs: 30000,
  });
  const input = {
    dataset: "sales",
    aql: "x",
    limit: 10,
    signal: new AbortController().signal,
    maxBytes: 4096,
  };
  try {
    const answer = await engine.queryRows(principal, input, async () => {});
    expect(answer.queryColumns[0]?.label).toBe(label);
    label = "x".repeat(8192);
    await expect(
      engine.queryRows(principal, input, () =>
        Promise.reject(new Error("oversized metadata reached the sink")),
      ),
    ).rejects.toBeInstanceOf(AnswerTooLarge);
    label = "column label";
    cell = "x".repeat(8192);
    await expect(
      engine.queryRows(principal, input, () =>
        Promise.reject(new Error("oversized row reached the sink")),
      ),
    ).rejects.toBeInstanceOf(AnswerTooLarge);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});

test("show answers the dataset as types.ts describes it", async () => {
  const shown = await engine.show({ dataset: "ecommerce_sales" });
  expect(shown.object.kind).toBe("dataset");
  const metrics =
    shown.object.kind === "dataset" ? shown.object.metrics : undefined;
  expect(metrics?.map((metric) => metric.name)).toContain(
    "total_net_sales_excl_vat",
  );
});

test("query answers rows as types.ts describes them, within the row limit", async () => {
  const capped = await engine.query(principal, {
    answerMaxBytes: 8 * 1024 * 1024,
    dataset: "ecommerce_sales",
    aql: SALES,
    limit: 2,
  });
  expect(capped.result.records).toHaveLength(2);
  expect(capped.has_more).toBe(true);

  const months = await engine.query(principal, {
    answerMaxBytes: 8 * 1024 * 1024,
    dataset: "ecommerce_sales",
    aql: SALES,
    limit: 1000,
  });
  expect(months.result.fields).toEqual([
    "order_month",
    "total_net_sales_excl_vat",
  ]);
  const september = months.result.records.find(
    ([month]) => month === "2026-09-01T00:00:00Z",
  );
  expect(Number(september?.[1]).toFixed(2)).toBe("24984.96");
});

test("compile answers the SQL and its hash", async () => {
  const compiled = await engine.compile({
    dataset: "ecommerce_sales",
    aql: SALES,
  });
  expect(compiled.sql).toContain("fct_orders_base__order_lines");
  expect(compiled.sql_hash).toBe(
    createHash("sha256").update(compiled.sql).digest("hex"),
  );
});

test("a 50,000-row limit streams all 37 sales months in one run", async () => {
  requests.length = 0;
  const months = await engine.query(principal, {
    answerMaxBytes: 8 * 1024 * 1024,
    dataset: "ecommerce_sales",
    aql: SALES,
    limit: 50000,
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers.get("accept")).toBe("application/x-ndjson");
  expect(await requests[0]?.json()).toEqual({
    dataset: "ecommerce_sales",
    query: SALES,
    lang: "aql",
    input: { weekStartDay: "monday", timezone: "Etc/UTC" },
  });
  expect(months.result.records).toHaveLength(37);
  expect(months.has_more).toBe(false);
});

test("a 10,000-row limit sends no page to real anfra", async () => {
  requests.length = 0;
  await engine.query(principal, {
    answerMaxBytes: 8 * 1024 * 1024,
    dataset: "ecommerce_sales",
    aql: SALES,
    limit: 10000,
  });
  expect(requests).toHaveLength(1);
  expect(await requests[0]?.json()).toEqual({
    dataset: "ecommerce_sales",
    query: SALES,
    lang: "aql",
    page_size: 10000,
    input: { weekStartDay: "monday", timezone: "Etc/UTC" },
  });
});

test("a single run returns exactly 10,001 order lines and signals more", async () => {
  requests.length = 0;
  const answer = await engine.query(principal, {
    answerMaxBytes: 8 * 1024 * 1024,
    dataset: "ecommerce_sales",
    aql: "explore { dimensions { fct_orders_base__order_lines.order_line_id } }",
    limit: 10001,
  });
  expect(answer.result.records).toHaveLength(10001);
  expect(answer.has_more).toBe(true);
  expect(new Set(answer.result.records.map(([id]) => id)).size).toBe(10001);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers.get("accept")).toBe("application/x-ndjson");
});

test("runs anfra with the stack's container hardening", () => {
  if (fixture === undefined) throw new Error("anfra fixture did not start");
  const running = fixture.inspect();
  expect(running.user).toBe("1000:1000");
  expect(running.readOnlyRootfs).toBe(true);
  expect(running.droppedCapabilities).toContain("ALL");
  expect(running.securityOptions).toContain("no-new-privileges:true");
  expect(running.memoryBytes).toBe(2 * 1024 * 1024 * 1024);
  expect(running.nanoCpus).toBe(2_000_000_000);
  expect(running.tmpfs).toEqual(
    expect.arrayContaining(["/tmp", "/home/anfra/.anfra"]),
  );
});

test.each([2, 1000])(
  "queryRows streams real anfra at limit %s with typed columns",
  async (limit) => {
    requests.length = 0;
    const rows: (string | boolean | null)[][] = [];
    const answer = await engine.queryRows(
      principal,
      {
        dataset: "ecommerce_sales",
        aql: SALES,
        limit,
        signal: new AbortController().signal,
        maxBytes: 256 * 1024 * 1024,
      },
      (batch) => {
        rows.push(...batch);
        return Promise.resolve();
      },
    );
    expect(rows).toHaveLength(limit === 2 ? 2 : 37);
    expect(answer.has_more).toBe(limit === 2);
    expect(answer.columns).toEqual([
      { name: "order_month", type: "date" },
      { name: "total_net_sales_excl_vat", type: "number" },
    ]);
    expect(answer.fields).toEqual(["order_month", "total_net_sales_excl_vat"]);
    expect(answer.queryColumns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "total_net_sales_excl_vat",
          fieldName: "total_net_sales_excl_vat",
          // anfra 0.24.0 describes a bare dataset metric as a measure.
          isMeasure: true,
        }),
      ]),
    );
    expect(rows[0]?.every((cell) => typeof cell === "string")).toBe(true);
    expect(answer.sql).toContain("fct_orders_base__order_lines");
    expect(answer.timings.end_ms).toBeGreaterThanOrEqual(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get("accept")).toBe("application/x-ndjson");
    expect(await requests[0]?.json()).toEqual({
      dataset: "ecommerce_sales",
      query: SALES,
      lang: "aql",
      input: { weekStartDay: "monday", timezone: "Etc/UTC" },
    });
  },
);

test("the project week start reaches execution, compilation and CSV batches", async () => {
  if (fixture === undefined) throw new Error("missing anfra fixture");
  const configured = createSemanticEngine({
    anfraUrl: fixture.url,
    timeoutMs: 30000,
    weekStarts: "sunday",
  });
  const input = {
    dataset: "ecommerce_sales",
    aql: SALES,
    answerMaxBytes: 8 * 1024 * 1024,
  };
  requests.length = 0;
  const page = await configured.query(principal, input);
  await configured.compile(input);
  const rows: (string | boolean | null)[][] = [];
  await configured.queryRows(
    principal,
    {
      ...input,
      limit: 50000,
      signal: new AbortController().signal,
      maxBytes: 8 * 1024 * 1024,
    },
    (batch) => {
      rows.push(...batch);
      return Promise.resolve();
    },
  );
  expect(requests).toHaveLength(3);
  for (const request of requests)
    expect(await request.json()).toMatchObject({
      input: { weekStartDay: "sunday" },
    });
  expect(rows.sort()).toEqual(page.result.records.sort());
  expect(rows.some(([month]) => month === "2026-09-01T00:00:00Z")).toBe(true);
});

let retryClock = Date.now();
const RELATIONSHIP =
  'compile AQL for dataset "ecommerce_customers": rpc aql.compile_to_sql error -32603: Relationship not found. Cannot resolve relationship between selected fields ';
const TYPECHECK =
  'compile AQL for dataset "ecommerce_sales": rpc aql.compile_to_sql error -32603: AQL typecheck failed';
// A sidecar that died answers no JSON-RPC error: the engine failed, not the AQL.
const SIDECAR_EOF =
  'compile AQL for dataset "ecommerce_sales": rpc aql.compile_to_sql: EOF';

const OUT_OF_MEMORY =
  "run query: Out of Memory Error: failed to pin block of size 256.0 KiB (427.8 MiB/428.0 MiB used)";
const SCRATCH_FULL =
  "run query: Out of Memory Error: failed to offload data block of size 256.0 KiB (4.7 MiB/5.0 MiB used).\nThis limit was set by the 'max_temp_directory_size' setting.";
const QUOTED_OUT_OF_MEMORY =
  "run query: Invalid Input Error: run query: Out of Memory Error: x";

test.each([
  ["/core.query", 500, "internal_server_error", 200, 2],
  ["/core.query", 503, "sidecar_unavailable", 200, 2],
  ["/core.query", 500, "internal_server_error", 500, 2],
  ["/core.query", 422, "query_failed", 200, 1],
  ["/core.query", 400, "query_invalid", 200, 1],
  ["/core.query", 500, "other_error", 200, 1],
  ["/core.query.compile", 500, "internal_server_error", 200, 2],
  ["/core.query.compile", 503, "sidecar_unavailable", 200, 2],
  ["/core.query", 500, "internal_server_error", 0, 2],
  // anfra 0.24.0's own messages: a refusal it classifies is never retried,
  // a sidecar that failed without refusing the AQL keeps its retry.
  ["/core.query.compile", 500, "internal_server_error", 200, 1, RELATIONSHIP],
  ["/core.query", 500, "internal_server_error", 200, 1, RELATIONSHIP],
  ["/core.query.compile", 500, "internal_server_error", 200, 1, TYPECHECK],
  ["/core.query", 500, "internal_server_error", 200, 1, TYPECHECK],
  ["/core.query.compile", 500, "internal_server_error", 200, 2, SIDECAR_EOF],
  ["/core.query", 503, "sidecar_unavailable", 200, 2, SIDECAR_EOF],
  // Out of memory, and no other process to try (anfra-processes_security_test.ts).
  ["/core.query", 422, "query_failed", 200, 1, OUT_OF_MEMORY],
  // A stored value that holds the same words is no such refusal.
  ["/core.query", 422, "query_failed", 200, 1, QUOTED_OUT_OF_MEMORY],
  // A full scratch disk is full again on the next try.
  ["/core.query", 422, "query_failed", 200, 1, SCRATCH_FULL],
] as const)(
  "%s retries only one sidecar blip (%s %s, then %s, %s calls)",
  async (operation, status, code, secondStatus, count, message?: string) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue((retryClock += 10000));
    // The test owns the deadline: a loaded machine can never make a real
    // answer late, and the held second answer times out when released.
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    const held = Promise.withResolvers<undefined>();
    const logs: string[] = [];
    const received: { url: string | undefined; body: string }[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        received.push({ url: request.url, body });
        const attempt = received.length;
        if (attempt === 2 && secondStatus === 0) {
          held.resolve(undefined);
          return;
        }
        response.writeHead(attempt === 1 ? status : secondStatus);
        response.end(
          JSON.stringify(
            attempt === 2 && secondStatus === 200
              ? { sql: "select 1" }
              : {
                  error: {
                    code,
                    request_id: `attempt_${String(attempt)}`,
                    ...(message !== undefined && { message }),
                  },
                },
          ),
        );
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No test port");
    const send = createAnfraSender({
      anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
      weekStarts: "monday",
      timeoutMs: 500,
      logger: createLogger("warn", (line) => logs.push(line)),
    });
    try {
      const answer = send(operation, {
        dataset: "sales",
        query: `${operation}_${String(status)}_${code}_${String(secondStatus)}`,
        lang: "aql",
        ...(operation === "/core.query" ? { page_size: 1 } : {}),
      });
      if (secondStatus === 0) {
        await held.promise;
        deadline.abort(new DOMException("timed out", "TimeoutError"));
        await expect(answer).rejects.toThrow("within 500 ms");
        expect(timeout).toHaveBeenCalledExactlyOnceWith(500);
      } else if (count === 2 && secondStatus === 200) {
        await expect(answer).resolves.toEqual({ sql: "select 1" });
      } else {
        await expect(answer).rejects.toMatchObject({
          status,
          code,
          request_id: `attempt_${String(count)}`,
        });
      }
      expect(received).toHaveLength(count);
      if (count === 2) {
        expect(received[1]).toEqual(received[0]);
        expect(logs.map((line): unknown => JSON.parse(line))).toEqual([
          expect.objectContaining({
            level: "warn",
            operation,
            status,
            code,
            request_id: "attempt_1",
          }),
        ]);
      }
    } finally {
      clock.mockRestore();
      timeout.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  },
);

// A header is buffered; columns reach the caller only after a completed stream.
test.each([
  "500",
  "503",
  "header",
  "rows",
  "collected",
  "other",
  "http",
  "refused",
  "memory",
])(
  "stream retry respects delivery and the shared attempt for %s",
  async (mode) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue((retryClock += 10000));
    const received: string[] = [];
    const logs: string[] = [];
    const batches = vi.fn(() => Promise.resolve());
    const columns = vi.fn();
    const header = [
      { type: "compiled", sql: "select 1" },
      {
        type: "header",
        fields: ["amount"],
        columns: [
          {
            name: "amount",
            fieldName: "amount",
            label: "Amount",
            adhoc: false,
            isMeasure: true,
            semantic_type: "number",
          },
        ],
      },
    ];
    const status = mode === "503" ? 503 : mode === "memory" ? 422 : 500;
    const code =
      mode === "503"
        ? "sidecar_unavailable"
        : mode === "memory"
          ? "query_failed"
          : mode === "other"
            ? "other_error"
            : "internal_server_error";
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        received.push(body);
        if (mode === "http" && received.length === 1) {
          response.writeHead(500).end(JSON.stringify({ error: { code } }));
          return;
        }
        // DuckDB runs out while it runs, after the columns are known.
        const prefix = ["header", "rows", "collected", "memory"].includes(mode)
          ? header
          : [{ type: "start" }];
        const failed = received.length === 1 || mode === "http";
        response.end(
          (failed
            ? [
                ...prefix,
                ...(["rows", "collected"].includes(mode)
                  ? [{ type: "rows", records: [["1"]] }]
                  : []),
                {
                  type: "end",
                  status: "failed",
                  error: {
                    status,
                    code,
                    ...(mode === "refused" && { message: TYPECHECK }),
                    ...(mode === "memory" && { message: OUT_OF_MEMORY }),
                  },
                },
              ]
            : [
                ...header,
                { type: "rows", records: [["1"]] },
                {
                  type: "summary",
                  has_more: false,
                  timings: { steps: [], end_ms: 1 },
                },
                { type: "end", status: "succeeded" },
              ]
          )
            .map((event) => JSON.stringify(event))
            .join("\n") + "\n",
        );
      });
    });
    // A second process on one port, as two replicas have.
    const replicas = mode === "memory" ? ["127.0.0.1", "127.0.0.2"] : [];
    server.listen(0, replicas.length > 0 ? "0.0.0.0" : "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No test port");
    const anfraUrl = new URL(
      `http://${replicas.length > 0 ? "anfra-stream-memory.test" : "127.0.0.1"}:${String(address.port)}`,
    );
    if (replicas.length > 0)
      await anfraProcesses(anfraUrl, () =>
        Promise.resolve(replicas),
      ).addresses();
    try {
      const answer = createAnfraStreamSender({
        anfraUrl,
        weekStarts: "monday",
        timeoutMs: 2000,
        logger: createLogger("warn", (line) => logs.push(line)),
      })(
        "/core.query",
        { dataset: "sales", query: mode, lang: "aql" },
        100,
        mode === "collected" ? undefined : batches,
        columns,
      );
      const succeeds = ["500", "503", "header", "memory"].includes(mode);
      if (succeeds)
        await expect(answer).resolves.toMatchObject({ sql: "select 1" });
      else await expect(answer).rejects.toMatchObject({ status, code });
      expect(received).toHaveLength(succeeds || mode === "http" ? 2 : 1);
      if (received.length === 2) expect(received[1]).toBe(received[0]);
      expect(batches).toHaveBeenCalledTimes(
        succeeds || mode === "rows" ? 1 : 0,
      );
      if (succeeds || mode === "rows")
        expect(batches).toHaveBeenCalledWith([["1"]], expect.any(AbortSignal));
      expect(columns).toHaveBeenCalledTimes(succeeds ? 1 : 0);
      expect(logs.map((line): unknown => JSON.parse(line))).toEqual(
        received.length === 2
          ? [
              expect.objectContaining({
                kind: mode === "http" ? "http" : "stream",
              }),
            ]
          : [],
      );
    } finally {
      clock.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  },
);
