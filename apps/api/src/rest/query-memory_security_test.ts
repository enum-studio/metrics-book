import { DEFAULT_UI } from "../services/ui.js";
import { createQueryResultLinks } from "../services/query-result-links.js";
import {
  createQueryResultStore,
  csvLine,
} from "../services/query-results-store.js";
import { z } from "zod";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { queryObjects } from "node:v8";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import {
  createServer as createTcpServer,
  connect as connectTcp,
} from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, resolve, join } from "node:path";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  onTestFailed,
  vi,
} from "vitest";
import {
  testLabelArguments,
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { writeApiProject } from "../../test/api-project.js";
import {
  auth,
  BASE,
  connect,
  type Connection,
  migrator,
  pool,
  SECRET,
} from "../../test/mcp-harness.js";
import {
  cerbosContainerId,
  cerbosUrl,
  postgresContainerId,
  roleUrl,
  superuserUrl,
} from "../../test/database.js";
import { createLogger } from "../log.js";
const errors: string[] = [];
const logger = createLogger("error", (line) => errors.push(line));
const toolContext = { logger, requestId: "query-memory" };
beforeEach(() => {
  vi.setConfig({ expect: { poll: { timeout: 30_000 } } });
  // Native AbortSignal.timeout bypasses Vitest's timer clock.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException("deadline", "TimeoutError"));
    }, milliseconds).unref();
    return controller.signal;
  });
  errors.length = 0;
  onTestFailed(() => {
    const pools = { api: pool, result: resultPool, audit: auditPool };
    console.error("query memory failure state", {
      bytesInFlight: queryAnswerBytesInFlight(),
      pools: Object.fromEntries(
        Object.entries(pools).map(([name, pool]) => [
          name,
          {
            total: pool.totalCount,
            idle: pool.idleCount,
            waiting: pool.waitingCount,
          },
        ]),
      ),
    });
    for (const line of errors) console.error(line);
  });
});
import { QUERY_ANSWER_BYTES_HELD } from "../semantic/engine.js";
import { createApp } from "../app.js";
import { createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createAuditLog, type AuditEvent } from "../audit/audit-log.js";
import { createCatalogService } from "../services/catalog.js";
import {
  createQueryService,
  queryAnswerBytesInFlight,
  bufferQueryAnswer,
  AnswerBudgetFull,
  refuseQueryAnswers,
  ServiceError,
  type QueryDeps,
  type QueryAnswer,
} from "../services/query.js";
import { queryRoutes } from "./query.js";
import { withQueryResponse } from "../http/query-response.js";
import { mcpEndpoint } from "../mcp/endpoint.js";
import { toolResult, successfulToolResult } from "../mcp/result.js";
import { authenticate, resources } from "../../test/mcp-harness.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createReportService } from "../services/reports.js";
import { createSearchService } from "../services/search.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";

type AuditRow = Record<"resource_id" | "dataset" | "aql_hash", string>;
const budgetDetail: Record<string, unknown> = {
  code: "answer_budget_full",
  field: "answer_bytes",
  value: expect.any(Number),
  rule: expect.any(String),
  suggestion: expect.any(String),
  retry_after_seconds: 21,
};
const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "query-memory-"));
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  application_name: basename(root),
  max: 64,
});
auditPool.on("error", (error) => {
  logger.error("idle audit connection failed", { error: String(error) });
});
let fixture: AnfraFixture | undefined;
let server: ServerType | undefined;
let fastOutgoing: ServerResponse | undefined;
let pacedNow = 0;
let pacedBytes = 0;
let holdSend = false;
let releaseSend: (() => void) | undefined;
let origin: string;
let identity: Connection;
let other: Connection;
let calls = 0;
let built = 0;
let completed = 0;
let queryDeps: QueryDeps;
let pageReads: number[] | undefined;
let resultBytes = 0;
let resultPool: pg.Pool;
let resultProxy: ReturnType<typeof createTcpServer>;
let beforeRows: ((aql: string) => Promise<void>) | undefined;
let queryAudited: ((event: AuditEvent) => void) | undefined;
let auditStatus: string | undefined;
let auditEntered = Promise.withResolvers<undefined>();
let auditHold: { connection: pg.PoolClient; active: boolean } | undefined;
const realTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

async function releaseAuditHold(hold: NonNullable<typeof auditHold>) {
  if (!hold.active) return;
  hold.active = false;
  auditStatus = undefined;
  try {
    await hold.connection.query("select pg_advisory_unlock_all()");
    await hold.connection.query(
      "drop trigger if exists query_memory_audit_wait on audit_event",
    );
    await hold.connection.query(
      "drop function if exists query_memory_audit_wait()",
    );
  } finally {
    if (auditHold === hold) auditHold = undefined;
    hold.connection.release();
  }
}

afterEach(async () => {
  releaseSend?.();
  releaseSend = undefined;
  holdSend = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetConfig();
  // Unlock before DDL: a waiting audit insert holds a table lock too.
  try {
    if (auditHold !== undefined) await releaseAuditHold(auditHold);
  } finally {
    await migrator.query(
      "drop trigger if exists query_memory_audit_wait on audit_event; drop trigger if exists zzz_query_memory_failure on audit_event; drop trigger if exists fail_query_response on audit_event; drop function if exists query_memory_audit_wait(); drop function if exists query_memory_failure(); drop function if exists fail_query_response()",
    );
  }
});

async function giveUp<T>(work: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = realTimeout(() => {
          reject(new Error(message));
        }, 30_000);
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}
const small = "explore { measures { total_net_sales_excl_vat } }";
const large = (
  width = 330,
) => `dimension fct_orders_base__order_lines.payload = '${"x".repeat(width === 65 ? 8500 : width === 330 ? 3300 : width)}';
explore { dimensions { fct_orders_base__order_lines.order_line_id, fct_orders_base__order_lines.payload }
${[65, 330, 5000].includes(width) ? "filters { fct_orders_base__order_lines.order_line_id < 'oli_00002001' }" : ""} }`;

const DATASETS = [
  { name: "ecommerce_sales", tags: ["domain:sales"], template: null },
  { name: "ecommerce_inventory", tags: ["domain:inventory"], template: null },
];

beforeAll(async () => {
  fixture = await warmAnfraFixture();
  identity = await connect();
  other = await connect();
  writeProjectCatalog(root, { datasets: DATASETS });
  const audit = createAuditLog(auditPool, pool);
  const common = {
    catalog: loadDatasetCatalog(root),
    authorizer: createAuthorizer(cerbosUrl()),
    audit: {
      record(event: AuditEvent) {
        const pending = audit.record(event);
        if (event.action === "query" && event.principal.id === principal().id) {
          queryAudited?.(event);
          if (event.status === auditStatus) auditEntered.resolve(undefined);
        }
        return pending;
      },
    },
  };
  const limiter = createRateLimiter(pool, {
    limit: 1000,
    windowSeconds: 86400,
  });
  const engine = fixture.engine;
  const destination = new URL(roleUrl("api_rw"));
  resultProxy = createTcpServer((socket) => {
    const backend = connectTcp(Number(destination.port), destination.hostname);
    backend.on("data", (chunk: Buffer) => {
      resultBytes += chunk.byteLength;
    });
    socket.pipe(backend).pipe(socket);
  });
  resultProxy.listen(0, "127.0.0.1");
  await once(resultProxy, "listening");
  const proxyAddress = resultProxy.address();
  if (!proxyAddress || typeof proxyAddress === "string")
    throw new Error("missing proxy port");
  const proxied = new URL(destination);
  proxied.port = String(proxyAddress.port);
  resultPool = new pg.Pool({ connectionString: proxied.href, max: 4 });
  const results = createQueryResultStore(resultPool);
  queryDeps = {
    ui: DEFAULT_UI,
    pool,
    results: {
      ...results,
      page: async (...args) => {
        const start = resultBytes;
        const page = await results.page(...args);
        if (pageReads && page) {
          const bytes = resultBytes - start;
          pageReads.push(bytes);
          expect(bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
        }
        return page;
      },
    },
    ...common,
    limiter,
    publicBaseUrl: new URL(BASE),
    engine: {
      ...engine,
      timeoutMs: 30_000,
      queryRows: async (...args) => {
        calls += 1;
        await beforeRows?.(args[1].aql);
        const answer = await engine.queryRows(...args);
        built++;
        // Keep send probes near one share while stored cell pages remain bounded.
        const [column] = answer.queryColumns;
        if (column && args[1].aql === large())
          column.label = "m".repeat(1800000);
        // A nontrivial label makes repeated metadata count against the wire-byte probe.
        if (column && pageReads) column.label = "m".repeat(5000);
        // Clock metadata must not change an otherwise identical buffer's size.
        return { ...answer, timings: { steps: [], end_ms: 0 } };
      },
    },
  };
  const queries = createQueryService(queryDeps);
  const reports = createReportService({
    ui: DEFAULT_UI,
    pool: pool,
    ...common,
    reports: new Map(),
    projectRoot: root,
  });
  const services = {
    links: createQueryResultLinks({ pool, auth }),
    queries,
    reports,
    catalog: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      ...common,
      pool,
      reports,
    }),
    search: createSearchService({
      ...common,
      pool,
      reports,
      limiter,
      embedder: null,
    }),
  };
  const app = createApp({
    pool,
    auth,
    logger,
    gitSha: "72736cf",
    queries,
    reports,
    catalog: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      ...common,
      pool,
      reports,
    }),
    search: createSearchService({
      ...common,
      pool,
      reports,
      limiter,
      embedder: null,
    }),
  });
  const fast = new Hono();
  fast.use(async (_c, next) => {
    try {
      await next();
    } finally {
      completed++;
    }
  });
  fast.route(
    "/api/v1",
    queryRoutes(
      authenticate,
      resources.api,
      queries,
      createQueryResultLinks({ pool, auth }),
      {
        graceMs: 200,
        minimumBytesPerSecond: 1024 * 1024 * 1024,
        now: () => pacedNow,
      },
    ),
  );
  fast.all(
    "/api/mcp",
    mcpEndpoint(
      authenticate,
      resources.mcp,
      { ...services, info: { name: "memory-test", version: "1" }, logger },
      {
        graceMs: 200,
        minimumBytesPerSecond: 1024 * 1024 * 1024,
        now: () => pacedNow,
      },
    ),
  );
  app.route("/fast", fast);
  // A frozen clock keeps the paused reader inside the 5 s grace while a loaded
  // machine runs the setup requests; every bound is the production default.
  const clocked = new Hono();
  const frozenClock = { now: () => 0 };
  clocked.route(
    "/api/v1",
    queryRoutes(
      authenticate,
      resources.api,
      queries,
      createQueryResultLinks({ pool, auth }),
      frozenClock,
    ),
  );
  clocked.all(
    "/api/mcp",
    mcpEndpoint(
      authenticate,
      resources.mcp,
      { ...services, info: { name: "memory-test", version: "1" }, logger },
      frozenClock,
    ),
  );
  app.route("/clocked", clocked);
  app.route(
    "/paced/api/v1",
    queryRoutes(
      authenticate,
      resources.api,
      queries,
      createQueryResultLinks({ pool, auth }),
      { now: () => pacedNow },
    ),
  );
  const host = new Hono();
  host.route("/", app);
  server = serve({ fetch: host.fetch, port: 0, hostname: "127.0.0.1" });
  server.on(
    "request",
    (incoming: IncomingMessage, outgoing: ServerResponse) => {
      if (holdSend) {
        holdSend = false;
        let held = true;
        let end: (() => void) | undefined;
        // A paused reader alone can still finish into the kernel's send buffer.
        outgoing.end = new Proxy(outgoing.end.bind(outgoing), {
          apply(target, receiver, args) {
            if (!held) {
              Reflect.apply(target, receiver, args);
              return outgoing;
            }
            end = () => {
              Reflect.apply(target, receiver, args);
            };
            return outgoing;
          },
        });
        releaseSend = () => {
          held = false;
          end?.();
          end = undefined;
        };
      }
      if (
        incoming.url?.startsWith("/fast") ||
        incoming.url?.startsWith("/paced")
      )
        fastOutgoing = outgoing;
      if (incoming.url?.startsWith("/paced") && outgoing.socket)
        vi.spyOn(outgoing.socket, "bytesWritten", "get").mockImplementation(
          () => pacedBytes,
        );
    },
  );
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no listening port");
  origin = `http://127.0.0.1:${String(address.port)}`;
  if (process.env.QUERY_MEMORY_SHAPE) await measureShippedApi();
}, 900_000);

type ProbeState = {
  held: number;
  budget: number;
  grown: number;
  /** The most the answer budget held since /baseline, sampled every 2 ms. */
  most: number;
  grownAtMost: number;
  peak: number;
  oomKill: number;
};
const MIB = 1024 * 1024;
const answerPage = z.object({
  total_rows: z.number(),
  result_id: z.string(),
  csv_url: z.string().optional(),
  result: z.object({ records: z.array(z.unknown()) }),
});
// The shipped api under a memory limit, when QUERY_MEMORY_SHAPE is set: a
// manual measurement (docs/build/test-cuts.md). It runs the api image's own
// dist/main.js with test config, so it measures the wiring production runs and
// cannot drift from it. A hook loaded before main.js (test/query-memory-probe.mjs)
// reports the answer budget and the container's cgroup from inside, on a port
// of its own. As in connection-recovery.test.ts, the container reaches Postgres,
// Cerbos and anfra by name on a network of its own. It publishes no port: the
// test reaches it at its address on that network, which Linux routes, and so
// runs this on Linux only.
async function measureShippedApi(): Promise<void> {
  if (!fixture) throw new Error("the anfra fixture is not started");
  const anfra = fixture;
  const shape = process.env.QUERY_MEMORY_SHAPE ?? "";
  const workload = process.env.QUERY_MEMORY_WORKLOAD ?? "";
  // The floor by default; QUERY_MEMORY_LIMIT and ANFRA_QUERIES_IN_FLIGHT
  // measure a host-sized api, such as 2048m with 6 slots.
  const memory = process.env.QUERY_MEMORY_LIMIT ?? "512m";
  const slots = process.env.ANFRA_QUERIES_IN_FLIGHT;
  const checkout = resolve("../..");
  const name = `mb-${basename(checkout)}-query-memory`;
  const docker = (...args: string[]) =>
    execFileSync("docker", args, { encoding: "utf8" }).trim();
  const image = execFileSync(
    "uv",
    [
      "run",
      "--frozen",
      "python",
      "-m",
      "metrics_book.checks.test_images",
      "api",
    ],
    { cwd: checkout, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ).trim();
  const project = mkdtempSync(join(state, "query-memory-project-"));
  writeApiProject(project, DATASETS);
  const identities = [
    identity,
    other,
    ...(await Promise.all(Array.from({ length: 7 }, () => connect()))),
  ].map(({ claims, cookie, accessToken }) => ({
    id: String(claims.sub),
    cookie,
    accessToken,
  }));
  const reader = (index: number) => {
    const found = identities[index];
    if (!found) throw new Error(`no reader ${String(index)}`);
    return found;
  };
  const inContainer = (value: string, alias: string, port: number) => {
    const url = new URL(value);
    url.hostname = alias;
    url.port = String(port);
    return url.href;
  };
  // Only synthetic fixture credentials cross into this throwaway container.
  const environment: Record<string, string> = {
    DATABASE_URL: inContainer(roleUrl("api_rw"), "postgres", 5432),
    DATABASE_ALLOWED_HOSTS: "postgres",
    AUDIT_DATABASE_URL: inContainer(roleUrl("audit_writer"), "postgres", 5432),
    CERBOS_URL: inContainer(cerbosUrl().href, "cerbos", 3592),
    ANFRA_URL: inContainer(anfra.url.href, "anfra", 7878),
    AUTH_SECRET: SECRET,
    PROJECT_ROOT: "/project",
    PUBLIC_BASE_URL: BASE,
    TRUSTED_PROXIES: "127.0.0.1",
    PORT: "3000",
    ...(slots ? { ANFRA_QUERIES_IN_FLIGHT: slots } : {}),
  };
  const clients: IncomingMessage[] = [];
  // The container's own address on its network: a published port would put
  // docker-proxy and two more socket buffers between the api and a slow
  // reader, and those swallow an answer the api should still be holding.
  let address: string | undefined;
  const probe = async <T>(path: string, body: object = {}): Promise<T> => {
    if (!address) throw new Error("the shipped api is not started");
    const response = await fetch(`http://${address}:3001${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
    return (await response.json()) as T;
  };
  // A request with the Host the api serves under, as a proxy sends it. "hold"
  // answers at the headers and leaves the body unread, a slow reader; "count"
  // reads the body and counts its bytes and lines; "text" keeps it too.
  const call = (
    path: string,
    mode: "hold" | "count" | "text",
    headers: Record<string, string>,
    body?: string,
  ) =>
    new Promise<{
      status: number | undefined;
      type: string | undefined;
      bytes: number;
      lines: number;
      text: string;
    }>((done, fail) => {
      if (!address) throw new Error("the shipped api is not started");
      const chunks: Buffer[] = [];
      let bytes = 0;
      let lines = 0;
      const client = request(
        `http://${address}:3000${path}`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: { host: new URL(BASE).host, ...headers },
          agent: false,
        },
        (response) => {
          clients.push(response);
          const answered = () => ({
            status: response.statusCode,
            type: response.headers["content-type"],
            bytes,
            lines,
            text: Buffer.concat(chunks).toString("utf8"),
          });
          response.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code !== "ECONNRESET") fail(error);
          });
          if (mode === "hold") {
            response.pause();
            done(answered());
            return;
          }
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
            for (const byte of chunk) if (byte === 10) lines++;
            if (mode === "text") chunks.push(chunk);
          });
          response.once("end", () => {
            done(answered());
          });
        },
      );
      client.on("error", fail);
      client.end(body);
    });
  const origin = new URL(BASE).origin;
  const send = (
    mode: "rest" | "mcp",
    index: number,
    width: number,
    batch = 1,
    read = 0,
  ) => {
    const who = reader(workload.startsWith("slow") ? index : index % 2);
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
      // The shipped api sends a page of 100 rows by default: a sized answer
      // asks for all its rows on its first page.
      ...(read && { page_size: read }),
    };
    const calls = Array.from({ length: batch }, (_, id) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "query", arguments: input },
    }));
    return call(
      `/api/${mode === "rest" ? "v1/query" : "mcp"}`,
      read ? "count" : "hold",
      {
        origin,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(mode === "rest"
          ? { cookie: who.cookie }
          : { authorization: `Bearer ${who.accessToken}` }),
      },
      JSON.stringify(mode === "rest" ? input : batch === 1 ? calls[0] : calls),
    );
  };
  // Removes this checkout's own container and network, by their names: a
  // killed run's leftovers before, this run's after.
  const clean = () => {
    spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
    for (const container of [
      postgresContainerId(),
      cerbosContainerId(),
      anfra.container,
    ])
      spawnSync("docker", ["network", "disconnect", name, container], {
        stdio: "ignore",
      });
    spawnSync("docker", ["network", "rm", name], { stdio: "ignore" });
  };
  clean();
  try {
    docker("network", "create", ...testLabelArguments(), name);
    for (const [alias, container] of [
      ["postgres", postgresContainerId()],
      ["cerbos", cerbosContainerId()],
      ["anfra", anfra.container],
    ] as const)
      docker("network", "connect", "--alias", alias, name, container);
    execFileSync(
      "docker",
      [
        "run",
        "--detach",
        ...testLabelArguments(),
        "--name",
        name,
        "--network",
        name,
        `--memory=${memory}`,
        `--memory-swap=${memory}`,
        "--cpus=1",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--tmpfs",
        "/tmp:size=64m",
        "--volume",
        `${project}:/project:ro`,
        "--volume",
        `${resolve("test/query-memory-probe.mjs")}:/probe/query-memory-probe.mjs:ro`,
        ...Object.keys(environment).flatMap((key) => ["--env", key]),
        "--entrypoint",
        "node",
        image,
        "--expose-gc",
        "--import",
        "/probe/query-memory-probe.mjs",
        "dist/main.js",
      ],
      { env: { ...process.env, ...environment }, stdio: "ignore" },
    );
    address = docker(
      "container",
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`,
      name,
    ).trim();
    const deadline = performance.now() + 120_000;
    for (;;) {
      const running = docker("ps", "--quiet", "--filter", `name=^${name}$`);
      const healthy = running
        ? await fetch(`http://${address}:3000/health`).then(
            (response) => response.ok,
            () => false,
          )
        : false;
      if (healthy) break;
      if (!running || performance.now() > deadline) {
        spawnSync("docker", ["logs", name], { stdio: "inherit" });
        throw new Error(
          running ? "the shipped api did not start" : "the shipped api exited",
        );
      }
      await new Promise((done) => realTimeout(done, 500));
    }
    await probe("/baseline");
    let statuses: (number | undefined)[] = [];
    const restWidth = shape === "strings" ? 40 : 330;
    const mcpWidth = shape === "strings" ? 8 : 65;
    const build = (index: number) => send("rest", index, restWidth);
    if (workload === "pages") {
      const model = "fct_ecommerce_high_level__variant_days";
      const input = {
        dataset: "ecommerce_inventory",
        aql: `dimension ${model}.payload = '${"x".repeat(1000)}'; explore { dimensions { ${model}.variant_day_sk, ${model}.payload } filters { ${model}.calendar_date >= @2026-10-01 } }`,
        limit: 50000,
      };
      for (const mode of ["rest", "mcp"] as const) {
        const who = reader(0);
        const pages = await Promise.all(
          Array.from({ length: 4 }, async (_, id) => {
            const answer = await call(
              `/api/${mode === "rest" ? "v1/query" : "mcp"}`,
              "text",
              {
                origin,
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                ...(mode === "rest"
                  ? { cookie: who.cookie }
                  : { authorization: `Bearer ${who.accessToken}` }),
              },
              JSON.stringify(
                mode === "rest"
                  ? input
                  : {
                      jsonrpc: "2.0",
                      id,
                      method: "tools/call",
                      params: { name: "query", arguments: input },
                    },
              ),
            );
            expect(answer.status).toBe(200);
            const parsed: unknown = JSON.parse(answer.text);
            const page =
              mode === "rest"
                ? answerPage.parse(parsed)
                : z
                    .object({
                      result: z.object({ structuredContent: answerPage }),
                    })
                    .parse(parsed).result.structuredContent;
            expect(page.total_rows).toBe(50000);
            expect(page.result.records).toHaveLength(100);
            expect(answer.bytes).toBeLessThanOrEqual(2 * MIB);
            return { page, bytes: answer.bytes };
          }),
        );
        console.log(
          JSON.stringify({
            mode,
            stored_rows: 50000,
            page_bytes: pages.map(({ bytes }) => bytes),
            page_cgroup_peak: (await probe<ProbeState>("/state")).peak,
          }),
        );
        const page = pages[0]?.page;
        if (!page) throw new Error("no page");
        // The MCP link names the public base URL; the request goes to the
        // published port with that Host, as a proxy sends it.
        const link = new URL(
          mode === "rest"
            ? `/api/v1/query-results/${page.result_id}.csv`
            : (page.csv_url ?? ""),
          BASE,
        );
        const csv = await call(
          link.pathname + link.search,
          "count",
          mode === "rest" ? { cookie: who.cookie } : {},
        );
        expect(csv.status).toBe(200);
        expect(csv.type).toMatch(/^text\/csv/);
        // This payload has no embedded newlines: one line a row, and the header.
        expect(csv.lines).toBe(50001);
        expect(csv.bytes).toBeGreaterThan(50_000_000);
        console.log(
          JSON.stringify({
            mode,
            csv_bytes: csv.bytes,
            csv_rows: csv.lines - 1,
            csv_cgroup_peak: (await probe<ProbeState>("/state")).peak,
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
      expect([one.status, two.status]).toEqual([200, 200]);
      const limit = Math.floor(
        (30 * 1024 - one.bytes - 1024) / (two.bytes - one.bytes),
      );
      const small = await send("rest", 8, 10, 1, limit);
      expect(small.status).toBe(200);
      expect(small.bytes * 2).toBeLessThanOrEqual(64 * 1024);
      expect(small.bytes * 2).toBeGreaterThanOrEqual(56 * 1024);
    } else if (workload === "building") {
      for (const index of [0, 1, 0, 1]) await build(index);
      const filled = await probe<ProbeState>("/fill", {
        principal: reader(2).id,
      });
      expect(filled.held).toBe(filled.budget);
      const refused = await Promise.all([build(0), build(1)]);
      expect(refused.map(({ status }) => status)).toEqual([503, 503]);
      await probe("/release");
    } else if (workload === "batch")
      expect((await send("mcp", 0, mcpWidth, 8)).status).toBe(200);
    else {
      const modes =
        workload === "mixed" ? (["rest", "mcp"] as const) : [workload];
      statuses = await Promise.all(
        Array.from({ length: 8 }, (_, index) => {
          const mode = modes[index % modes.length] === "mcp" ? "mcp" : "rest";
          return send(mode, index, mode === "rest" ? restWidth : mcpWidth);
        }),
      ).then((answers) => answers.map(({ status }) => status));
    }
    const measured = await probe<ProbeState>("/state");
    const { held, most, peak, oomKill } = measured;
    const factor = most ? measured.grownAtMost / (most / 2) : null;
    if (workload === "pages") expect(held).toBe(0);
    else
      expect(
        most > 0 || workload === "batch",
        `no answers held; statuses ${JSON.stringify(statuses)}`,
      ).toBe(true);
    console.log(
      JSON.stringify({
        shape,
        workload,
        memory,
        slots: slots ?? "sized",
        peak,
        oomKill,
        held,
        most,
        factor,
      }),
    );
    expect(oomKill).toBe(0);
    expect(peak).toBeLessThanOrEqual(448 * MIB);
    // Every answer a reader held is released once its reader goes.
    for (const client of clients) client.destroy();
    // A hook, not a test: Vitest's expect.poll runs only inside a test.
    let released = -1;
    for (const until = Date.now() + 30_000; Date.now() < until;) {
      released = (await probe<ProbeState>("/state")).held;
      if (released === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(released).toBe(0);
  } catch (error) {
    // What the api itself said, when the run fails.
    spawnSync("docker", ["logs", "--tail", "60", name], { stdio: "inherit" });
    throw error;
  } finally {
    for (const client of clients) client.destroy();
    clean();
    rmSync(project, { recursive: true, force: true });
  }
}

afterAll(async () => {
  await resultPool.end();
  await new Promise<void>((resolve, reject) => {
    resultProxy.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  if (server && "closeAllConnections" in server) server.closeAllConnections();
  if (server)
    await new Promise<void>((resolve, reject) =>
      server?.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  fixture?.close();
  await migrator.query("delete from audit_event where principal_id = $1", [
    identity.claims.sub,
  ]);
  await migrator.query("delete from query_rate where principal_id = $1", [
    identity.claims.sub,
  ]);
  await auditPool.end();
  rmSync(root, { recursive: true, force: true });
});

const rpc = (id: number, aql: string, limit = 1000) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: {
    name: "query",
    arguments: { dataset: "ecommerce_sales", aql, limit },
  },
});
it("keeps database files on disk within the production memory limit", () => {
  const storage = z
    .object({
      mounts: z.array(z.object({ Destination: z.string(), Type: z.string() })),
      memory: z.number(),
      tmpfs: z.record(z.string(), z.string()).nullable(),
    })
    .parse(
      JSON.parse(
        execFileSync(
          "docker",
          [
            "inspect",
            "--format",
            '{"mounts":{{json .Mounts}},"memory":{{.HostConfig.Memory}},"tmpfs":{{json .HostConfig.Tmpfs}}}',
            postgresContainerId(),
          ],
          { encoding: "utf8" },
        ),
      ),
    );
  expect(storage.memory).toBe(1024 * 1024 * 1024);
  expect(storage.tmpfs?.["/var/lib/postgresql"]).toBeUndefined();
  expect(
    storage.mounts.find((mount) => mount.Destination === "/var/lib/postgresql")
      ?.Type,
  ).toBe("volume");
});

it("logs a terminated idle audit connection and reconnects", async () => {
  const connection = await auditPool.connect();
  const { rows } = await connection.query<{ pid: number }>(
    "select pg_backend_pid() as pid",
  );
  connection.release();
  const dropped = once(auditPool, "error");
  const admin = new pg.Client({ connectionString: superuserUrl() });
  await admin.connect();
  try {
    await admin.query("select pg_terminate_backend($1)", [rows[0]?.pid]);
    await dropped;
    expect(errors.join("\n")).toContain("idle audit connection failed");
    expect((await auditPool.query("select 1 as reconnected")).rows).toEqual([
      { reconnected: 1 },
    ]);
  } finally {
    await admin.end();
  }
});
let batchPost: (
  body: unknown,
  caller?: Connection,
) => Promise<{ status: number | undefined; text: string }>;
for (const mode of ["rest", "mcp"] as const) {
  const send = (aql: string, batch = false, caller = identity) => {
    const input = {
      dataset: "ecommerce_sales",
      aql,
      limit: 1000,
      ...(mode === "rest" && { page_size: 1000 }),
    };
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "query", arguments: input },
    };
    return {
      path: mode === "rest" ? "/api/v1/query" : "/api/mcp",
      body: JSON.stringify(
        mode === "rest" ? input : batch ? [call, { ...call, id: 2 }] : call,
      ),
      headers: {
        host: "localhost:3000",
        origin: BASE,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(mode === "rest"
          ? { cookie: caller.cookie }
          : { authorization: `Bearer ${caller.accessToken}` }),
      },
    };
  };
  let lastHeaders: IncomingMessage["headers"] = {};
  const post = (
    aql: string,
    batch = false,
    caller = identity,
    body?: unknown,
  ) =>
    new Promise<{ status: number | undefined; text: string }>(
      (resolve, reject) => {
        const input = send(aql, batch, caller);
        // A fresh connection per request: Node's default agent and this test
        // server both idle a kept-alive socket out at 5 s, and under load a
        // reuse that races the server's close resets.
        const client = request(
          `${origin}${input.path}`,
          { method: "POST", headers: input.headers, agent: false },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              text += chunk;
            });
            response.on("end", () => {
              lastHeaders = response.headers;
              resolve({ status: response.statusCode, text });
            });
            response.on("error", reject);
          },
        );
        client.on("error", reject);
        client.end(body === undefined ? input.body : JSON.stringify(body));
      },
    );
  const slow = async (prefix = "", body?: unknown) => {
    holdSend = true;
    const first = send(large(mode === "rest" ? 330 : 65), mode === "mcp");
    const response = await new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        const client = request(
          `${origin}${prefix}${first.path}`,
          { method: "POST", headers: first.headers, agent: false },
          resolve,
        );
        client.on("error", reject);
        client.end(body === undefined ? first.body : JSON.stringify(body));
      },
    );
    response.pause();
    return response;
  };
  it(`${mode} counts buffered copies, enforces a principal share and leaves room for another principal`, async () => {
    const responses = [];
    try {
      responses.push(await slow("/clocked"));

      expect(responses.every((response) => response.statusCode === 200)).toBe(
        true,
      );
      const held = queryAnswerBytesInFlight();
      expect(held).toBeGreaterThan(QUERY_ANSWER_BYTES_HELD / 3);
      expect(held).toBe(2 * Number(responses[0]?.headers["content-length"]));
      expect((await post(small, false, other)).text).toContain("sql_hash");
      expect(
        (await post(large(mode === "rest" ? 330 : 65), false, other)).text,
      ).toContain("sql_hash");
      const before = calls;
      const results = await Promise.all(
        Array.from({ length: 20 }, () => post(small)),
      );
      expect(
        results.every(
          (result) => result.status === 200 && result.text.includes("sql_hash"),
        ),
      ).toBe(true);
      await expect.poll(queryAnswerBytesInFlight).toBe(held);
      const refused = await post(large(mode === "rest" ? 330 : 65));
      expect(refused.text).toContain('"answer_budget_full"');
      expect(refused.status).toBe(mode === "rest" ? 503 : 200);
      expect(lastHeaders["retry-after"]).toBe("21");
      if (mode === "mcp")
        expect(JSON.parse(refused.text)).toMatchObject({
          result: {
            isError: true,
            structuredContent: budgetDetail,
          },
        });
      expect(calls).toBe(before + 21);
      expect(queryAnswerBytesInFlight()).toBe(held);
    } finally {
      for (const response of responses) response.destroy();
    }
    await expect.poll(queryAnswerBytesInFlight).toBe(0);
    expect((await post(small)).status).toBe(200);
    await expect.poll(queryAnswerBytesInFlight).toBe(0);
    expect(
      (await post("explore { measures { no_such_measure } }")).text,
    ).toContain("invalid_query");
    await expect.poll(queryAnswerBytesInFlight).toBe(0);
  });
  it(`${mode} destroys a stalled send after its headers and releases its bytes`, async () => {
    pacedNow = 0;
    const response = await slow("/fast");
    try {
      expect(response.statusCode).toBe(200);
      expect(queryAnswerBytesInFlight()).toBeGreaterThan(
        QUERY_ANSWER_BYTES_HELD / 3,
      );
      await expect(
        withQueryResponse(
          { outgoing: fastOutgoing },
          new AbortController().signal,
          () =>
            Promise.reject(new DOMException("connected failure", "AbortError")),
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      pacedNow = 200;
      await vi.advanceTimersByTimeAsync(200);
      await expect.poll(queryAnswerBytesInFlight, { timeout: 30_000 }).toBe(0);
      expect(fastOutgoing?.destroyed).toBe(true);
      expect((await post(small)).text).toContain("sql_hash");
    } finally {
      response.destroy();
    }
  });
  if (mode === "mcp")
    it("reserves each MCP batch answer at actual size", async () => {
      const before = calls;
      const result = await post(small, true);
      expect(result.text.match(/sql_hash/g)).toHaveLength(4);
      expect(result.text).not.toContain('"answer_budget_full"');
      expect(calls).toBe(before + 2);
      await expect.poll(queryAnswerBytesInFlight).toBe(0);
    });
  if (mode === "mcp") {
    batchPost = (body: unknown, caller = identity) =>
      post(small, false, caller, body);
    it("returns a passing measured limit for an over-share parallel batch", async () => {
      const before = await migrator.query<{ id: string }>(
        "select coalesce(max(id), 0)::text as id from audit_event",
      );
      const batch = Array.from({ length: 8 }, (_, index) =>
        rpc(index, large(65)),
      );
      const response = await batchPost(batch);
      expect(response.status).toBe(200);
      const refused = z
        .array(
          z.object({
            id: z.number(),
            error: z.object({
              data: z.object({
                code: z.literal("answer_over_share"),
                suggestion: z.string().includes("Split the batch"),
              }),
            }),
          }),
        )
        .parse(JSON.parse(response.text));
      expect(refused.map((item) => item.id).sort()).toEqual(
        batch.map((item) => item.id),
      );
      const statuses = await migrator.query<{ count: number }>(
        "select count(*)::int as count from audit_event where id > $1 and principal_id = $2 and action in ('query_response', 'query') and status = 'answer_over_share'",
        [before.rows[0]?.id, principal().id],
      );
      expect(statuses.rows).toEqual([{ count: 16 }]);
      const limit = Number(
        refused[0]?.error.data.suggestion.match(/limit to ([0-9]+)/)?.[1],
      );
      expect(limit).toBeGreaterThan(1);
      for (const item of batch) item.params.arguments.limit = limit;
      const retry = await batchPost(batch);
      expect(retry.status, retry.text.slice(0, 1000)).toBe(200);
      expect(
        retry.text.match(/sql_hash/g),
        retry.text.slice(0, 2000),
      ).toHaveLength(16);
    });
    it("refuses duplicate batch ids before any tool runs", async () => {
      const before = calls;
      const response = await batchPost([
        rpc(1, small),
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
      ]);
      expect(response.status).toBe(400);
      expect(JSON.parse(response.text)).toMatchObject({
        error: { code: -32600 },
      });
      expect(calls).toBe(before);
    });
    it("charges the complete mixed batch and refuses it as a whole", async () => {
      const batch = [
        rpc(1, large(65).replace("x".repeat(8500), '"'.repeat(2500))),
        rpc(2, "explore { measures { no_such_measure } }"),
        rpc(3, large(65)),
        rpc(4, small),
      ];
      const successful = await batchPost(batch);
      const body = successful.text;
      expect(successful.status).toBe(200);
      expect(body).toContain("invalid_query");
      expect(body.match(/sql_hash/g), body.slice(0, 2000)).toHaveLength(6);
      await expect.poll(queryAnswerBytesInFlight).toBe(0);
      const heldResponse = await slow("", batch);
      try {
        expect(heldResponse.statusCode).toBe(200);
        expect(queryAnswerBytesInFlight()).toBe(
          2 * Number(heldResponse.headers["content-length"]),
        );
      } finally {
        heldResponse.destroy();
      }
      await expect.poll(queryAnswerBytesInFlight).toBe(0);
      const controller = new AbortController();
      const answer = await createQueryService(queryDeps).queryDataset(
        principal(),
        {
          dataset: "ecommerce_sales",
          aql: small,
        },
      );
      let unblock: (() => Promise<void>) | undefined;
      let pending: ReturnType<typeof batchPost> | undefined;
      const admitted = Promise.withResolvers<undefined>();
      try {
        bufferQueryAnswer(
          answer,
          // Refuse during item admission, before the final envelope is assembled.
          QUERY_ANSWER_BYTES_HELD / 4 - Buffer.byteLength(body) + 1024,
          controller.signal,
        );
        const held = queryAnswerBytesInFlight();
        const before = await migrator.query<{ id: string }>(
          "select coalesce(max(id), 0)::text as id from audit_event where principal_id = $1",
          [principal().id],
        );
        unblock = await holdAudit(true);
        const reserved = Promise.withResolvers<undefined>();
        queryAudited = (event) => {
          if (event.status === "ok" && Number(event.rows) > 1)
            reserved.resolve(undefined);
        };
        // Hold the last query until an earlier item's buffer is reserved.
        beforeRows = (aql) =>
          aql === batch[2]?.params.arguments.aql
            ? admitted.promise
            : Promise.resolve();
        let responded = false;
        queryObjects(Buffer);
        const baseline = process.memoryUsage().arrayBuffers;
        pending = batchPost(batch).then((response) => {
          responded = true;
          return response;
        });
        await giveUp(
          Promise.race([reserved.promise, pending]),
          "First mixed-batch answer was not reserved",
        );
        expect(queryAnswerBytesInFlight()).toBeGreaterThan(held + 64 * 1024);
        admitted.resolve(undefined);
        await auditWaiting();

        queryObjects(Buffer);
        const retained = process.memoryUsage().arrayBuffers - baseline;
        expect(retained).toBeLessThan(Buffer.byteLength(body));
        expect(retained).toBeLessThan(64 * 1024);
        expect(queryAnswerBytesInFlight()).toBe(held);
        expect(responded).toBe(false);
        await unblock();
        const refused = await pending;
        expect(refused.status).toBe(200);
        expect(lastHeaders["retry-after"]).toBe("21");
        expect(refused.text).toContain("answer_budget_full");
        const responseRows = await migrator.query<AuditRow>(
          "select resource_id, dataset, aql_hash from audit_event where request_id = $1 and action = 'query_response' order by resource_id",
          [lastHeaders["x-request-id"]],
        );
        expect(responseRows.rows.map((row) => row.resource_id)).toEqual([
          "mcp:number:1",
          "mcp:number:2",
          "mcp:number:3",
          "mcp:number:4",
        ]);
        expect(
          responseRows.rows.every(
            (row) =>
              row.dataset === "ecommerce_sales" &&
              /^[a-f0-9]{64}$/.test(row.aql_hash),
          ),
        ).toBe(true);
        expect(
          z.array(z.unknown()).parse(JSON.parse(refused.text))[0],
        ).toMatchObject({
          jsonrpc: "2.0",
          id: 1,
          error: {
            data: budgetDetail,
          },
        });
        await expect.poll(queryAnswerBytesInFlight).toBe(held);
        const dropped = await migrator.query<{ count: number }>(
          "select count(*)::int as count from audit_event where principal_id = $1 and id > $2 and action = 'query' and status = 'answer_budget_full'",
          [principal().id, before.rows[0]?.id],
        );
        expect(dropped.rows).toEqual([{ count: 3 }]);
      } finally {
        beforeRows = undefined;
        queryAudited = undefined;
        admitted.resolve(undefined);
        controller.abort();
        try {
          await unblock?.();
        } finally {
          await pending;
        }
      }
      expect(queryAnswerBytesInFlight()).toBe(0);
    });
    it("accounts an error-only query batch", async () => {
      const failed = [1, 2].map((id) =>
        rpc(id, "explore { measures { no_such_measure } }"),
      );
      const controller = new AbortController();
      const answer = await createQueryService(queryDeps).queryDataset(
        principal(),
        { dataset: "ecommerce_sales", aql: small },
      );
      try {
        bufferQueryAnswer(
          answer,
          QUERY_ANSWER_BYTES_HELD / 4,
          controller.signal,
        );
        for (let index = 0; index < 4; index++)
          bufferQueryAnswer(answer, 32768, controller.signal);
        const before = await migrator.query<{ id: string }>(
          "select coalesce(max(id), 0)::text as id from audit_event",
        );
        const response = await batchPost(failed);
        expect(response.status).toBe(200);
        expect(response.text).toContain("answer_budget_full");
        const rows = await migrator.query<
          Record<"request_id" | "action", string> & { statuses: string[] }
        >(
          "select request_id, action, array_agg(status order by status) as statuses from audit_event where principal_id = $1 and id > $2 and action in ('query', 'query_response') group by request_id, action",
          [principal().id, before.rows[0]?.id],
        );
        const service = rows.rows.filter((row) => row.action === "query");
        expect(service).toHaveLength(2);
        expect(
          service.every(
            (row) =>
              row.request_id !== lastHeaders["x-request-id"] &&
              row.statuses.join() === "decided,invalid_query",
          ),
        ).toBe(true);
        expect(
          rows.rows.filter((row) => row.action === "query_response"),
        ).toEqual([
          {
            request_id: lastHeaders["x-request-id"],
            action: "query_response",
            statuses: ["answer_budget_full", "answer_budget_full"],
          },
        ]);
        await migrator.query(
          "create function fail_query_response() returns trigger language plpgsql as $$ begin if new.action = 'query_response' then raise exception 'planted drop audit failure'; end if; return new; end $$; create trigger fail_query_response before insert on audit_event for each row execute function fail_query_response()",
        );
        const held = queryAnswerBytesInFlight();
        try {
          for (const body of [rpc(1, small), [rpc(1, small), rpc(2, small)]]) {
            errors.length = 0;
            const refused = await batchPost(body);
            expect(refused.status).toBe(200);
            expect(refused.text).toContain('"unavailable"');
            expect(refused.text).not.toContain("sql_hash");
            expect(queryAnswerBytesInFlight()).toBe(held);
            expect(errors.join()).toContain("planted drop audit failure");
          }
        } finally {
          await migrator.query(
            "drop trigger fail_query_response on audit_event",
          );
          await migrator.query("drop function fail_query_response()");
        }
      } finally {
        controller.abort();
      }
      await expect.poll(queryAnswerBytesInFlight).toBe(0);
    });
  }
  if (mode === "rest")
    for (const rate of [512, 256, 64]) {
      it(`enforces the minimum send rate at ${String(rate)} KiB/s with a controlled clock`, async () => {
        pacedNow = 0;
        pacedBytes = 0;
        let response: IncomingMessage | undefined;
        try {
          response = await slow("/paced");
          const outgoing = fastOutgoing;
          if (outgoing === undefined) throw new Error("No paced response");
          response.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code !== "ECONNRESET") throw error;
          });
          expect(response.statusCode).toBe(200);
          pacedNow = 4999;
          pacedBytes = Math.floor((rate * 1024 * pacedNow) / 1000);
          await vi.advanceTimersByTimeAsync(1000);
          expect(outgoing.destroyed).toBe(false);
          pacedNow = 5000;
          pacedBytes = rate * 1024 * 5;
          await vi.advanceTimersByTimeAsync(1000);
          expect(outgoing.destroyed).toBe(rate < 256);
          if (rate >= 256) {
            pacedNow = 15000;
            pacedBytes = rate * 1024 * 15;
            await vi.advanceTimersByTimeAsync(1000);
            expect(outgoing.destroyed).toBe(false);
            const finished = once(outgoing, "finish");
            releaseSend?.();
            response.resume();
            await finished;
            expect(outgoing.writableFinished).toBe(true);
          }
          await expect
            .poll(queryAnswerBytesInFlight, { timeout: 30_000 })
            .toBe(0);
        } finally {
          vi.useRealTimers();
          vi.restoreAllMocks();
          response?.destroy();
        }
      }, 60_000);
    }
  for (const fails of [false, true])
    it(`${mode} releases a disconnected answer during its audit and ${fails ? "logs the audit cause" : "swallows only the abort"}`, async () => {
      if (fails) {
        await migrator.query(
          "create function query_memory_failure() returns trigger language plpgsql as $$ begin if new.action = 'query' and new.status = 'ok' then raise exception 'query memory audit failed'; end if; return new; end $$",
        );
        await migrator.query(
          "create trigger zzz_query_memory_failure before insert on audit_event for each row execute function query_memory_failure()",
        );
      }
      const before = completed;
      const unblock = await holdAudit(false);
      const input = send(large(mode === "rest" ? 330 : 65));
      const client = request(`${origin}/fast${input.path}`, {
        method: "POST",
        headers: input.headers,
      });
      client.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET") throw error;
      });
      client.end(input.body);
      try {
        await auditWaiting();
        expect(queryAnswerBytesInFlight()).toBeGreaterThan(0);
        client.destroy();
        await expect.poll(queryAnswerBytesInFlight).toBe(0);
        await unblock();
        await expect.poll(() => completed).toBe(before + 1);
        if (fails)
          await expect
            .poll(() => errors.join("\n"))
            .toContain("query memory audit failed");
        else expect(errors).toEqual([]);
      } finally {
        client.destroy();
        await unblock();
        if (fails) {
          await migrator.query(
            "drop trigger zzz_query_memory_failure on audit_event",
          );
          await migrator.query("drop function query_memory_failure()");
        }
      }
    });
}

const principal = () => ({
  kind: "person" as const,
  id: String(identity.claims.sub),
  roles: ["viewer"],
  attributes: {},
  via: "api" as const,
  client_id: null,
});

async function holdAudit(dropped: boolean) {
  const connection = await migrator.connect();
  const hold = { connection, active: true };
  auditHold = hold;
  await connection.query(`create or replace function query_memory_audit_wait() returns trigger language plpgsql as $$ begin if new.action = 'query' and new.status in ('ok', 'answer_budget_full') then
          perform pg_advisory_xact_lock(hashtext(new.principal_id) + case when new.status = 'ok' then 0 else 1 end);
        end if; return new; end $$`);
  await connection.query(
    "drop trigger if exists query_memory_audit_wait on audit_event",
  );
  await connection.query(
    "create trigger query_memory_audit_wait before insert on audit_event for each row execute function query_memory_audit_wait()",
  );
  await connection.query("select pg_advisory_lock(hashtext($1) + $2::int)", [
    principal().id,
    dropped ? 1 : 0,
  ]);
  auditStatus = dropped ? "answer_budget_full" : "ok";
  auditEntered = Promise.withResolvers<undefined>();
  return () => releaseAuditHold(hold);
}
const auditWaiting = async (count = 1) => {
  await giveUp(
    (async () => {
      await auditEntered.promise;
      await expect
        .poll(
          async () => {
            const result = await migrator.query<{ count: number }>(
              "select count(*)::int as count from pg_locks where locktype = 'advisory' and not granted and pid in (select pid from pg_stat_activity where application_name = $1)",
              [basename(root)],
            );
            return result.rows[0]?.count;
          },
          { timeout: 30_000 },
        )
        .toBeGreaterThanOrEqual(count);
    })(),
    "Audit did not reach its held advisory lock within 30 seconds",
  );
};

for (const dropped of [false, true])
  it(`accounts an answer during ${dropped ? "refusal" : "result"} audit waits`, async () => {
    const controller = new AbortController();
    const queries = createQueryService(queryDeps);
    let reference: WeakRef<Buffer> | undefined;
    let size = 0;
    let unblock: (() => Promise<void>) | undefined;
    let pending: Promise<string> | undefined;
    let inprocess: Promise<unknown> | undefined;
    try {
      if (dropped)
        bufferQueryAnswer(
          queries.responseContext(principal()),
          QUERY_ANSWER_BYTES_HELD / 4,
          controller.signal,
        );
      const held = queryAnswerBytesInFlight();
      unblock = await holdAudit(dropped);
      const input = {
        dataset: "ecommerce_sales",
        aql: large(65),
        limit: 1000,
        page_size: 200,
      };
      pending = queries
        .queryDataset(principal(), input, {
          responseSignal: controller.signal,
          prepareAnswer(answer, heldSignal = controller.signal) {
            const body = Buffer.from(JSON.stringify(answer));
            size = body.byteLength;
            reference = new WeakRef(body);
            return bufferQueryAnswer(answer, size, heldSignal);
          },
        })
        .then(
          () => "ok",
          () => "refused",
        );
      await auditWaiting();
      expect(size).toBeGreaterThan(1024 * 1024);
      expect(queryAnswerBytesInFlight()).toBe(held + (dropped ? 0 : 2 * size));
      queryObjects(Buffer);
      expect(reference?.deref()).toBeUndefined();
      if (!dropped) {
        auditEntered = Promise.withResolvers<undefined>();
        inprocess = queries.queryDataset(principal(), input);
        await auditWaiting(2);
        expect(queryAnswerBytesInFlight()).toBe(4 * size);
        controller.abort();
        expect(queryAnswerBytesInFlight()).toBe(2 * size);
      }
    } finally {
      controller.abort();
      try {
        await unblock?.();
      } finally {
        await Promise.all([pending, inprocess]);
      }
    }
    expect(await pending).toBe("refused");
    expect(queryAnswerBytesInFlight()).toBe(0);
  });
it("releases after a real result-audit failure and at in-process serialization on success or error", async () => {
  const failingPool = new pg.Pool({
    connectionString: roleUrl("audit_writer"),
  });
  const engine = queryDeps.engine;
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= failingPool.end());
  const queries = createQueryService({
    ...queryDeps,
    audit: createAuditLog(failingPool, pool),
    engine: {
      ...engine,
      queryRows: async (...args) => {
        const answer = await engine.queryRows(...args);
        await close();
        return answer;
      },
    },
  });
  try {
    await expect(
      queries.queryDataset(principal(), {
        dataset: "ecommerce_sales",
        aql: small,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(queryAnswerBytesInFlight()).toBe(0);
  } finally {
    await close();
  }
  await expect(
    refuseQueryAnswers([{}], new AnswerBudgetFull(1024, 1, false)),
  ).rejects.toThrow("Query answer has no audit context");
  const context = queries.responseContext(principal());
  await expect(
    refuseQueryAnswers([context], new AnswerBudgetFull(1024, 1, false)),
  ).rejects.toMatchObject({ status: 503, code: "unavailable" });
  for (const throws of [false, true]) {
    const controller = new AbortController();
    const work = withQueryResponse(
      undefined,
      controller.signal,
      async (responseSignal) => {
        const answer = await createQueryService(queryDeps).queryDataset(
          principal(),
          { dataset: "ecommerce_sales", aql: small },
          { responseSignal },
        );
        expect(queryAnswerBytesInFlight()).toBe(0);
        if (throws) throw new Error("serialization failed");
        return Response.json(answer);
      },
    );
    if (throws) await expect(work).rejects.toThrow("serialization failed");
    else expect((await work).status).toBe(200);
    expect(queryAnswerBytesInFlight()).toBe(0);
  }
});
it("serializes only answer-size refusals into MCP text", async () => {
  for (const code of [
    "answer_budget_full",
    "answer_over_share",
    "answer_too_large",
  ] as const) {
    const error = new ServiceError(400, code, "Answer refused.", 37, {
      value: 1024,
      suggestion: "Lower limit to 1.",
    });
    const result = await toolResult(toolContext, () => Promise.reject(error));
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent) },
    ]);
    if (code === "answer_budget_full")
      expect(result.structuredContent?.retry_after_seconds).toBe(37);
  }
});
it("keeps denied and missing dataset MCP text unchanged", async () => {
  const queries = createQueryService(queryDeps);
  const caller = { ...principal(), roles: [] };
  for (const dataset of ["ecommerce_sales", "missing_dataset"]) {
    const result = await toolResult(toolContext, () =>
      queries.queryDataset(caller, { dataset, aql: small }),
    );
    expect(JSON.stringify(result.content)).toBe(
      '[{"type":"text","text":"No dataset by that name is available to you. Ask for the list of datasets you can use."}]',
    );
  }
});
it.each([false, true])(
  "keeps small answers outside full shares (batch: %s)",
  smallPoolPressure,
);
async function smallPoolPressure(batch: boolean) {
  const queries = createQueryService(queryDeps);
  const controller = new AbortController();
  const input = {
    dataset: "ecommerce_sales",
    aql: large(10),
    limit: 1,
    page_size: 1000,
  };
  const sample = await queries.queryDataset(principal(), input, {
    prepareAnswer(answer, signal) {
      Object.defineProperty(answer.result.records, Symbol.iterator, {
        configurable: true,
        get() {
          throw new Error("small reservation measured rows");
        },
      });
      const release = bufferQueryAnswer(answer, 1024, signal);
      Reflect.deleteProperty(answer.result.records, Symbol.iterator);
      return release;
    },
  });
  const rowBytes =
    Buffer.byteLength(JSON.stringify(sample.result.records[0])) + 1;
  const fixedBytes = Buffer.byteLength(JSON.stringify(sample)) - rowBytes;
  input.limit = Math.floor((30 * 1024 - fixedBytes) / rowBytes);
  const unblock = await holdAudit(batch);
  let pending: Promise<unknown> | undefined;
  const start = (
    await migrator.query<{ id: string }>(
      "select coalesce(max(id), 0)::text as id from audit_event",
    )
  ).rows[0]?.id;
  const before = built;
  const ready = Promise.withResolvers<undefined>();
  let audited = 0;
  onTestFailed(({ task }) => {
    for (const error of task.result?.errors ?? [])
      error.message += `\nAudited ${String(audited)}/32 query preparations; built ${String(built - before)}/32.`;
  });
  queryAudited = (event) => {
    if (event.status === "ok" || event.status === "answer_budget_full") {
      audited++;
      if (audited === 32) ready.resolve(undefined);
    }
  };
  try {
    for (const id of ["full_one", "full_two"])
      bufferQueryAnswer(
        queries.responseContext({ ...principal(), id }),
        QUERY_ANSWER_BYTES_HELD / 4,
        controller.signal,
      );
    pending = batch
      ? batchPost(
          Array.from({ length: 32 }, (_, id) => rpc(id, large(10), 200)),
        )
      : Promise.all(
          Array.from({ length: 32 }, (_, id) =>
            batchPost(rpc(id, large(10), 200)),
          ),
        );
    await ready.promise;
    expect(built).toBe(before + 32);
    await auditWaiting();
    if (batch) expect(queryAnswerBytesInFlight()).toBe(QUERY_ANSWER_BYTES_HELD);
    else {
      const smallHeld = queryAnswerBytesInFlight() - QUERY_ANSWER_BYTES_HELD;
      expect(smallHeld).toBeGreaterThan(200 * 1024);
      expect(smallHeld).toBeLessThanOrEqual(256 * 1024);
    }
    for (const query of [
      { dataset: input.dataset, aql: small, limit: 1 },
      input,
    ]) {
      await expect(
        queries.queryDataset(
          { ...principal(), id: String(other.claims.sub) },
          query,
          {
            responseSignal: controller.signal,
            prepareAnswer(answer, signal) {
              const charge = Buffer.byteLength(JSON.stringify(answer)) * 2;
              expect(charge).toBeLessThanOrEqual(64 * 1024);
              if (query === input) expect(charge).toBeGreaterThan(59 * 1024);
              return bufferQueryAnswer(answer, charge / 2, signal);
            },
          },
        ),
      ).resolves.toHaveProperty("sql_hash");
    }
    if (batch) {
      await unblock();
      const response = z
        .object({ status: z.literal(200), text: z.string() })
        .parse(await pending);
      const errors = z
        .array(
          z.object({
            id: z.number(),
            error: z.object({
              data: z.object({ code: z.literal("answer_budget_full") }),
            }),
          }),
        )
        .parse(JSON.parse(response.text));
      expect(errors.map((error) => error.id).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 32 }, (_, id) => id),
      );
      expect(
        (
          await migrator.query(
            "select count(*)::int as count from audit_event where id > $1 and principal_id = $2 and action = 'query_response' and status = 'answer_budget_full'",
            [start, principal().id],
          )
        ).rows,
      ).toEqual([{ count: 32 }]);
    }
  } finally {
    queryAudited = undefined;
    controller.abort();
    try {
      await unblock();
    } finally {
      await pending;
    }
  }
  expect(queryAnswerBytesInFlight()).toBe(0);
}

it("returns measured over-share limits and bounded, typed response audit identities", async () => {
  const queries = createQueryService(queryDeps);
  const input = {
    dataset: "ecommerce_sales",
    aql: large(5000),
    limit: 1000,
    page_size: 1000,
  };
  for (const rpcId of [1, "1", "unsafe\n" + "x".repeat(100), undefined]) {
    const requestId = crypto.randomUUID();
    const context = queries.responseContext(principal(), requestId, {
      input,
      rpcId,
    });
    const controller = new AbortController();
    controller.abort();
    const release = bufferQueryAnswer(context, 1024, controller.signal);
    await refuseQueryAnswers([release], new AnswerBudgetFull(1024, 1, false));
    const { rows } = await migrator.query<AuditRow>(
      "select resource_id, dataset, aql_hash from audit_event where request_id = $1 and action = 'query_response'",
      [requestId],
    );
    expect(rows).toHaveLength(1);
    const id = rows[0]?.resource_id;
    if (rpcId === undefined) expect(id).toBe("rest");
    else if (typeof rpcId === "number" || rpcId === "1")
      expect(id).toBe(`mcp:${typeof rpcId}:1`);
    else expect(id).toMatch(/^mcp:string:.*[a-f0-9]{64}$/);
  }
  const options = {
    answerMaxBytes: 16 * 1024 * 1024,
    prepareAnswer: (answer: QueryAnswer, signal?: AbortSignal) =>
      bufferQueryAnswer(
        answer,
        Buffer.byteLength(JSON.stringify(successfulToolResult(answer))),
        signal,
      ),
  };
  const failure: unknown = await queries
    .queryDataset(principal(), input, options)
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: "answer_over_share",
    status: 400,
    field: "answer_bytes",
  });
  if (!(failure instanceof ServiceError)) throw failure;
  const charge = Number(failure.value) * 2;
  expect(failure.rule).toContain(`charges ${String(charge)} bytes`);
  expect(failure.rule).toContain(String(QUERY_ANSWER_BYTES_HELD / 2));
  expect(failure.rule).toContain("capped at 256 KiB per principal");
  expect(failure.suggestion).not.toContain("batch");
  const limit = Number(failure.suggestion?.match(/limit to ([0-9]+)/)?.[1]);
  expect(limit).toBeGreaterThan(1);
  await expect(
    queries.queryDataset(principal(), { ...input, limit }, options),
  ).resolves.toHaveProperty("sql_hash");
});
for (const cap of [2, 8])
  it(`pages a 50,000-row wide stored result inside the ${String(cap)} MiB transport cap`, async () => {
    const answer = await createQueryService(queryDeps).queryDataset(
      principal(),
      {
        dataset: "ecommerce_inventory",
        aql: `dimension fct_ecommerce_high_level__variant_days.payload = '${"x".repeat(1000)}'; explore { dimensions { fct_ecommerce_high_level__variant_days.variant_day_sk, fct_ecommerce_high_level__variant_days.payload } filters { fct_ecommerce_high_level__variant_days.calendar_date >= @2026-10-01 } }`,
        limit: 50000,
      },
      { answerMaxBytes: cap * 1024 * 1024 },
    );
    expect(answer.total_rows).toBe(50000);
    expect(answer.result.records).toHaveLength(100);
    expect(
      Buffer.byteLength(JSON.stringify(answer)) * (cap === 2 ? 2 : 1) + 1024,
    ).toBeLessThan(cap * 1024 * 1024);
    expect(queryAnswerBytesInFlight()).toBe(0);
    expect(
      (
        await pool.query("select total_rows from query_result where id = $1", [
          answer.result_id,
        ])
      ).rows,
    ).toEqual([{ total_rows: 50000 }]);
  });

it("cuts REST POST and GET at two MiB of store rows before serializing a wide page", async () => {
  pageReads = [];
  const sort = "fct_orders_base__order_lines->payload:asc";
  try {
    const post = await fetch(`${origin}/api/v1/query`, {
      method: "POST",
      headers: {
        host: "localhost:3000",
        cookie: identity.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        aql: large(65).replace(
          "'" + "x".repeat(8500) + "'",
          "lpad('', 99000, 'x')",
        ),
        limit: 1000,
        page_size: 1000,
        sort,
      }),
    });
    expect(pageReads[0]).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(post.status, post.status === 200 ? "" : await post.text()).toBe(200);
    const answer = z
      .object({
        result_id: z.string(),
        total_rows: z.number(),
        next_cursor: z.string(),
      })
      .parse(await post.json());
    expect(answer.total_rows).toBe(1000);
    const get = await fetch(
      `${origin}/api/v1/query-results/${answer.result_id}?page_size=1000&cursor=${answer.next_cursor}&sort=${encodeURIComponent(sort)}`,
      { headers: { host: "localhost:3000", cookie: identity.cookie } },
    );
    expect(pageReads[1]).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(get.status).toBe(200);
    await get.arrayBuffer();
    expect(pageReads).toHaveLength(2);
    for (const bytes of pageReads) {
      expect(bytes).toBeGreaterThan(99000);
      expect(bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    }
  } finally {
    pageReads = undefined;
  }
});

it("refuses an MCP page over two MiB and removes the stored result", async () => {
  const who = await connect();
  const aql = large(65)
    .replace("'" + "x".repeat(8500) + "'", `lpad('', 600000, '"')`)
    .replace("oli_00002001", "oli_00000002");
  const response = await batchPost(rpc(1, aql, 1), who);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.text)).toMatchObject({
    result: {
      isError: true,
      structuredContent: {
        code: "answer_too_large",
        rule: "MCP pages are at most 2 MiB (2,097,152 bytes) serialized.",
      },
    },
  });
  expect(
    (
      await pool.query("select id from query_result where principal_id = $1", [
        who.claims.sub,
      ])
    ).rows,
  ).toEqual([]);
});

it("cancels the real engine when its explicit response signal closes", async () => {
  const controller = new AbortController();
  const before = calls;
  const work = createQueryService(queryDeps).queryDataset(
    principal(),
    { dataset: "ecommerce_sales", aql: large(), limit: 50000 },
    { responseSignal: controller.signal },
  );
  const failed = expect(work).rejects.toMatchObject({
    name: "AbortError",
  });
  try {
    await expect.poll(() => calls).toBe(before + 1);
    expect(queryAnswerBytesInFlight()).toBe(0);
  } finally {
    controller.abort();
    await failed;
  }
  expect(queryAnswerBytesInFlight()).toBe(0);
});

it("bounds a stalled CSV by backpressure and the same minimum send rate", async () => {
  const stored = await createQueryService(queryDeps).queryDataset(principal(), {
    dataset: "ecommerce_inventory",
    aql: `dimension fct_ecommerce_high_level__variant_days.payload = '${"x".repeat(1000)}'; explore { dimensions { fct_ecommerce_high_level__variant_days.variant_day_sk, fct_ecommerce_high_level__variant_days.payload } filters { fct_ecommerce_high_level__variant_days.calendar_date >= @2026-10-01 } }`,
    limit: 50000,
  });
  let outgoing: ServerResponse | undefined;
  let initial = 0;
  let firstWrite = true;
  let stalled = false;
  let wroteWhileStalled = false;
  const headerBytes = Buffer.byteLength(
    csvLine(stored.columns.map((column) => column.name)),
  );
  pacedNow = 0;
  vi.spyOn(performance, "now").mockImplementation(() => pacedNow);
  const path = `/api/v1/query-results/${stored.result_id}.csv`;
  const capture = (incoming: IncomingMessage, response: ServerResponse) => {
    if (incoming.url !== path) return;
    outgoing = response;
    const socket = response.socket;
    if (socket === null) return;
    initial = socket.bytesWritten;
    response.write = new Proxy(response.write.bind(response), {
      apply(target, receiver, args) {
        if (firstWrite) {
          firstWrite = false;
          // The client gets HTTP headers. Every body write starts corked.
          response.flushHeaders();
          socket.cork();
        }
        if (stalled) wroteWhileStalled = true;
        const canContinue = Boolean(Reflect.apply(target, receiver, args));
        stalled ||= !canContinue;
        return canContinue;
      },
    });
  };
  server?.prependListener("request", capture);
  const receiving = new Promise<IncomingMessage>((resolve, reject) => {
    const client = request(
      `${origin}${path}`,
      { headers: { host: "localhost:3000", cookie: identity.cookie } },
      resolve,
    );
    client.on("error", reject);
    client.end();
  });
  let ready = false;
  void receiving.then(
    () => {
      ready = true;
    },
    () => {
      ready = true;
    },
  );
  // Hono yields with a zero-delay timer while pre-reading an async CSV stream.
  await expect
    .poll(async () => {
      await vi.advanceTimersByTimeAsync(0);
      return ready;
    })
    .toBe(true);
  const response = await receiving;
  response.pause();
  response.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "ECONNRESET") throw error;
  });
  try {
    expect(response.statusCode).toBe(200);
    expect(queryAnswerBytesInFlight()).toBe(0);
    const socket = outgoing?.socket;
    if (!socket) throw new Error("No stalled CSV socket");
    await expect.poll(() => outgoing?.writableNeedDrain).toBe(true);
    // Let a reader that ignores backpressure consume rows before checking it.
    await new Promise((resolve) => realTimeout(resolve, 2000));
    expect(stalled).toBe(true);
    expect(wroteWhileStalled).toBe(false);
    const queuedBytes = socket.writableLength;
    expect(queuedBytes).toBeGreaterThan(0);
    // The CSV header and one 4 MiB store chunk, each with HTTP chunk framing.
    expect(queuedBytes).toBeLessThanOrEqual(headerBytes + 4 * 1024 * 1024 + 24);
    // Separate the rate decision from the host's socket buffer size.
    const written = vi
      .spyOn(socket, "bytesWritten", "get")
      .mockReturnValue(initial + 256 * 1024 * 30);
    pacedNow = 30_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(outgoing?.destroyed).toBe(false);
    written.mockReturnValue(initial + 256 * 1024 * 30 - 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(outgoing?.destroyed).toBe(true);
    await expect
      .poll(
        async () =>
          (
            await migrator.query(
              "select id from audit_event where resource_id = $1 and status = 'interrupted'",
              [stored.result_id],
            )
          ).rowCount,
      )
      .toBe(1);
    expect(outgoing?.writableFinished).toBe(false);
    const audit = await migrator.query<{ rows: number; bytes: string }>(
      "select rows, bytes from audit_event where resource_id = $1 and status = 'interrupted'",
      [stored.result_id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(Number(audit.rows[0]?.rows)).toBeLessThan(50000);
    // The store can yield at most one 4 MiB chunk ahead of the writable.
    expect(
      Number(audit.rows[0]?.bytes),
      `Stalled socket queued ${String(queuedBytes)} bytes`,
    ).toBeLessThanOrEqual(queuedBytes + 4 * 1024 * 1024);
  } finally {
    response.destroy();
    server?.removeListener("request", capture);
  }
});

it("reserves twice the final buffer and audits a dropped answer distinctly", async () => {
  expect(QUERY_ANSWER_BYTES_HELD).toBe(16 * 1024 * 1024);
  const queries = createQueryService(queryDeps);
  const answer = await queries.queryDataset(principal(), {
    dataset: "ecommerce_sales",
    aql: small,
  });
  const controller = new AbortController();
  const body = Buffer.alloc(QUERY_ANSWER_BYTES_HELD / 4);
  try {
    bufferQueryAnswer(answer, body.byteLength, controller.signal);
    expect(queryAnswerBytesInFlight()).toBe(2 * body.byteLength);
    await expect(
      createQueryService(queryDeps).queryDataset(
        principal(),
        { dataset: "ecommerce_sales", aql: small },
        {
          responseSignal: controller.signal,
          prepareAnswer: (answer) =>
            bufferQueryAnswer(answer, 32769, controller.signal),
        },
      ),
    ).rejects.toMatchObject({
      code: "answer_budget_full",
      status: 503,
      retryAfter: 21,
      cause: { name: "AnswerBudgetFull" },
    });
    const { rows } = await migrator.query(
      "select status from audit_event where principal_id = $1 order by id desc limit 1",
      [principal().id],
    );
    expect(rows).toEqual([{ status: "answer_budget_full" }]);
    expect(queryAnswerBytesInFlight()).toBe(2 * body.byteLength);
  } finally {
    controller.abort();
  }
  expect(queryAnswerBytesInFlight()).toBe(0);
});
