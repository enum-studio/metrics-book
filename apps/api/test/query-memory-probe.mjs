// Linux only, on the test's own network (--network=host). Build first: pnpm --filter @metrics-book/charts build; pnpm --filter @metrics-book/api exec tsc -p tsconfig.build.json --outDir ../../.metrics_book/state/query-memory-build; cp apps/api/package.json .metrics_book/state/package.json; then point packages/charts/package.json at dist/ as apps/api/Dockerfile does. Node 24: QUERY_MEMORY_SHAPE=plain QUERY_MEMORY_WORKLOAD=pages pnpm --filter @metrics-book/api test src/rest/query-memory_security_test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import pg from "pg";
import { serve } from "@hono/node-server";
const config = JSON.parse(readFileSync(0, "utf8"));
const { shape, workload } = config;
const build = new URL(
  "../../../.metrics_book/state/query-memory-build/",
  import.meta.url,
);
const load = (name) => import(new URL(`${name}.js`, build));
const { createApp } = await load("app");
const { createAuth } = await load("auth/auth");
const { createAuthorizer } = await load("access/authorize");
const { loadDatasetCatalog } = await load("access/catalog");
const { createAuditLog } = await load("audit/audit-log");
const { createSemanticEngine, QUERY_ANSWER_BYTES_HELD } =
  await load("semantic/engine");
const { createQueryService, queryAnswerBytesInFlight, bufferQueryAnswer } =
  await load("services/query");
const { createQueryResultStore } = await load("services/query-results-store");
const { createRateLimiter } = await load("services/rate-limit");
const { createReportService } = await load("services/reports");
const { createCatalogService } = await load("services/catalog");
const { createSearchService } = await load("services/search");
const { createLogger } = await load("log");
const poolFor = (role) =>
  new pg.Pool({
    connectionString: `postgresql://${role}:${role}_test@127.0.0.1:${config.postgres}/metrics_book`,
  });
const pool = poolFor("api_rw"),
  auditPool = poolFor("audit_writer");
const logger = createLogger("error"),
  baseUrl = new URL("http://localhost:3000");
const authorizer = createAuthorizer(
  new URL(`http://127.0.0.1:${config.postgres + 10000}`),
);
const audit = createAuditLog(auditPool, pool);
const auth = createAuth({
  authorizer,
  audit,
  pool,
  deadlinePool: pool,
  rateLimitPool: pool,
  baseUrl,
  secret: "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts",
  devSignIn: true,
  trustedProxies: [],
  logger,
  access: {
    assignments: config.identities.map(({ email }) => ({
      email,
      roles: ["viewer"],
    })),
    serviceAccounts: new Map(),
    apps: new Map(),
  },
  providers: {},
});
const common = {
  catalog: loadDatasetCatalog(config.root),
  authorizer,
  audit,
};
const limiter = createRateLimiter(pool, { limit: 10000, windowSeconds: 86400 });
const queries = createQueryService({
  pool,
  results: createQueryResultStore(pool),
  ...common,
  limiter,
  publicBaseUrl: baseUrl,
  engine: createSemanticEngine({
    weekStarts: "monday",
    anfraUrl: new URL(`http://127.0.0.1:${config.anfra}`),
    timeoutMs: 30000,
  }),
});
const reports = createReportService({
  ...common,
  reports: new Map(),
  projectRoot: config.root,
});
const dependencies = { ...common, pool, reports, limiter };
const supplied = { pool, auth, logger, gitSha: "probe", queries, reports };
const app = createApp({
  ...supplied,
  catalog: createCatalogService(dependencies),
  search: createSearchService({ ...dependencies, embedder: null }),
});
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 3000 });
await once(server, "listening");
const closed = [];
server.on("request", (_, outgoing) => closed.push(once(outgoing, "close")));
global.gc();
const baseline = process.memoryUsage().arrayBuffers;
const control = async (input) => {
  const response = await fetch(`http://127.0.0.1:${config.clientPort}/probe`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  assert.equal(response.status, 200);
  return response.json();
};
const send = async (mode, index, width, batch = 1, read = 0) => {
  const identity =
    config.identities[workload.startsWith("slow") ? index : index % 2];
  width *= index % 2 ? 2 : 1;
  const literal = (shape === "quotes" ? '"' : "x").repeat(
    shape === "quotes" ? width / 2 : width,
  );
  const model = "fct_orders_base__order_lines";
  const fields = Array.from(
    { length: shape === "strings" ? width : 1 },
    (_, i) => `${model}.payload_${String(i)}`,
  );
  const dimensions = fields
    .map(
      (field) =>
        `dimension ${field} = '${shape === "strings" ? "xxxxx" : literal}';`,
    )
    .join("\n");
  const aql = `${dimensions} explore { dimensions { ${model}.order_line_id, ${fields.join(",")} } }${shape === "euro" ? " // €" : ""}`;
  const input = {
    dataset: "ecommerce_sales",
    aql,
    limit: read || (index % 2 ? 10000 : 50000),
  };
  const calls = Array.from({ length: batch }, (_, id) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "query", arguments: input },
  }));
  const response = await control({
    path: `/api/${mode === "rest" ? "v1/query" : "mcp"}`,
    read: Boolean(read),
    headers: {
      host: baseUrl.host,
      origin: baseUrl.origin,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(mode === "rest"
        ? { cookie: identity.cookie }
        : { authorization: `Bearer ${identity.accessToken}` }),
    },
    body: JSON.stringify(
      mode === "rest" ? input : batch === 1 ? calls[0] : calls,
    ),
  });
  return read ? response : response.status;
};
try {
  const restWidth = shape === "strings" ? 40 : 330;
  const mcpWidth = shape === "strings" ? 8 : 65;
  const build = (index) => send("rest", index, restWidth);
  if (workload === "pages") {
    const model = "fct_ecommerce_high_level__variant_days";
    const input = {
      dataset: "ecommerce_inventory",
      aql: `dimension ${model}.payload = '${"x".repeat(1000)}'; explore { dimensions { ${model}.variant_day_sk, ${model}.payload } filters { ${model}.calendar_date >= @2026-10-01 } }`,
      limit: 50000,
    };
    for (const mode of ["rest", "mcp"]) {
      const identity = config.identities[0];
      const pages = await Promise.all(
        Array.from({ length: 4 }, async (_, id) => {
          const response = await fetch(
            `http://localhost:3000/api/${mode === "rest" ? "v1/query" : "mcp"}`,
            {
              method: "POST",
              headers: {
                origin: baseUrl.origin,
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                ...(mode === "rest"
                  ? { cookie: identity.cookie }
                  : { authorization: `Bearer ${identity.accessToken}` }),
              },
              body: JSON.stringify(
                mode === "rest"
                  ? input
                  : {
                      jsonrpc: "2.0",
                      id,
                      method: "tools/call",
                      params: { name: "query", arguments: input },
                    },
              ),
            },
          );
          assert.equal(response.status, 200);
          const text = await response.text();
          const result = JSON.parse(text);
          const page =
            mode === "rest" ? result : result.result.structuredContent;
          assert.equal(page.total_rows, 50000);
          assert.equal(page.result.records.length, 100);
          assert.ok(Buffer.byteLength(text) <= 2 * 1024 * 1024);
          return { page, bytes: Buffer.byteLength(text) };
        }),
      );
      console.log(
        JSON.stringify({
          mode,
          stored_rows: 50000,
          page_bytes: pages.map(({ bytes }) => bytes),
          page_cgroup_peak: Number(
            readFileSync("/sys/fs/cgroup/memory.peak", "utf8"),
          ),
        }),
      );
      const { page } = pages[0];
      const csv = await fetch(
        mode === "rest"
          ? `http://localhost:3000/api/v1/query-results/${page.result_id}.csv`
          : page.csv_url,
        mode === "rest" ? { headers: { cookie: identity.cookie } } : {},
      );
      assert.equal(csv.status, 200);
      assert.match(csv.headers.get("content-type"), /^text\/csv/);
      let csvBytes = 0;
      let csvLines = 0;
      // This payload has no embedded newlines; count rows without holding the CSV.
      for await (const chunk of csv.body) {
        csvBytes += chunk.byteLength;
        for (const byte of chunk) if (byte === 10) csvLines++;
      }
      assert.equal(csvLines, 50001);
      assert.ok(csvBytes > 50_000_000);
      console.log(
        JSON.stringify({
          mode,
          csv_bytes: csvBytes,
          csv_rows: csvLines - 1,
          csv_cgroup_peak: Number(
            readFileSync("/sys/fs/cgroup/memory.peak", "utf8"),
          ),
        }),
      );
    }
  } else if (workload.startsWith("slow")) {
    const count = Number(workload.slice(4));
    await Promise.all(
      Array.from({ length: count }, (_, index) => build(index)),
    );
    const one = await send("rest", 8, 10, 1, 1);
    const two = await send("rest", 8, 10, 1, 2);
    assert.equal(one.status, 200);
    assert.equal(two.status, 200);
    const limit = Math.floor(
      (30 * 1024 - one.bytes - 1024) / (two.bytes - one.bytes),
    );
    const small = await send("rest", 8, 10, 1, limit);
    assert.equal(small.status, 200);
    assert.ok(small.bytes * 2 <= 64 * 1024 && small.bytes * 2 >= 56 * 1024);
  } else if (workload === "building") {
    await build(0);
    await build(1);
    await build(0);
    await build(1);
    const controller = new AbortController();
    const remaining = QUERY_ANSWER_BYTES_HELD - queryAnswerBytesInFlight();
    const filler = Buffer.alloc(remaining / 2, 1);
    const principal = { kind: "person", id: config.identities[2].id };
    const owner = queries.responseContext(principal);
    bufferQueryAnswer(owner, filler.byteLength, controller.signal);
    assert.equal(queryAnswerBytesInFlight(), QUERY_ANSWER_BYTES_HELD);
    assert.deepEqual(await Promise.all([build(0), build(1)]), [503, 503]);
    assert.ok(filler.byteLength);
    controller.abort();
  } else if (workload === "batch")
    assert.equal(await send("mcp", 0, mcpWidth, 8), 200);
  else {
    const modes = workload === "mixed" ? ["rest", "mcp"] : [workload];
    await Promise.all(
      Array.from({ length: 8 }, (_, index) => {
        const mode = modes[index % modes.length];
        return send(mode, index, mode === "rest" ? restWidth : mcpWidth);
      }),
    );
  }
  global.gc();
  const held = queryAnswerBytesInFlight();
  const cgroup = (name) => readFileSync(`/sys/fs/cgroup/${name}`, "utf8");
  const peak = Number(cgroup("memory.peak"));
  const oomKill = Number(cgroup("memory.events").match(/^oom_kill (\d+)$/m)[1]);
  const factor = held
    ? (process.memoryUsage().arrayBuffers - baseline) / (held / 2)
    : null;
  if (workload === "pages") assert.equal(held, 0);
  else assert.ok(held || workload === "batch", "no slow answers held");
  console.log(JSON.stringify({ shape, workload, peak, oomKill, held, factor }));
  assert.equal(oomKill, 0);
  assert.ok(peak <= 448 * 1024 * 1024);
} finally {
  await control({ cancel: true });
  server.closeAllConnections();
  const closing = once(server, "close");
  server.close();
  await Promise.all([closing, ...closed]);
  assert.equal(queryAnswerBytesInFlight(), 0);
  await Promise.all([pool.end(), auditPool.end()]);
}
