import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "../services/ui.js";
import { createQueryResultLinks } from "../services/query-result-links.js";
import {
  createQueryResultStore,
  csvLine,
} from "../services/query-results-store.js";
import { z } from "zod";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { queryObjects } from "node:v8";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import {
  createServer as createTcpServer,
  connect as connectTcp,
} from "node:net";
import {
  existsSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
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
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import {
  auth,
  BASE,
  connect,
  type Connection,
  migrator,
  pool,
} from "../../test/mcp-harness.js";
import {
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
/**
 * The order lines from one day up to, not including, another. A line's id
 * begins with its order's date, and a closed day of the sample never changes.
 */
const orderLines = (from: string, until: string) =>
  `filters { fct_orders_base__order_lines.order_line_id >= 'oli_${from}', fct_orders_base__order_lines.order_line_id < 'oli_${until}' }`;
/** About 2,100 lines, more than the 1,000 rows most queries here ask for. */
const manyOrderLines = orderLines("20260101", "20260501");
/**
 * One row per order line with `values` as its payload columns. The api refuses
 * a quoted run over 4096 bytes or 16 KiB of them in one query
 * (`aql-literals.ts`), so a wider row splits its payload over several ad hoc
 * dimensions; one value reads as the single `payload` dimension.
 */
const payloadRows = (values: string[], filter = "") => {
  const names = values.map(
    (_, index) =>
      `fct_orders_base__order_lines.payload${index === 0 ? "" : `_${String(index + 1)}`}`,
  );
  return `${values.map((value, index) => `dimension ${names[index] ?? ""} = '${value}';\n`).join("")}explore { dimensions { fct_orders_base__order_lines.order_line_id, ${names.join(", ")} }
${filter} }`;
};
/** `total` copies of `char` in pieces of at most 4000, near equal. */
const pieces = (char: string, total: number) => {
  const count = Math.ceil(total / 4000);
  return Array.from({ length: count }, (_, index) =>
    char.repeat(Math.floor(total / count) + (index < total % count ? 1 : 0)),
  );
};
const large = (width = 330) =>
  payloadRows(
    pieces("x", width === 65 ? 8500 : width === 330 ? 3300 : width),
    [65, 330, 5000].includes(width) ? manyOrderLines : "",
  );

beforeAll(async () => {
  fixture = await warmAnfraFixture();
  identity = await connect();
  other = await connect();
  writeProjectCatalog(root, {
    datasets: [
      { name: "ecommerce_sales", tags: ["domain:sales"], template: null },
      {
        name: "ecommerce_inventory",
        tags: ["domain:inventory"],
        template: null,
      },
    ],
  });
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
      ...eachRun(engine, async (run, ...args) => {
        calls += 1;
        await beforeRows?.(args[1].aql);
        const answer = await run(...args);
        built++;
        // Keep send probes near one share while stored cell pages remain bounded.
        const [column] = answer.queryColumns;
        if (column && args[1].aql === large())
          column.label = "m".repeat(1800000);
        // A nontrivial label makes repeated metadata count against the wire-byte probe.
        if (column && pageReads) column.label = "m".repeat(5000);
        // Clock metadata must not change an otherwise identical buffer's size.
        return { ...answer, timings: { steps: [], end_ms: 0 } };
      }),
      timeoutMs: 30_000,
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
  const clients: IncomingMessage[] = [];
  const probeName = `${basename(resolve("../.."))}-probe`;
  host.post("/probe", async (c) => {
    const input = await c.req.json<{
      path: string;
      headers: Record<string, string>;
      body: string;
      read?: boolean;
      cancel?: boolean;
    }>();
    if (input.cancel) {
      for (const client of clients) client.destroy();
      return c.json({});
    }
    const port = execFileSync("docker", ["port", probeName, "3000/tcp"], {
      encoding: "utf8",
    })
      .trim()
      .split(":")
      .at(-1);
    let bytes = 0;
    const status = await new Promise<number | undefined>((done, fail) => {
      const client = request(
        `http://127.0.0.1:${String(port)}${input.path}`,
        { method: "POST", headers: input.headers, agent: false },
        (response) => {
          clients.push(response);
          if (input.read) {
            response.on("data", (chunk: Buffer) => {
              bytes += chunk.byteLength;
            });
            response.resume();
            response.once("end", () => {
              done(response.statusCode);
            });
          } else {
            response.pause();
            done(response.statusCode);
          }
          response.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code !== "ECONNRESET") fail(error);
          });
        },
      );
      client.on("error", fail);
      client.end(input.body);
    });
    return c.json({ status, bytes });
  });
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
  if (process.env.QUERY_MEMORY_SHAPE) {
    const modules = join(state, "query-memory-build/node_modules");
    if (!existsSync(modules))
      symlinkSync("../../../apps/api/node_modules", modules, "dir");
    while (
      /probe/i.test(
        execFileSync("docker", ["ps", "--format", "{{.Names}}"]).toString(),
      )
    )
      await new Promise((done) => setTimeout(done, 1000));
    // The floor by default; QUERY_MEMORY_LIMIT and ANFRA_QUERIES_IN_FLIGHT
    // measure a host-sized api, such as 2048m with 6 slots.
    const memory = process.env.QUERY_MEMORY_LIMIT ?? "512m";
    const slots = process.env.ANFRA_QUERIES_IN_FLIGHT ?? "";
    const flags =
      `--rm --interactive --name ${probeName} -p 127.0.0.1::3000 --memory=${memory} --memory-swap=${memory} --cpus=1 --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --user=node --env=ANFRA_QUERIES_IN_FLIGHT=${slots}`.split(
        " ",
      );
    const config = {
      clientPort: address.port,
      shape: process.env.QUERY_MEMORY_SHAPE,
      workload: process.env.QUERY_MEMORY_WORKLOAD,
      root: root.replace(resolve("../.."), "/work"),
      postgres: Number(new URL(roleUrl("api_rw")).port),
      anfra: Number(fixture.url.port),
      identities: [
        identity,
        other,
        ...(await Promise.all(Array.from({ length: 7 }, () => connect()))),
      ].map(({ email, cookie, accessToken, claims }) => ({
        id: String(claims.sub),
        email,
        cookie,
        accessToken,
      })),
    };
    const command =
      'node --expose-gc test/query-memory-probe.mjs; result=$?; cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.events; exit "$result"';
    const probe = spawn(
      "docker",
      [
        "run",
        ...flags,
        "--tmpfs",
        "/tmp",
        "-v",
        `${resolve("../..")}:/work:ro`,
        "-w",
        "/work/apps/api",
        "sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c",
        "sh",
        "-c",
        command,
      ],
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    probe.stdin.end(JSON.stringify(config));
    const result: unknown = await once(probe, "exit");
    expect(result).toEqual([0, null]);
  }
}, 300_000);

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
        rpc(1, payloadRows(['"'.repeat(2500)], manyOrderLines)),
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
    engine: eachRun(engine, async (run, ...args) => {
      const answer = await run(...args);
      await close();
      return answer;
    }),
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
        aql: `dimension fct_ecommerce_high_level__variant_days.payload = '${"x".repeat(1000)}'; explore { dimensions { fct_ecommerce_high_level__variant_days.variant_day_sk, fct_ecommerce_high_level__variant_days.payload } filters { fct_ecommerce_high_level__variant_days.calendar_date >= @2026-09-01 } }`,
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
        // Each row's cells are 16,038 bytes of JSON text: the order line id
        // (20 with quotes), four payloads of 4,000 x (4,002 each), brackets
        // and four ", " separators. A 1000-row page would be about 16 MB.
        // Counting cell text only, 130 rows are 2,084,940 bytes and fit, but
        // as sent they are about 2,098,560, some 1,400 over 2 MiB: each row
        // also sends 48 or 49 bytes of framing, "ecommerce_sales", "1000",
        // its ordinal and the more flag, and the page also reads its stored
        // metadata (the 5,000-character label) and protocol messages once,
        // about 7,200 bytes. Counted as sent, 130 rows need about 1,400 bytes
        // more than the cut allows, so it keeps 129 on each page.
        aql: payloadRows(pieces("x", 16000), manyOrderLines),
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
        result: z.object({ records: z.array(z.unknown()) }),
      })
      .parse(await post.json());
    expect(answer.total_rows).toBe(1000);
    expect(answer.result.records).toHaveLength(129);
    const get = await fetch(
      `${origin}/api/v1/query-results/${answer.result_id}?page_size=1000&cursor=${answer.next_cursor}&sort=${encodeURIComponent(sort)}`,
      { headers: { host: "localhost:3000", cookie: identity.cookie } },
    );
    expect(pageReads[1]).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(get.status).toBe(200);
    expect(
      z
        .object({ result: z.object({ records: z.array(z.unknown()) }) })
        .parse(await get.json()).result.records,
    ).toHaveLength(129);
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
  // One row of 157 joined payloads of 4000 quote marks: about 628,000, which
  // escape to 1.25 MB in the stored row and over 3.6 MB in an MCP page. The
  // order line id keeps the payload from being a constant, which anfra's
  // ordered string_agg refuses to sort by.
  const aql = `dimension fct_orders_base__order_lines.payload = concat('${'"'.repeat(4000)}', fct_orders_base__order_lines.order_line_id);
explore { measures { joined: string_agg(fct_orders_base__order_lines.payload) } ${orderLines("20260801", "20260811")} }`;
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
    aql: `dimension fct_ecommerce_high_level__variant_days.payload = '${"x".repeat(1000)}'; explore { dimensions { fct_ecommerce_high_level__variant_days.variant_day_sk, fct_ecommerce_high_level__variant_days.payload } filters { fct_ecommerce_high_level__variant_days.calendar_date >= @2026-09-01 } }`,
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
