import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import {
  ANFRA_OPERATIONS,
  AnfraError,
  AnfraQueueTimeout,
  createAnfraSender,
  createAnfraStreamSender,
  createSemanticEngine,
  createEngineHealthProbe,
  ROW_CAP,
  SemanticRefusal,
  type CoreOperation,
} from "./engine.js";
import { createLogger } from "../log.js";
import type { Principal } from "../access/principal.js";
import {
  parseQueryResult,
  parseShowResult,
  parseStatusResult,
} from "./parse.js";

// Every operation of anfra 0.28.0's core API, and whether the api passes it.
// An SDK bump that adds one fails to compile here until it is decided.
const CORE_OPERATIONS = {
  "/core.cache.clean": false,
  "/core.cache.status": false,
  "/core.ingest": false,
  "/core.lineage": true,
  "/core.query": true,
  "/core.query.compile": true,
  "/core.query.export": false,
  "/core.query.validate": false,
  "/core.search": true,
  "/core.show": true,
  "/core.status": true,
  "/core.validate": true,
  "/core.version": true,
} satisfies Record<CoreOperation, boolean>;

const ANSWERS = new URL(
  "../../../../docs/decisions/anfra/answers/",
  import.meta.url,
);
function recorded(name: string): unknown {
  const file: unknown = JSON.parse(
    readFileSync(new URL(name, ANSWERS), "utf8"),
  );
  if (typeof file !== "object" || file === null || !("response" in file)) {
    throw new Error(`${name} records no response`);
  }
  return file.response;
}
const search = recorded("core.search.json");
const hits =
  typeof search === "object" && search !== null && "entities" in search
    ? search.entities
    : undefined;
const hiddenHit = {
  entity_id: "aml.dimension:hidden",
  type: "aml.dimension",
  source: "aml",
  display_name: "Hidden",
  properties: { fqn: "orders.secret", name: "secret", hidden: "True" },
};
const json = { "content-type": "application/json" };
// A stand-in for anfra, by path: its status, headers and answer. It never
// answers core.validate, and sends core.lineage on to core.ingest.
const STUB: Record<string, [number, Record<string, string>, unknown]> = {
  "/api/core.status": [200, json, recorded("core.status.json")],
  "/api/core.version": [200, json, { version: "0.18.0" }],
  "/api/core.query": [200, json, recorded("core.query.json")],
  "/api/core.search": [200, json, { entities: [hiddenHit, hits].flat() }],
  "/api/core.show": [200, json, { object: { kind: "dataset" } }],
  "/api/core.lineage": [307, { location: "/api/core.ingest" }, {}],
  "/api/core.query.compile": [
    422,
    json,
    {
      error: {
        code: "query_invalid",
        message: "compile AQL: `secret_margin` is not defined",
        details: { diagnostics: [{ message: "`secret_margin`" }] },
        request_id: "req_1",
      },
    },
  ],
};

type Received = { url: string; headers: IncomingHttpHeaders; body: string };
const received: Received[] = [];
const queryAnswer = parseQueryResult(recorded("core.query.json"), "fixture");
// Hostile strings must reach the structural and byte guards as valid text cells.
// Real date columns are exercised by parse.test.ts and the real engine tests.
queryAnswer.columns = queryAnswer.columns.map((column) => ({
  ...column,
  semantic_type: "text",
  arrow_type: { type: "utf8", label: "utf8" },
}));
const STREAM_QUERY = {
  dataset: "ecommerce_sales",
  query: "explore {}",
  lang: "aql",
};
const events = [
  { type: "compiled", sql: queryAnswer.sql, aql: queryAnswer.aql },
  {
    type: "header",
    columns: queryAnswer.columns,
    fields: queryAnswer.result.fields,
  },
  { type: "rows", records: queryAnswer.result.records },
  { type: "summary", has_more: false, timings: queryAnswer.timings },
  { type: "end", status: "succeeded" },
];
const ndjson = (items: unknown[]) =>
  items.map((item) => JSON.stringify(item)).join("\n") + "\n";
let streamResponse = (response: ServerResponse) => {
  response.end(ndjson(events));
};
let jsonResponse: ((response: ServerResponse, url: string) => void) | undefined;
const anfra = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString()));
  request.on("end", () => {
    const url = request.url ?? "";
    received.push({ url, headers: request.headers, body });
    const [status, headers, answer] = STUB[url] ?? [200, json, {}];
    if (url === "/api/core.validate") return;
    if (request.headers.accept === "application/x-ndjson") {
      response.setHeader("content-type", "application/x-ndjson");
      streamResponse(response);
      return;
    }
    if (jsonResponse !== undefined) jsonResponse(response, url);
    else response.writeHead(status, headers).end(JSON.stringify(answer));
  });
});
let anfraUrl: URL;
const principal: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};

beforeAll(async () => {
  await new Promise<void>((listening) =>
    anfra.listen(0, "127.0.0.1", listening),
  );
  const address = anfra.address();
  if (address === null || typeof address === "string") {
    throw new Error("the stand-in anfra did not open a port");
  }
  anfraUrl = new URL(`http://127.0.0.1:${String(address.port)}`);
});
afterAll(() => {
  anfra.closeAllConnections();
  anfra.close();
});
beforeEach(() => {
  received.length = 0;
  jsonResponse = undefined;
  streamResponse = (response) => {
    response.end(ndjson(events));
  };
});

async function socketClosed(closed: Promise<undefined>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("HTTP socket did not close after cancellation"));
        }, 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const options = (timeoutMs = 2000) => ({
  anfraUrl,
  timeoutMs,
  weekStarts: "monday",
});
const sent = () => received.map((request): unknown => JSON.parse(request.body));

async function refusal(call: Promise<unknown>): Promise<string> {
  const error: unknown = await call.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(SemanticRefusal);
  return error instanceof SemanticRefusal ? error.reason : "none";
}

test("the allowlist is exactly the core operations marked as passed", () => {
  const passed = Object.entries(CORE_OPERATIONS)
    .filter(([, passes]) => passes)
    .map(([operation]) => operation);
  expect([...ANFRA_OPERATIONS].sort()).toEqual(passed.sort());
});

test("an operation not on the list is refused before a request leaves", async () => {
  const send = createAnfraSender(options());
  const aql = { dataset: "ecommerce_sales", query: "x", lang: "aql" };
  expect(await refusal(send("/core.cache.clean", {}))).toBe("operation");
  expect(await refusal(send("/core.cache.status", {}))).toBe("operation");
  expect(await refusal(send("/core.ingest", {}))).toBe("operation");
  expect(await refusal(send("/core.query.validate", aql))).toBe("operation");
  expect(await refusal(send("/core.query.export", aql))).toBe("operation");
  // @ts-expect-error anfra's own /mcp is no core operation.
  expect(await refusal(send("/mcp", {}))).toBe("operation");
  // @ts-expect-error a query string is no core operation.
  expect(await refusal(send("/core.status?as=admin", {}))).toBe("operation");
  // @ts-expect-error nor is another host.
  const elsewhere = send("http://elsewhere.example/api/core.status", {});
  expect(await refusal(elsewhere)).toBe("operation");
  expect(received).toEqual([]);
});

test("a body key off the operation's list is refused, page included", async () => {
  const send = createAnfraSender(options());
  const query = { query: "explore {}", lang: "aql", page_size: 10 };
  for (const extra of [
    { page: 2 },
    { data_source: "serve" },
    { input: {} },
    { cache: { duration: "1h" } },
    { weekStartDay: "sunday" },
    { timezone: "Asia/Tokyo" },
    { "aql.compiler.version": "v2" },
    {
      input: {
        filters: [],
        conditions: [],
        sorts: [],
        dateDrills: [],
        weekStartDay: "sunday",
      },
    },
    {
      input: {
        filters: [],
        conditions: [],
        sorts: [],
        dateDrills: [],
        timezone: "Asia/Tokyo",
      },
    },
  ]) {
    const body = { ...query, ...extra };
    expect(await refusal(send("/core.query", body))).toBe("operation");
  }
  expect(
    await refusal(
      send("/core.query.compile", { query: "x", lang: "aql", page: 2 }),
    ),
  ).toBe("operation");
  expect(received).toEqual([]);
});

test("the keys anfra 0.27 and 0.28 added never leave the api", async () => {
  // call_origin names a Data App, which a server may hold to the datasets the
  // app lists; the api names none, so no caller can choose one. digests
  // describe the whole repo.
  const send = createAnfraSender(options());
  const origin = { data_app: { id: "apps/sales.html" } };
  const aql = { dataset: "ecommerce_sales", query: "x", lang: "aql" };
  expect(
    await refusal(send("/core.lineage", { targets: [], call_origin: origin })),
  ).toBe("operation");
  expect(await refusal(send("/core.show", { digests: true }))).toBe(
    "operation",
  );
  expect(await refusal(send("/core.show", { detail: "index" }))).toBe(
    "operation",
  );
  expect(
    await refusal(send("/core.query", { ...aql, call_origin: origin })),
  ).toBe("operation");
  expect(
    await refusal(send("/core.query.compile", { ...aql, call_origin: origin })),
  ).toBe("operation");
  expect(received).toEqual([]);
});

test("anfra 0.28's show digests and node pool never leave the parser", () => {
  const answer = recorded("core.show.json") as { object: object };
  const digests = { version: "1", resources: [], files: [] };
  const { object } = parseShowResult(
    { ...answer, object: { ...answer.object, digests } },
    "core.show",
  );
  expect(object).not.toHaveProperty("digests");
  const status = recorded("core.status.json") as {
    server: { sidecars: { node: { pool?: unknown } } };
  };
  expect(status.server.sidecars.node.pool).toBeDefined();
  const { server } = parseStatusResult(status, "core.status");
  expect(server.sidecars?.node).toEqual({ health: "ok" });
});

test("a language other than AQL is refused before a request leaves", async () => {
  const send = createAnfraSender(options());
  const sql = { dataset: "ecommerce_sales", query: "select 1" };
  for (const lang of ["sql", undefined]) {
    const query = send("/core.query", { ...sql, lang, page_size: 10 });
    expect(await refusal(query)).toBe("language");
    const compile = send("/core.query.compile", { ...sql, lang });
    expect(await refusal(compile)).toBe("language");
  }
  expect(received).toEqual([]);
});

test("a row limit outside 1 to 50,000 is refused before a request leaves", async () => {
  const engine = createSemanticEngine(options());
  const query = {
    dataset: "ecommerce_sales",
    aql: "explore {}",
    answerMaxBytes: 8 * 1024 * 1024,
  };
  for (const limit of [ROW_CAP.max + 1, 0, 2.5]) {
    expect(await refusal(engine.query(principal, { ...query, limit }))).toBe(
      "limit",
    );
  }
  const unpaged = { query: "explore {}", lang: "aql" };
  const send = createAnfraSender(options());
  expect(await refusal(send("/core.query", unpaged))).toBe("limit");
  expect(received).toEqual([]);

  const answered = await engine.query(principal, query);
  expect(answered.result.fields).toEqual([
    "order_month",
    "total_net_sales_excl_vat",
  ]);
  await engine.query(principal, { ...query, limit: ROW_CAP.max });
  const asked = {
    dataset: "ecommerce_sales",
    query: "explore {}",
    lang: "aql",
    input: { weekStartDay: "monday", timezone: "Etc/UTC" },
  };
  expect(sent()).toEqual([{ ...asked, page_size: ROW_CAP.default }, asked]);
});

test("query page keys and oversized JSON page sizes never leave", async () => {
  const send = createAnfraSender(options());
  for (const page of [0, 1.5, 1]) {
    expect(await refusal(send("/core.query", { ...STREAM_QUERY, page }))).toBe(
      "operation",
    );
  }
  await expect(
    send("/core.query", { ...STREAM_QUERY, page_size: 10001 }),
  ).rejects.toThrow("page size");
  expect(received).toEqual([]);
});

test("the stream sender refuses another operation, language, extra key or row cap", async () => {
  const stream = createAnfraStreamSender(options());
  expect(await refusal(stream("/core.status", STREAM_QUERY, 10001))).toBe(
    "operation",
  );
  expect(
    await refusal(
      stream("/core.query", { ...STREAM_QUERY, lang: "sql" }, 10001),
    ),
  ).toBe("language");
  for (const extra of [{ page: 2 }, { page_size: 10000 }, { input: {} }]) {
    expect(
      await refusal(
        stream("/core.query", { ...STREAM_QUERY, ...extra }, 10001),
      ),
    ).toBe("operation");
  }
  for (const cap of [0, 1.5, ROW_CAP.max + 1]) {
    await expect(stream("/core.query", STREAM_QUERY, cap)).rejects.toThrow(
      "row cap",
    );
  }
  expect(received).toEqual([]);
});

test("the stream rebuilds its request and preserves one run's complete answer", async () => {
  streamResponse = (response) => {
    const text = ndjson([
      { type: "start" },
      { type: "status", phase: "running" },
      { type: "warehouse_query", id: "1" },
      { type: "ping" },
      ...events,
    ]);
    response.write(text.slice(0, 40));
    setTimeout(() => response.end(text.slice(40)), 10);
  };
  const stream = createAnfraStreamSender({
    ...options(),
    anfraUrl: new URL("/elsewhere?as=admin", anfraUrl),
  });
  const answered = await stream("/core.query", STREAM_QUERY, 50000);
  expect(answered).toEqual({ ...queryAnswer, has_more: false });
  expect(sent()).toEqual([
    { ...STREAM_QUERY, input: { weekStartDay: "monday", timezone: "Etc/UTC" } },
  ]);
  expect(received[0]?.url).toBe("/api/core.query");
  expect(received[0]?.headers).toMatchObject({
    ...json,
    accept: "application/x-ndjson",
  });
  for (const header of ["cookie", "origin", "authorization"])
    expect(received[0]?.headers).not.toHaveProperty(header);
});

test("a stream over the row cap is cut and aborted before the server finishes", async () => {
  const closed = Promise.withResolvers<undefined>();
  streamResponse = (response) => {
    response.on("close", () => {
      closed.resolve(undefined);
    });
    response.write(ndjson(events.slice(0, 2)));
    response.write(
      ndjson([
        {
          type: "rows",
          records: Array.from({ length: 10002 }, (_, index) => [
            String(index),
            null,
          ]),
        },
      ]),
    );
  };
  const answered = await createAnfraStreamSender({
    ...options(),
    timeoutMs: 600_000,
  })("/core.query", STREAM_QUERY, 10001);
  expect(answered.result.records).toHaveLength(10001);
  expect(answered.result.records.at(-1)).toEqual(["10000", null]);
  expect(answered.has_more).toBe(true);
  await socketClosed(closed.promise);
  expect(received).toHaveLength(1);
});

const brokenStreams = {
  malformed: ["{broken\n", "anfra's answer was not valid JSON"],
  unknown: [ndjson([{ type: "unknown" }]), "unknown stream event"],
  "rows before header": [
    ndjson([events[0], events[2]]),
    "rows outside the stream header and summary",
  ],
  "missing compiled": [ndjson(events.slice(1)), "unexpected stream header"],
  "missing header": [
    ndjson([events[0], events[3]]),
    "unexpected stream summary",
  ],
  "missing summary": [
    ndjson(events.slice(0, 3)),
    "ended before its answer completed",
  ],
  "invalid records": [
    ndjson([events[0], events[1], { type: "rows", records: [[123]] }]),
    "core.query.result.records[0][0]",
  ],
  "duplicate header": [
    ndjson([events[0], events[1], events[1], ...events.slice(2)]),
    "unexpected stream header",
  ],
  "missing timings": [
    ndjson([
      events[0],
      events[1],
      events[2],
      { type: "summary", has_more: false },
      events[4],
    ]),
    "core.query.timings",
  ],
  "failed end": [
    ndjson([...events.slice(0, 4), { type: "end", status: "failed" }]),
    "query stream failed",
  ],
} satisfies Record<string, [string, string]>;
test.each(Object.entries(brokenStreams))(
  "a %s stream is refused",
  async (_name, [text, message]) => {
    streamResponse = (response) => {
      response.end(text);
    };
    await expect(
      createAnfraStreamSender(options())("/core.query", STREAM_QUERY, 50000),
    ).rejects.toThrow(message);
  },
);

test.each([4, 50000])(
  "EOF below the row cap %s without a successful end is refused",
  async (cap) => {
    streamResponse = (response) => {
      response.end(ndjson(events.slice(0, cap === 4 ? 3 : 4)));
    };
    await expect(
      createAnfraStreamSender(options())("/core.query", STREAM_QUERY, cap),
    ).rejects.toThrow("ended before its answer completed");
  },
);

test("a successful end before summary below the row cap is refused", async () => {
  streamResponse = (response) => {
    response.end(ndjson([...events.slice(0, 3), events[4]]));
  };
  await expect(
    createAnfraStreamSender(options())("/core.query", STREAM_QUERY, 4),
  ).rejects.toThrow("ended before its answer completed");
});

test.each([false, true])(
  "stream query refusals retain their status, HTTP %s",
  async (http) => {
    streamResponse = (response) => {
      if (http) response.writeHead(400).end();
      else
        response.end(
          ndjson([
            {
              type: "end",
              status: "failed",
              error: {
                status: 400,
                code: "query_invalid",
                message: "private field",
              },
            },
          ]),
        );
    };
    await expect(
      createAnfraStreamSender(options())("/core.query", STREAM_QUERY, 50000),
    ).rejects.toMatchObject({ name: "AnfraError", status: 400 });
  },
);

test("the stream has one deadline even while progress keeps arriving", async () => {
  streamResponse = (response) => {
    response.flushHeaders();
    const timer = setInterval(
      () => response.write(ndjson([{ type: "ping" }])),
      10,
    );
    response.on("close", () => {
      clearInterval(timer);
    });
  };
  await expect(
    createAnfraStreamSender(options(80))("/core.query", STREAM_QUERY, 50000),
  ).rejects.toThrow("anfra did not answer /core.query within 80 ms");
});

test("a streaming redirect is refused and never followed", async () => {
  streamResponse = (response) => {
    response.writeHead(307, { location: "/api/core.ingest" }).end();
  };
  await expect(
    createAnfraStreamSender(options())("/core.query", STREAM_QUERY, 50000),
  ).rejects.toThrow();
  expect(received.map((request) => request.url)).toEqual(["/api/core.query"]);
});

test("the stream refuses more than 32 MiB including progress events", async () => {
  streamResponse = (response) => {
    const chunk = ndjson([{ type: "ping", padding: "x".repeat(1024 * 1024) }]);
    let count = 0;
    const write = () => {
      while (count++ < 33)
        if (!response.write(chunk)) {
          response.once("drain", write);
          return;
        }
      response.end(ndjson(events));
    };
    write();
  };
  await expect(
    createAnfraStreamSender(options(10000))("/core.query", STREAM_QUERY, 50000),
  ).rejects.toThrow("byte limit");
}, 15000);

function repeatBody(
  response: ServerResponse,
  chunk: string,
  count: number,
  tail = "",
): () => number {
  let written = 0;
  const pump = () => {
    while (written < count && !response.destroyed) {
      written += 1;
      if (!response.write(chunk)) {
        response.once("drain", pump);
        return;
      }
    }
    if (!response.destroyed) response.end(tail);
  };
  pump();
  return () => written * Buffer.byteLength(chunk);
}

test.each([false, true])(
  "a 64 MiB line is refused at 8 MiB before parsing, rows event %s",
  async (rows) => {
    let written = () => 0;
    const closed = Promise.withResolvers<undefined>();
    streamResponse = (response) => {
      response.on("close", () => {
        closed.resolve(undefined);
      });
      response.write(ndjson(events.slice(0, 2)));
      if (rows) response.write('{"type":"rows","records":[');
      const chunk = rows ? '["1"],'.repeat(10000) : "x".repeat(64 * 1024);
      written = repeatBody(
        response,
        chunk,
        Math.ceil((64 * 1024 * 1024) / chunk.length),
        rows ? '["1"]]}\n' : "",
      );
    };
    await expect(
      createAnfraStreamSender(options(600_000))(
        "/core.query",
        STREAM_QUERY,
        50000,
      ).then(() => "accepted"),
    ).rejects.toThrow("line limit");
    await socketClosed(closed.promise);
    expect(written()).toBeLessThan(64 * 1024 * 1024);
  },
  30000,
);

test("a JSON response above 32 MiB is refused while reading", async () => {
  jsonResponse = (response) => {
    response.setHeader("content-type", "application/json");
    response.write('{"padding":"');
    repeatBody(response, "x".repeat(64 * 1024), 513, '"}');
  };
  await expect(
    createAnfraSender(options(10000))("/core.status", {}).then(
      () => "accepted",
    ),
  ).rejects.toThrow("byte limit");
}, 15000);

test("a rows batch stops at the cap before validating later rows", async () => {
  streamResponse = (response) => {
    response.write(ndjson(events.slice(0, 2)));
    response.write(ndjson([{ type: "rows", records: [["1", null], [123]] }]));
  };
  const answer = await createAnfraStreamSender(options())(
    "/core.query",
    STREAM_QUERY,
    1,
  );
  expect(answer.result.records).toEqual([["1", null]]);
  expect(answer.has_more).toBe(true);
});

test("reaching the cap exactly aborts without reading another event", async () => {
  const closed = Promise.withResolvers<undefined>();
  streamResponse = (response) => {
    response.on("close", () => {
      closed.resolve(undefined);
    });
    response.write(ndjson(events.slice(0, 3)));
  };
  const answer = await createAnfraStreamSender({
    ...options(),
    timeoutMs: 600_000,
  })("/core.query", STREAM_QUERY, 3);
  expect(answer.result.records).toEqual(queryAnswer.result.records);
  expect(answer.has_more).toBe(true);
  await socketClosed(closed.promise);
});

test.each(["JSON", "stream HTTP JSON", "stream HTTP event", "stream event"])(
  "%s refusals share their code, request id and diagnostics",
  async (mode) => {
    const error = {
      status: 400,
      code: "query_invalid",
      request_id: "req_test",
      message: "private field",
      details: { diagnostics: [{ message: "private field" }] },
    };
    jsonResponse = (response) => {
      response.writeHead(400).end(JSON.stringify({ error }));
    };
    streamResponse = (response) => {
      if (mode.startsWith("stream HTTP")) response.writeHead(400);
      response.end(
        mode === "stream HTTP JSON"
          ? JSON.stringify({ error })
          : ndjson([{ type: "end", status: "failed", error }]),
      );
    };
    const call =
      mode === "JSON"
        ? createAnfraSender(options())("/core.query", {
            ...STREAM_QUERY,
            page_size: 10,
          })
        : createAnfraStreamSender(options())(
            "/core.query",
            STREAM_QUERY,
            50000,
          );
    const refused: unknown = await call.catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(AnfraError);
    expect(refused).toMatchObject({
      name: "AnfraError",
      status: 400,
      code: "query_invalid",
      request_id: "req_test",
      message: "anfra answered core.query with 400 query_invalid (req_test)",
    });
    expectTextOnlyInDetail(refused as AnfraError, "private field");
  },
);

/**
 * anfra's message and diagnostics reach a caller only through detail(),
 * redacted; no property a logger or JSON.stringify reads holds them.
 */
function expectTextOnlyInDetail(error: AnfraError, text: string) {
  expect(Object.keys(error)).not.toContain("diagnostics");
  expect(JSON.stringify(error)).not.toContain(text);
  expect(error.message).not.toContain(text);
  expect(JSON.stringify(error.detail())).toContain(text);
}

test("the JSON body shares the request deadline and timeout wording", async () => {
  jsonResponse = (response) => {
    response.flushHeaders();
    const timer = setInterval(() => response.write(" "), 10);
    response.on("close", () => {
      clearInterval(timer);
    });
  };
  await expect(
    createAnfraSender(options(80))("/core.status", {}),
  ).rejects.toThrow("anfra did not answer /core.status within 80 ms");
});

test.each(["JSON", "stream"])(
  "%s refuses object amplification within its byte caps",
  async (mode) => {
    const objects = Array.from({ length: 100000 }, () => ({}));
    jsonResponse = (response) => {
      response.end(
        JSON.stringify({ padding: [...objects, ...objects, ...objects] }),
      );
    };
    streamResponse = (response) => {
      response.write(ndjson(events.slice(0, 2)));
      for (let batch = 0; batch < 3; batch += 1)
        response.write(ndjson([{ type: "rows", records: [[objects, null]] }]));
      response.end(ndjson(events.slice(3)));
    };
    const call =
      mode === "JSON"
        ? createAnfraSender(options())("/core.status", {})
        : createAnfraStreamSender(options())(
            "/core.query",
            STREAM_QUERY,
            50000,
          );
    await expect(call.then(() => "accepted")).rejects.toThrow(
      "container limit",
    );
  },
);

test.each(["array", "object"])(
  "flat primitive %s amplification is refused before parsing",
  async (shape) => {
    jsonResponse = (response) => {
      response.end(
        '{"padding":{' +
          Array.from(
            { length: 500001 },
            (_, index) => '"p' + String(index) + '":null',
          ).join(",") +
          "}}",
      );
    };
    streamResponse = (response) => {
      response.write(ndjson(events.slice(0, 2)));
      response.write(
        ndjson([
          {
            type: "rows",
            records: [[Array.from({ length: 1000001 }, () => "1"), null]],
          },
        ]),
      );
      response.end(ndjson(events.slice(3)));
    };
    const call =
      shape === "object"
        ? createAnfraSender(options(10000))("/core.status", {})
        : createAnfraStreamSender(options(10000))(
            "/core.query",
            STREAM_QUERY,
            50000,
          );
    await expect(call.then(() => "accepted")).rejects.toThrow("value limit");
  },
  15000,
);

test("query slots are shared by JSON and streams while other operations bypass them", async () => {
  const heldJson: ServerResponse[] = [];
  const heldStreams: ServerResponse[] = [];
  jsonResponse = (response, url) => {
    if (url === "/api/core.status")
      response.end(JSON.stringify({ state: "healthy" }));
    else heldJson.push(response);
  };
  streamResponse = (response) => {
    heldStreams.push(response);
  };
  const first = createAnfraSender(options())("/core.query", {
    ...STREAM_QUERY,
    page_size: 10,
  });
  const second = createAnfraStreamSender(options())(
    "/core.query",
    STREAM_QUERY,
    50000,
  );
  let third: Promise<unknown> | undefined;
  try {
    await expect.poll(() => heldJson.length + heldStreams.length).toBe(2);
    third = createAnfraStreamSender(options())(
      "/core.query",
      STREAM_QUERY,
      50000,
    );
    await createAnfraSender(options())("/core.status", {});
    expect(heldJson.length + heldStreams.length).toBe(2);
    heldJson[0]?.end(JSON.stringify(queryAnswer));
    await first;
    await expect.poll(() => heldStreams.length).toBe(2);
  } finally {
    for (const response of heldJson) response.end(JSON.stringify(queryAnswer));
    for (const response of heldStreams) response.end(ndjson(events));
    await Promise.allSettled([first, second, third]);
  }
});

test("a query waiting past its deadline sends no request and has its own error type", async () => {
  const held: ServerResponse[] = [];
  jsonResponse = (response) => {
    held.push(response);
  };
  const first = createAnfraSender(options())("/core.query", {
    ...STREAM_QUERY,
    page_size: 10,
  });
  const second = createAnfraSender(options())("/core.query", {
    ...STREAM_QUERY,
    page_size: 10,
  });
  try {
    await expect.poll(() => held.length).toBe(2);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => {
      timeout.mockRestore();
    });
    const error: unknown = await createAnfraStreamSender(options(80))(
      "/core.query",
      STREAM_QUERY,
      50000,
    ).catch((caught: unknown) => caught);
    expect(held).toHaveLength(2);
    expect(timeout).toHaveBeenCalledWith(80);
    expect(error).toBeInstanceOf(AnfraQueueTimeout);
    expect(error).not.toBeInstanceOf(SemanticRefusal);
    expect(received).toHaveLength(2);
  } finally {
    for (const response of held) response.end(JSON.stringify(queryAnswer));
    await Promise.allSettled([first, second]);
  }
});

test("50,000 rows of 24 short string columns fit the per-event value budget", async () => {
  const column = queryAnswer.columns[0];
  if (column === undefined) throw new Error("fixture has no query column");
  const fields = Array.from({ length: 24 }, (_, index) => "c" + String(index));
  const row = fields.map((_field, index) => String(index));
  streamResponse = (response) => {
    response.write(
      ndjson([
        events[0],
        {
          type: "header",
          fields,
          columns: fields.map((name) => ({ ...column, name })),
        },
      ]),
    );
    repeatBody(
      response,
      ndjson([
        { type: "rows", records: Array.from({ length: 1000 }, () => row) },
      ]),
      50,
      ndjson(events.slice(3)),
    );
  };
  const answer = await createAnfraStreamSender(options(10000))(
    "/core.query",
    STREAM_QUERY,
    50000,
  );
  expect(answer.result.records).toHaveLength(50000);
  expect(answer.result.records[0]).toEqual(row);
  expect(answer.result.records.at(-1)).toEqual(row);
});

test("JSON decoding preserves a UTF-8 character split across network chunks", async () => {
  const text = Buffer.from('{"state":"healthy","value":"é"}');
  const split = text.indexOf(Buffer.from("é")) + 1;
  jsonResponse = (response) => {
    response.write(text.subarray(0, split));
    setTimeout(() => response.end(text.subarray(split)), 10);
  };
  expect(await createAnfraSender(options())("/core.status", {})).toEqual({
    state: "healthy",
    value: "é",
  });
});

test.each(["JSON", "stream"])(
  "%s syntax errors expose neither body excerpts nor a parser cause",
  async (mode) => {
    const text = '{"private-not-for-logs": invalid}';
    jsonResponse = (response) => {
      response.end(text);
    };
    streamResponse = (response) => {
      response.end(text + "\n");
    };
    const call =
      mode === "JSON"
        ? createAnfraSender(options())("/core.status", {})
        : createAnfraStreamSender(options())(
            "/core.query",
            STREAM_QUERY,
            50000,
          );
    const error: unknown = await call.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("expected an error");
    expect(error.message).toBe("anfra's answer was not valid JSON");
    expect(error.cause).toBeUndefined();
    expect(error.stack).not.toContain("private-not-for-logs");
  },
);

test("anfra never receives the caller's cookie, Origin or Authorization", async () => {
  const caller = {
    headers: { cookie: "session=caller", authorization: "Bearer caller" },
    baseUrl: "http://elsewhere.example",
  };
  // A base URL with a path and a query string of its own changes neither.
  const send = createAnfraSender({
    ...options(),
    anfraUrl: new URL("/elsewhere?as=admin", anfraUrl),
  });
  // @ts-expect-error send takes a body and no request options.
  await send("/core.status", {}, caller);
  expect(await createSemanticEngine(options()).status()).toEqual({
    ok: true,
    version: "0.18.0",
  });
  expect(received.map((request) => request.url).sort()).toEqual([
    "/api/core.status",
    "/api/core.status",
    "/api/core.version",
  ]);
  for (const { headers } of received) {
    expect(Object.keys(headers)).not.toContain("cookie");
    expect(Object.keys(headers)).not.toContain("origin");
    expect(Object.keys(headers)).not.toContain("authorization");
    // Only the headers engine.ts sets: JSON, never anfra's streamed answer.
    expect(headers).toMatchObject(json);
    expect(headers.accept).toBe("application/json");
  }
});

test("a redirect fails the call and is never followed", async () => {
  const engine = createSemanticEngine(options());
  const target = { dataset: "ecommerce_sales", field: "number_of_orders" };
  await expect(engine.lineage(target)).rejects.toThrow();
  expect(received.map((request) => request.url)).toEqual(["/api/core.lineage"]);
});

test("an anfra that does not answer in time fails the call", async () => {
  const engine = createSemanticEngine(options(200));
  await expect(engine.validate()).rejects.toThrow(
    "anfra did not answer /core.validate within 200 ms",
  );
});

test("anfra's refusal keeps its message and diagnostics out of the error's", async () => {
  const engine = createSemanticEngine(options());
  const error: unknown = await engine
    .compile({ dataset: "ecommerce_sales", aql: "secret_margin" })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AnfraError);
  expect(error).toMatchObject({
    message: "anfra answered core.query.compile with 422 query_invalid (req_1)",
    operation: "core.query.compile",
    status: 422,
    code: "query_invalid",
    request_id: "req_1",
  });
  expectTextOnlyInDetail(error as AnfraError, "secret_margin");
});

test("an answer types.ts does not describe is refused", async () => {
  const engine = createSemanticEngine(options());
  await expect(engine.show({ dataset: "ecommerce_sales" })).rejects.toThrow(
    "anfra answered core.show.object.fqn that is not a string",
  );
});

test("search leaves out hidden hits and every property types.ts does not name", async () => {
  const found = await createSemanticEngine(options()).search("net sales");
  expect(found.map((hit) => hit.display_name)).not.toContain("Hidden");
  expect(found).toHaveLength(2);
  for (const hit of found) {
    expect(Object.keys(hit.properties).sort()).toEqual(["fqn", "name"]);
  }
});
test("anfra 0.23's expression, models and relationships never leave the parser", () => {
  // The recorded 0.24.0 answers carry all three, so the drop is proved on
  // anfra's own shapes rather than on a hand-made one.
  const query = JSON.stringify(recorded("core.query.json"));
  const show = JSON.stringify(recorded("core.show.json"));
  for (const key of ['"expression":', '"models":["', '"relationships":'])
    expect(query + show).toContain(key);
  const parsed = parseQueryResult(recorded("core.query.json"), "core.query");
  for (const column of parsed.columns) {
    expect(column).not.toHaveProperty("expression");
    expect(column).not.toHaveProperty("models");
  }
  const dataset = parseShowResult(recorded("core.show.json"), "core.show");
  expect(dataset.object).not.toHaveProperty("relationships");
});
test("anfra 0.25's location and @tags never leave the parser", () => {
  // The recorded 0.25.0 dataset carries its location; the probe's AML has no
  // @tags, so they are added to that answer in 0.25.0's ShowTag shape.
  const answer = recorded("core.show.json") as {
    object: { location?: unknown; models: Record<string, unknown>[] };
  };
  const location = answer.object.location as { file?: unknown } | undefined;
  expect(typeof location?.file).toBe("string");
  const tags = [{ name: "finance", color: "green", description: "Money" }];
  const [first, ...rest] = answer.object.models;
  const tagged = {
    ...answer,
    object: {
      ...answer.object,
      tags,
      models: [{ ...first, tags }, ...rest],
    },
  };
  const { object } = parseShowResult(tagged, "core.show");
  if (object.kind !== "dataset") throw new Error("expected a dataset");
  expect(object).not.toHaveProperty("location");
  expect(object).not.toHaveProperty("tags");
  expect(object.models).toHaveLength(answer.object.models.length);
  for (const model of object.models ?? []) {
    expect(model).not.toHaveProperty("tags");
  }
});
for (const limit of [1000, 50000]) {
  test(`transport cap refuses before parsing at row limit ${String(limit)}`, async () => {
    const invalid = "!".repeat(1025);
    jsonResponse = (response) => {
      response.end(invalid);
    };
    streamResponse = (response) => {
      response.end(invalid);
    };
    await expect(
      createSemanticEngine(options()).query(principal, {
        dataset: "ecommerce_sales",
        aql: "explore {}",
        limit,
        answerMaxBytes: 1024,
      }),
    ).rejects.toMatchObject({ name: "AnswerTooLarge", bytes: 1025, cap: 1024 });
  });
}

const sinkInput = (limit = 50000, maxBytes = 256 * 1024 * 1024) => ({
  dataset: STREAM_QUERY.dataset,
  aql: STREAM_QUERY.query,
  limit,
  maxBytes,
  signal: new AbortController().signal,
});

test.each(["abort", "timeout"])(
  "queryRows rebuilds an unpaged request and %s frees both slots while sinks stay pending",
  async (mode) => {
    let closed = 0;
    streamResponse = (response) => {
      response.on("close", () => {
        closed += 1;
      });
      response.write(ndjson(events.slice(0, 3)));
    };
    const controller = new AbortController();
    const gate = new Promise<never>(() => undefined);
    const entered = Promise.withResolvers<undefined>();
    let batches = 0;
    let sinkSignal: AbortSignal | undefined;
    const sink = (
      _rows: (string | boolean | null)[][],
      signal: AbortSignal,
    ) => {
      batches += 1;
      sinkSignal = signal;
      entered.resolve(undefined);
      return gate;
    };
    const engine = createSemanticEngine(
      options(mode === "timeout" ? 500 : 2000),
    );
    const input = {
      ...sinkInput(),
      signal: controller.signal,
      headers: {
        cookie: "session=caller",
        origin: "https://caller.example",
        authorization: "Bearer caller",
      },
    };
    const failures: unknown[] = [];
    const call = engine.queryRows(principal, input, sink);
    const outcome = call.catch((error: unknown) => {
      failures.push(error);
    });
    await entered.promise;
    expect(sent()).toEqual([
      {
        ...STREAM_QUERY,
        input: { weekStartDay: "monday", timezone: "Etc/UTC" },
      },
    ]);
    expect(received[0]?.url).toBe("/api/core.query");
    expect(received[0]?.headers.accept).toBe("application/x-ndjson");
    for (const header of ["cookie", "origin", "authorization"])
      expect(received[0]?.headers).not.toHaveProperty(header);
    const second = engine.queryRows(principal, input, sink);
    const secondOutcome = second.catch((error: unknown) => {
      failures.push(error);
    });
    await expect.poll(() => batches).toBe(2);
    if (mode === "abort") controller.abort();
    await expect.poll(() => failures.length).toBe(2);
    await expect(call).rejects.toThrow(
      mode === "abort" ? "abort" : "within 500 ms",
    );
    await expect(second).rejects.toThrow(
      mode === "abort" ? "abort" : "within 500 ms",
    );
    expect(sinkSignal?.aborted).toBe(true);
    await Promise.all([outcome, secondOutcome]);
    await expect.poll(() => closed).toBe(2);
    streamResponse = (response) => {
      response.end(ndjson(events));
    };
    await engine.queryRows(principal, sinkInput(), () => Promise.resolve());
    expect(received).toHaveLength(3);
  },
);

test("queryRows holds one batch for 50,000 wide rows and a slow sink backpressures HTTP", async () => {
  let written = () => 0;
  const row = ["é".repeat(1024), "10.1234567890123456789"];
  const chunk = ndjson([
    { type: "rows", records: Array.from({ length: 500 }, () => row) },
  ]);
  streamResponse = (response) => {
    response.write(ndjson(events.slice(0, 2)));
    written = repeatBody(response, chunk, 100, ndjson(events.slice(3)));
  };
  const gate = Promise.withResolvers<undefined>();
  const entered = Promise.withResolvers<undefined>();
  let count = 0;
  let batches = 0;
  const call = createSemanticEngine(options(30000)).queryRows(
    principal,
    sinkInput(),
    async (rows) => {
      count += rows.length;
      batches += 1;
      expect(rows).toHaveLength(500);
      expect(rows[0]).toEqual(row);
      if (batches === 1) {
        entered.resolve(undefined);
        await gate.promise;
      }
    },
  );
  try {
    await entered.promise;
    // Give the socket buffers time to fill while the first batch is held.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const paused = written();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(written()).toBe(paused);
    expect(paused).toBeLessThan(Buffer.byteLength(chunk) * 100);
    expect(paused).toBeLessThan(48 * 1024 * 1024);
    expect(batches).toBe(1);
  } finally {
    gate.resolve(undefined);
  }
  await call;
  expect(count).toBe(50000);
  expect(batches).toBe(100);
});

test("queryRows counts UTF-8 wire bytes including progress before parsing", async () => {
  const text = ndjson([{ type: "ping", padding: "é".repeat(1000) }]);
  streamResponse = (response) => {
    response.end(text);
  };
  await expect(
    createSemanticEngine(options()).queryRows(
      principal,
      sinkInput(1000, text.length),
      () => Promise.reject(new Error("no rows expected")),
    ),
  ).rejects.toMatchObject({
    name: "AnswerTooLarge",
    cap: text.length,
    bytes: Buffer.byteLength(text),
  });
});

test("queryRows keeps the 8 MiB line cap with a larger answer allowance", async () => {
  let written = () => 0;
  const closed = Promise.withResolvers<undefined>();
  streamResponse = (response) => {
    response.on("close", () => {
      closed.resolve(undefined);
    });
    written = repeatBody(response, "x".repeat(64 * 1024), 1024);
  };
  await expect(
    createSemanticEngine(options(600_000)).queryRows(
      principal,
      sinkInput(),
      () => Promise.reject(new Error("no rows expected")),
    ),
  ).rejects.toMatchObject({
    name: "AnswerTooLarge",
    cap: 8 * 1024 * 1024,
    message: "anfra stream exceeded its line limit",
  });
  await socketClosed(closed.promise);
  expect(written()).toBeLessThan(64 * 1024 * 1024);
});

test("queryRows preserves header types, scalar cells, SQL and summary timings", async () => {
  const types = [
    "number",
    "date",
    "datetime",
    "truefalse",
    "text",
    "json",
    "floating_point",
  ];
  const column = queryAnswer.columns[0];
  const rows = [
    [
      "10.1234567890123456789",
      "2026-10-01",
      "2026-10-01T12:00:00Z",
      true,
      null,
      { a: ["1"] },
      "1.5",
    ],
  ];
  streamResponse = (response) =>
    response.end(
      ndjson([
        events[0],
        {
          type: "header",
          fields: types,
          columns: types.map((semantic_type) => ({
            ...column,
            name: semantic_type,
            semantic_type:
              semantic_type === "floating_point" ? undefined : semantic_type,
            arrow_type: { type: "floating_point", label: "float64" },
          })),
        },
        { type: "rows", records: rows },
        ...events.slice(3),
      ]),
    );
  const delivered: (string | boolean | null)[][] = [];
  const answer = await createSemanticEngine(options()).queryRows(
    principal,
    sinkInput(),
    (batch) => {
      delivered.push(...batch);
      return Promise.resolve();
    },
  );
  expect(answer.columns).toEqual(
    types.map((name, index) => ({
      name,
      type: [
        "number",
        "date",
        "timestamp",
        "boolean",
        "string",
        "string",
        "number",
      ][index],
    })),
  );
  expect(delivered).toEqual([
    [...(rows[0]?.slice(0, 5) ?? []), '{"a":["1"]}', "1.5"],
  ]);
  expect(answer.sql).toBe(queryAnswer.sql);
  expect(answer.timings).toEqual(queryAnswer.timings);
});

test("queryRows caps a batch before later invalid rows and cancels HTTP", async () => {
  const closed = Promise.withResolvers<undefined>();
  streamResponse = (response) => {
    response.on("close", () => {
      closed.resolve(undefined);
    });
    response.write(
      ndjson([
        ...events.slice(0, 2),
        { type: "rows", records: [["1", null], [123]] },
      ]),
    );
  };
  const rows: (string | boolean | null)[][] = [];
  const answer = await createSemanticEngine({
    ...options(),
    timeoutMs: 600_000,
  }).queryRows(principal, sinkInput(1), (batch) => {
    rows.push(...batch);
    return Promise.resolve();
  });
  expect(rows).toEqual([["1", null]]);
  expect(answer.has_more).toBe(true);
  await socketClosed(closed.promise);
});

test("queryRows rejects invalid limits before sending and sink failures cancel HTTP", async () => {
  const engine = createSemanticEngine({ ...options(), timeoutMs: 600_000 });
  const fail = () => Promise.reject(new Error("sink failed"));
  for (const limit of [0, 1.5, 50001])
    expect(
      await refusal(engine.queryRows(principal, sinkInput(limit), fail)),
    ).toBe("limit");
  expect(received).toHaveLength(0);
  const closed = Promise.withResolvers<undefined>();
  streamResponse = (response) => {
    response.on("close", () => {
      closed.resolve(undefined);
    });
    response.write(ndjson(events.slice(0, 3)));
  };
  await expect(engine.queryRows(principal, sinkInput(), fail)).rejects.toThrow(
    "sink failed",
  );
  await socketClosed(closed.promise);
});

test.each(["JSON", "stream"])(
  "%s error bodies stop at 32 MiB despite a larger caller cap",
  async (mode) => {
    let written = () => 0;
    const closed = Promise.withResolvers<undefined>();
    const errorBody = (response: ServerResponse) => {
      response.on("close", () => {
        closed.resolve(undefined);
      });
      response.writeHead(500);
      response.write('{"error":{"message":"');
      written = repeatBody(response, "a".repeat(1024 * 1024), 100, '"}}');
    };
    streamResponse = errorBody;
    jsonResponse = errorBody;
    const optionsWithCap = {
      ...options(),
      timeoutMs: 600_000,
      answerMaxBytes: sinkInput().maxBytes,
    };
    const call =
      mode === "JSON"
        ? createAnfraSender(optionsWithCap)("/core.query", {
            ...STREAM_QUERY,
            page_size: 1000,
          })
        : createSemanticEngine(optionsWithCap).queryRows(
            principal,
            sinkInput(),
            () => Promise.resolve(),
          );
    await expect(call).rejects.toMatchObject({
      name: "AnswerTooLarge",
      cap: 32 * 1024 * 1024,
    });
    await socketClosed(closed.promise);
    expect(written()).toBeLessThan(100 * 1024 * 1024);
  },
);

test.each([NaN, Infinity, 0, -1, 1.5])(
  "queryRows refuses maxBytes %s before any request leaves",
  async (maxBytes) => {
    const call = createSemanticEngine(options()).queryRows(
      principal,
      sinkInput(1000, maxBytes),
      () => Promise.resolve(),
    );
    await expect(call).rejects.toMatchObject({
      name: "SemanticRefusal",
      reason: "limit",
    });
    await expect(call).rejects.toThrow("maxBytes");
    expect(received).toHaveLength(0);
  },
);

test("1,000 empty rows events never call the sink", async () => {
  streamResponse = (response) => {
    response.end(
      ndjson([
        ...events.slice(0, 2),
        ...Array.from({ length: 1000 }, () => ({ type: "rows", records: [] })),
        ...events.slice(3),
      ]),
    );
  };
  let calls = 0;
  const answer = await createSemanticEngine(options()).queryRows(
    principal,
    sinkInput(),
    () => {
      calls += 1;
      return Promise.resolve();
    },
  );
  expect(calls).toBe(0);
  expect(answer.has_more).toBe(false);
});

test.each(["unknown", "future_arrow_type", undefined])(
  "queryRows refuses unknown header type %s before delivering rows",
  async (type) => {
    streamResponse = (response) => {
      response.end(
        ndjson([
          events[0],
          {
            type: "header",
            fields: ["value"],
            columns: [
              {
                ...queryAnswer.columns[0],
                name: "value",
                semantic_type: type === "unknown" ? type : undefined,
                arrow_type:
                  type === undefined ? undefined : { type, label: type },
              },
            ],
          },
          { type: "rows", records: [["1"]] },
          ...events.slice(3),
        ]),
      );
    };
    let calls = 0;
    await expect(
      createSemanticEngine(options()).queryRows(principal, sinkInput(), () => {
        calls += 1;
        return Promise.resolve();
      }),
    ).rejects.toThrow(String(type));
    expect(calls).toBe(0);
  },
);

let retryClock = Date.now();
const sidecarFailure = {
  error: { code: "internal_server_error", request_id: "invalid request id" },
};
const retryBody = (query = "retry") => ({
  ...STREAM_QUERY,
  query,
  page_size: 1,
});
function refillRetries() {
  const clock = vi.spyOn(Date, "now").mockReturnValue((retryClock += 10000));
  onTestFinished(() => {
    clock.mockRestore();
  });
  return clock;
}

test.each(["success", "failure", "abort", "deadline"])(
  "retry preserves admission and frees slots after %s",
  async (mode) => {
    refillRetries();
    const cancellation = new AbortController();
    if (mode === "deadline") {
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(cancellation.signal);
      onTestFinished(() => {
        timeout.mockRestore();
      });
    }
    const logs: string[] = [];
    const logger = createLogger("warn", (line) => {
      logs.push(line);
      if (mode === "abort" || mode === "deadline")
        queueMicrotask(() => {
          cancellation.abort(
            new DOMException(
              "Stopped",
              mode === "deadline" ? "TimeoutError" : "AbortError",
            ),
          );
        });
    });
    const body = retryBody(mode);
    jsonResponse = (response) => {
      body.query = "changed";
      const failed = received.length === 1 || mode === "failure";
      response
        .writeHead(failed ? 500 : 200)
        .end(JSON.stringify(failed ? sidecarFailure : queryAnswer));
    };
    const send = createAnfraSender({
      ...options(),
      signal: mode === "deadline" ? undefined : cancellation.signal,
      logger,
    });
    const answer = send("/core.query", body);
    if (mode === "success") await expect(answer).resolves.toEqual(queryAnswer);
    else if (mode === "deadline")
      await expect(answer).rejects.toMatchObject({
        message: "anfra did not answer /core.query within 2000 ms",
        cause: { name: "TimeoutError" },
      });
    else await expect(answer).rejects.toThrow();
    expect(received).toHaveLength(
      mode === "abort" || mode === "deadline" ? 1 : 2,
    );
    expect(logs.map((line): unknown => JSON.parse(line))).toEqual([
      expect.objectContaining({ request_id: null }),
    ]);
    for (const request of received)
      expect(request).toMatchObject({
        url: "/api/core.query",
        body: received[0]?.body,
      });
    if (mode === "failure") {
      await expect(
        createAnfraSender(options())("/core.query", retryBody(mode)),
      ).rejects.toMatchObject({ status: 500 });
      expect(received).toHaveLength(3);
    }
    const held: ServerResponse[] = [];
    jsonResponse = (response) => {
      held.push(response);
    };
    const calls = [1, 2].map(() =>
      createAnfraSender(options())("/core.query", retryBody()),
    );
    try {
      await expect.poll(() => held.length).toBe(2);
    } finally {
      for (const response of held) response.end(JSON.stringify(queryAnswer));
      await Promise.all(calls);
    }
  },
);

test("the process retry budget spends its burst and refills one token per second", async () => {
  const clock = refillRetries();
  let attempts = 0;
  jsonResponse = (response) => {
    const failed = ++attempts % 2 === 1;
    response
      .writeHead(failed ? 500 : 200)
      .end(JSON.stringify(failed ? sidecarFailure : queryAnswer));
  };
  const send = createAnfraSender(options());
  for (let index = 0; index < 3; index++)
    await send("/core.query", retryBody(String(index)));
  await expect(send("/core.query", retryBody("spent"))).rejects.toMatchObject({
    status: 500,
  });
  expect(attempts).toBe(7);
  clock.mockReturnValue((retryClock += 1000));
  attempts = 0;
  await expect(send("/core.query", retryBody("refilled"))).resolves.toEqual(
    queryAnswer,
  );
  expect(attempts).toBe(2);
});

test("show never retries a sidecar error", async () => {
  jsonResponse = (response) => {
    response.writeHead(500).end(JSON.stringify(sidecarFailure));
  };
  await expect(
    createAnfraSender(options())("/core.show", {}),
  ).rejects.toMatchObject({ status: 500 });
  expect(received).toHaveLength(1);
});

test("a stream retries a sidecar blip before rows", async () => {
  refillRetries();
  streamResponse = (response) => {
    if (received.length === 1)
      response.writeHead(500).end(JSON.stringify(sidecarFailure));
    else response.end(ndjson(events));
  };
  const answer = await createAnfraStreamSender(options())(
    "/core.query",
    STREAM_QUERY,
    50000,
  );
  expect(answer.result.records).toEqual(queryAnswer.result.records);
  expect(received).toHaveLength(2);
});

test.each(["healthy", "degraded", "not_running"])(
  "health probe maps %s",
  async (state) => {
    jsonResponse = (response) => {
      response.end(
        JSON.stringify({ repo: { id: "fixture" }, server: { state } }),
      );
    };
    await expect(createEngineHealthProbe(options())()).resolves.toEqual({
      ok: state === "healthy",
    });
  },
);

test.each(["success", "rows", "failure", "abort"])(
  "stream end retry preserves admission and releases slots after %s",
  async (mode) => {
    refillRetries();
    const cancellation = new AbortController();
    // The abort lands in the 200 ms wait, after the retry is logged.
    const logger = createLogger("warn", () => {
      if (mode === "abort")
        queueMicrotask(() => {
          cancellation.abort(new DOMException("Stopped", "AbortError"));
        });
    });
    const failure = {
      type: "end",
      status: "failed",
      error: { status: 500, ...sidecarFailure.error },
    };
    streamResponse = (response) => {
      response.end(
        ndjson(
          received.length === 1 || mode !== "success"
            ? [...events.slice(0, mode === "rows" ? 3 : 0), failure]
            : events,
        ),
      );
    };
    const send = createAnfraStreamSender({
      ...options(),
      signal: cancellation.signal,
      logger,
    });
    const body = { ...STREAM_QUERY, query: `stream_${mode}` };
    const batches = vi.fn(() => Promise.resolve());
    const answer = send("/core.query", body, 50000, batches);
    if (mode === "success")
      await expect(answer).resolves.toMatchObject({
        result: { fields: queryAnswer.result.fields, records: [] },
      });
    else if (mode === "abort")
      await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    else await expect(answer).rejects.toMatchObject({ status: 500 });
    expect(received).toHaveLength(mode === "rows" || mode === "abort" ? 1 : 2);
    expect(batches).toHaveBeenCalledTimes(
      mode === "rows" || mode === "success" ? 1 : 0,
    );
    for (const request of received)
      expect(request).toMatchObject({
        url: "/api/core.query",
        body: received[0]?.body,
      });
    if (mode === "failure") {
      await expect(send("/core.query", body, 50000)).rejects.toMatchObject({
        status: 500,
      });
      expect(received).toHaveLength(3);
    }
    const held: ServerResponse[] = [];
    streamResponse = (response) => {
      held.push(response);
    };
    // A fresh sender: the abort case's own signal is already aborted.
    const fresh = createAnfraStreamSender(options());
    const calls = [1, 2].map(() => fresh("/core.query", STREAM_QUERY, 50000));
    try {
      await expect.poll(() => held.length).toBe(2);
    } finally {
      for (const response of held) response.end(ndjson(events));
      await Promise.all(calls);
    }
  },
);

test("resource admission stops JSON and streaming queries before HTTP", async () => {
  const admitWarehouseQuery = vi.fn(() =>
    Promise.reject(new Error("budget refused")),
  );
  const options = {
    anfraUrl,
    timeoutMs: 1000,
    weekStarts: "monday",
    admitWarehouseQuery,
  };
  await expect(
    createAnfraSender(options)("/core.query", {
      ...STREAM_QUERY,
      page_size: 10,
    }),
  ).rejects.toThrow("budget refused");
  await expect(
    createAnfraStreamSender(options)("/core.query", STREAM_QUERY, 20),
  ).rejects.toThrow("budget refused");
  expect(admitWarehouseQuery).toHaveBeenCalledTimes(2);
  expect(received).toHaveLength(0);
  await createAnfraSender(options)("/core.status", {});
  expect(admitWarehouseQuery).toHaveBeenCalledTimes(2);
  expect(received.map((request) => request.url)).toEqual(["/api/core.status"]);
});

test("only the api sets a compile's reference time, as a UTC instant, and never on a query", async () => {
  const engine = createSemanticEngine(options());
  jsonResponse = (response) => {
    response.writeHead(200, json).end(JSON.stringify({ sql: "select 1" }));
  };
  const at = "2026-12-13T00:00:30.000Z";
  await engine.compile({ dataset: "ecommerce_sales", aql: "x" });
  await engine.compile({
    dataset: "ecommerce_sales",
    aql: "x",
    referenceTime: at,
  });
  expect(sent()).toEqual([
    {
      dataset: "ecommerce_sales",
      query: "x",
      lang: "aql",
      input: { weekStartDay: "monday", timezone: "Etc/UTC" },
    },
    {
      dataset: "ecommerce_sales",
      query: "x",
      lang: "aql",
      input: {
        weekStartDay: "monday",
        timezone: "Etc/UTC",
        seeds: { referenceTime: at },
      },
    },
  ]);
  received.length = 0;
  // Anything but an ISO UTC instant to the millisecond is refused unsent.
  for (const referenceTime of [
    "2026-12-13",
    "2026-12-13T00:00:30Z",
    "2026-12-13T00:00:30.000+04:00",
    "2026-02-30T00:00:30.000Z",
    "now",
  ])
    expect(
      await refusal(
        engine.compile({ dataset: "ecommerce_sales", aql: "x", referenceTime }),
      ),
    ).toBe("operation");
  // A caller's input cannot carry seeds, to a compile or a query.
  const send = createAnfraSender(options());
  const seeded = {
    filters: [],
    conditions: [],
    sorts: [],
    dateDrills: [],
    seeds: { referenceTime: at },
  };
  for (const operation of ["/core.query", "/core.query.compile"] as const)
    expect(
      await refusal(
        send(operation, {
          dataset: "ecommerce_sales",
          query: "x",
          lang: "aql",
          input: seeded,
        }),
      ),
    ).toBe("operation");
  expect(received).toEqual([]);
});
