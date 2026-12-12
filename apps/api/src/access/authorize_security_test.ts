import { DEFAULT_UI } from "../services/ui.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import {
  type AddressInfo,
  connect,
  createServer as createNetServer,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { API, BASE, json, rest, send, signIn } from "../../test/mcp-harness.js";
import { CLI_CLIENT_ID } from "../auth/oauth.js";
import { createAuditLog } from "../audit/audit-log.js";
import { type SemanticEngine, SemanticRefusal } from "../semantic/engine.js";
import type { QueryResult } from "../semantic/types.js";
import { createQueryService, ServiceError } from "../services/query.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { createRateLimiter } from "../services/rate-limit.js";
import {
  type AccessResource,
  type Authorizer,
  createAuthorizer,
  DuplicateResource,
} from "./authorize.js";
import { loadDatasetCatalog } from "./catalog.js";
import type { Principal } from "./principal.js";

// A stopped Cerbos has to come back, and each flow is a few requests through
// Cerbos and Postgres.
vi.setConfig({ testTimeout: 60_000 });

let anfra: Awaited<ReturnType<typeof warmAnfraFixture>>;
beforeAll(async () => {
  anfra = await warmAnfraFixture();
}, 300_000);
afterAll(() => {
  anfra.close();
});

const PREFIX = `authorize-test-${randomUUID()}-`;
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(async () => {
  // Neither api_rw nor audit_writer may delete these; the migrator owns them.
  for (const statement of [
    "delete from audit_event where principal_id like $1",
    "delete from query_rate where principal_id like $1",
  ])
    await migrator.query(statement, [`${PREFIX}%`]);
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
});

const cerbos = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const ASK_CERBOS = [{ kind: "dataset", id: "x", attr: {} }] as const;
beforeAll(async () => {
  // Fails here, naming the cause, if the policy server is not up.
  await cerbos.authorize(person(["admin"]), "query", [...ASK_CERBOS]);
});

// The project declares finance restricted in access/domains.yml; sales and
// marketing are declared and not restricted. A label is a topic: it neither
// opens nor closes a dataset, whatever word it holds.
const RESTRICTED = ["finance"];
const DATASETS: Record<string, { tags?: string[]; template: string }> = {
  open_sales: { tags: ["domain:sales"], template: "ecommerce@1" },
  ecommerce_sales: { tags: ["domain:sales"], template: "ecommerce@1" },
  restricted_finance: { tags: ["domain:finance"], template: "ecommerce@1" },
  untagged: { template: "ecommerce@1" },
  labelled_sales: {
    tags: ["domain:sales", "label:restricted", "label:finance"],
    template: "ecommerce@1",
  },
  labelled_finance: {
    tags: ["domain:finance", "label:sales", "label:open"],
    template: "ecommerce@1",
  },
  open_marketing: { tags: ["domain:marketing"], template: "ecommerce@1" },
};
// The catalog as mb build bakes it, read the way the api reads it at start. The
// engine below answers for a dataset the file lacks, and it is still refused.
const project = mkdtempSync(join(tmpdir(), "mb-catalog-"));
writeProjectCatalog(
  project,
  {
    datasets: Object.entries(DATASETS).map(([name, attr]) => ({
      name,
      tags: attr.tags ?? [],
      template: attr.template,
    })),
  },
  RESTRICTED,
);
const catalog = loadDatasetCatalog(project);
/** What the api sends Cerbos for a dataset: the attributes the catalog holds. */
async function attributesOf(dataset: string): Promise<AccessResource["attr"]> {
  const found = await catalog.attributes(dataset);
  if (found === null) throw new Error(`${dataset} is not in the catalog`);
  return found;
}

const PUBLIC_BASE_URL = new URL("https://metrics.example.com");
const SQL = "select sum(net_sales) from fct_orders";
const column = (name: string, isMeasure: boolean) => ({
  name,
  fieldName: name,
  label: "",
  adhoc: false,
  isMeasure,
});
const RESULT: QueryResult = {
  sql: SQL,
  columns: [column("net_sales", true), column("day", false)],
  result: {
    fields: ["day", "net_sales"],
    records: [
      ["2026-09-01", "10.50"],
      ["2026-09-02", "3"],
    ],
  },
  has_more: false,
  timings: { steps: [], end_ms: 1 },
};
const unused = () => Promise.reject(new Error("the test does not use this"));
function stubEngine(overrides: Partial<SemanticEngine> = {}) {
  const queried = vi.fn<SemanticEngine["query"]>(unused);
  return {
    timeoutMs: 30_000,
    weekStarts: "monday",
    show: vi.fn(() =>
      Promise.resolve({
        object: {
          kind: "dataset" as const,
          fqn: "d",
          name: "d",
          metrics: [
            {
              fqn: "d.net_sales",
              name: "net_sales",
              role: "metric" as const,
              type: "number",
              hidden: false,
            },
          ],
        },
        diagnostics: [],
      }),
    ),
    queryRows: async (_principal, _input, onBatch) => {
      queried.mockImplementationOnce(
        overrides.query ?? (() => Promise.resolve(RESULT)),
      );
      const result = await queried(_principal, {
        ..._input,
        answerMaxBytes: _input.maxBytes,
      });
      await onBatch(
        result.result.records.map((row) =>
          row.map((cell) =>
            typeof cell === "object" && cell !== null
              ? JSON.stringify(cell)
              : cell,
          ),
        ),
        _input.signal,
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
    compile: unused,
    lineage: unused,
    search: unused,
    validate: unused,
    status: unused,
    ...overrides,
    query: queried,
  } satisfies SemanticEngine;
}
function serviceWith(
  engine: SemanticEngine,
  authorizer: Authorizer = cerbos,
  pool = api,
  limit = { limit: 1000, windowSeconds: 86400 },
) {
  return createQueryService({
    ui: DEFAULT_UI,
    pool: api,
    results: createQueryResultStore(api),
    publicBaseUrl: PUBLIC_BASE_URL,
    catalog,
    authorizer,
    engine,
    audit,
    limiter: createRateLimiter(pool, limit),
  });
}

function person(roles: string[], client_id = "mb-cli"): Principal {
  return {
    kind: "person",
    id: `${PREFIX}${randomUUID()}`,
    roles,
    attributes: {},
    via: "cli",
    client_id,
  };
}
async function rowsOf(principal: Principal) {
  const { rows } = await api.query<Record<string, unknown>>(
    "select * from audit_event where principal_id = $1 order by id",
    [principal.id],
  );
  return rows;
}
/** What a caller is told: the status and the body, as an adapter renders them. */
async function answer(call: Promise<unknown>) {
  const error: unknown = await call.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ServiceError))
    throw new Error(`not refused: ${String(error)}`);
  return JSON.stringify({
    status: error.status,
    code: error.code,
    message: error.message,
    retry_after: error.retryAfter,
  });
}
const parsed = async (call: Promise<unknown>) =>
  JSON.parse(await answer(call)) as Record<string, unknown>;
const query = (dataset: string, limit?: number) => ({
  dataset,
  aql: "x",
  limit,
});

const ACTIONS = ["describe", "query"];
const READ = ACTIONS;
const NONE = {
  open_sales: [],
  restricted_finance: [],
  untagged: [],
  labelled_sales: [],
  labelled_finance: [],
  open_marketing: [],
};
// What the default policies (examples/ecommerce/access/policies) allow each
// set of roles, by the kind of dataset. The restricted finance domain is closed
// to viewer and to every other domain's viewer, alone or together; a label, a
// nested metric domain and an unrestricted domain open and close nothing.
const MATRIX: [string[], Record<keyof typeof NONE, string[]>][] = [
  [
    ["viewer"],
    { ...NONE, open_sales: READ, labelled_sales: READ, open_marketing: READ },
  ],
  [["sales_viewer"], { ...NONE, open_sales: READ, labelled_sales: READ }],
  [["marketing_viewer"], { ...NONE, open_marketing: READ }],
  [
    ["viewer", "sales_viewer", "marketing_viewer"],
    { ...NONE, open_sales: READ, labelled_sales: READ, open_marketing: READ },
  ],
  [
    ["finance_viewer"],
    { ...NONE, restricted_finance: READ, labelled_finance: READ },
  ],
  // A metric's domain may nest (finance.payroll); no role named after a nested
  // domain, or a label, opens the finance domain.
  [["finance.payroll_viewer"], NONE],
  [["finance_payroll_viewer"], NONE],
  [["restricted_viewer", "open_viewer"], NONE],
  [["ops_reader"], NONE],
  [[], NONE],
  [
    ["admin"],
    {
      open_sales: READ,
      restricted_finance: READ,
      untagged: READ,
      labelled_sales: READ,
      labelled_finance: READ,
      open_marketing: READ,
    },
  ],
];

describe("Cerbos, asked for every role, dataset kind and action", () => {
  it.each(MATRIX)("decides for roles %j", async (roles, allowed) => {
    for (const [kind, actions] of Object.entries(allowed)) {
      for (const action of ACTIONS) {
        const [decision] = await cerbos.authorize(person(roles), action, [
          { kind: "dataset", id: kind, attr: await attributesOf(kind) },
        ]);
        expect(decision, `${roles.join("+")} ${action} ${kind}`).toBe(
          actions.includes(action),
        );
      }
    }
  });

  it.each([
    ["a string", "domain:sales"],
    ["a map", { "domain:sales": true }],
    ["null", null],
    ["an empty list", []],
  ])("lets only admin read a dataset whose tags are %s", async (_, tags) => {
    const resource: AccessResource = {
      kind: "dataset",
      id: "d",
      attr: { tags },
    };
    for (const [roles, expected] of [
      ["viewer", false],
      ["sales_viewer", false],
      ["admin", true],
    ] as const) {
      const [decision] = await cerbos.authorize(person([roles]), "describe", [
        resource,
      ]);
      expect(decision, roles).toBe(expected);
    }
  });

  it.each([
    ["no declared", { domain: "sales", restricted: false }, false, false],
    [
      "declared as a string",
      { domain: "sales", restricted: false, declared: "true" },
      false,
      false,
    ],
    [
      "declared false",
      { domain: "sales", restricted: false, declared: false },
      false,
      false,
    ],
    [
      "restricted as a string",
      { domain: "sales", restricted: "false", declared: true },
      false,
      true,
    ],
    ["no restricted", { domain: "sales", declared: true }, false, true],
    [
      "a domain list",
      { domain: ["sales"], restricted: false, declared: true },
      false,
      false,
    ],
    [
      "an empty domain",
      { domain: "", restricted: false, declared: true },
      false,
      false,
    ],
    ["no domain", { restricted: false, declared: true }, false, false],
  ])(
    "reads a dataset with %s through the declared rules only, and admin always",
    async (_, attr, viewer, salesViewer) => {
      const resource: AccessResource = {
        kind: "dataset",
        id: "d",
        attr: { tags: ["domain:sales"], ...attr },
      };
      for (const [roles, expected] of [
        ["viewer", viewer],
        ["sales_viewer", salesViewer],
        ["admin", true],
      ] as const) {
        const [decision] = await cerbos.authorize(person([roles]), "describe", [
          resource,
        ]);
        expect(decision, roles).toBe(expected);
      }
    },
  );

  it("answers a batch in the order it was asked", async () => {
    const decisions = await cerbos.authorize(person(["viewer"]), "query", [
      {
        kind: "dataset",
        id: "a",
        attr: await attributesOf("restricted_finance"),
      },
      { kind: "dataset", id: "b", attr: await attributesOf("open_sales") },
    ]);
    expect(decisions).toEqual([false, true]);
  });
});

describe("describeDataset and queryDataset", () => {
  it.each(MATRIX)(
    "answer roles %j as the policies decide, and audit each once",
    async (roles, allowed) => {
      const service = serviceWith(stubEngine());
      for (const [kind, actions] of Object.entries(allowed)) {
        for (const action of READ) {
          const principal = person(roles);
          const call =
            action === "describe"
              ? service.describeDataset(principal, kind)
              : service.queryDataset(principal, query(kind));
          const permitted = actions.includes(action);
          if (permitted) await call;
          else expect(await parsed(call)).toMatchObject({ status: 404 });
          // The decision is written before anfra is asked, the result after.
          const rows = await rowsOf(principal);
          expect(rows, `${roles.join("+")} ${action} ${kind}`).toHaveLength(
            permitted ? 2 : 1,
          );
          if (permitted)
            expect(rows[1]).toMatchObject({
              request_id: rows[0]?.request_id,
              action,
              decision: "allow",
              status: "ok",
            });
          expect(rows[0]).toMatchObject({
            principal_kind: "person",
            via: "cli",
            client_id: "mb-cli",
            action,
            resource_kind: "dataset",
            resource_id: kind,
            dataset: kind,
            decision: permitted ? "allow" : "deny",
            reason: permitted ? null : "policy",
            status: permitted ? "decided" : "dataset_not_found",
          });
        }
      }
    },
  );

  it("answers a dataset the principal may not describe exactly like a missing one", async () => {
    const engine = stubEngine();
    const asked = vi.fn(cerbos.authorize.bind(cerbos));
    const service = serviceWith(engine, {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: asked,
    });
    const [hidden, missing] = [person(["viewer"]), person(["viewer"])];
    for (const call of [
      (who: Principal, name: string) => service.describeDataset(who, name),
      (who: Principal, name: string) => service.queryDataset(who, query(name)),
    ]) {
      asked.mockClear();
      const refused = await answer(call(hidden, "restricted_finance"));
      expect(asked).toHaveBeenCalledTimes(1);
      asked.mockClear();
      const absent = await answer(call(missing, "no_such_dataset"));
      // The same work, the same status, the same bytes.
      expect(asked).toHaveBeenCalledTimes(1);
      expect(absent).toBe(refused);
    }
    expect(engine.show).not.toHaveBeenCalled();
    expect(engine.query).not.toHaveBeenCalled();
    // The audit log keeps the difference, which no caller sees.
    const reasons = async (who: Principal) =>
      (await rowsOf(who)).map((row) => row.reason);
    expect(await reasons(hidden)).toEqual(["policy", "policy"]);
    expect(await reasons(missing)).toEqual(["not_found", "not_found"]);
  });

  it("answers a name no dataset can have, and a missing one to admin, the same way", async () => {
    const service = serviceWith(stubEngine());
    const admin = person(["admin"]);
    const refused = await answer(service.describeDataset(admin, "missing"));
    for (const name of ["../../etc/passwd", "x".repeat(10_000), "a\u0000"]) {
      expect(await answer(service.describeDataset(admin, name))).toBe(refused);
      expect(await answer(service.queryDataset(admin, query(name)))).toBe(
        refused,
      );
    }
    // Postgres text holds no NUL, so the log keeps a digest of the name and the
    // row is written all the same.
    const digest = createHash("sha256").update("a\u0000").digest("hex");
    expect(await rowsOf(admin)).toHaveLength(7);
    expect((await rowsOf(admin)).at(-1)).toMatchObject({
      resource_id: `(invalid name) ${digest}`,
      dataset: null,
      decision: "deny",
      reason: "not_found",
    });
  });

  it("records what a query did", async () => {
    const principal = person(["viewer"], "claude-desktop");
    await serviceWith(stubEngine()).queryDataset(principal, {
      dataset: "open_sales",
      aql: "metric net_sales by day",
    });
    const [decided, row] = await rowsOf(principal);
    expect(decided).toMatchObject({
      request_id: row?.request_id,
      status: "decided",
      aql_hash: null,
      sql_hash: null,
      rows: null,
    });
    expect(row).toMatchObject({
      client_id: "claude-desktop",
      aql_hash: createHash("sha256")
        .update("metric net_sales by day")
        .digest("hex"),
      sql_hash: createHash("sha256").update(SQL).digest("hex"),
      rows: 2,
      bytes: expect.stringMatching(/^[1-9]\d*$/) as unknown,
      duration_ms: expect.any(Number) as unknown,
      metrics: ["net_sales"],
      status: "ok",
      error: null,
    });
  });

  it("records an executed governed metric with real anfra and Postgres", async () => {
    const principal = person(["viewer"]);
    try {
      const result = await serviceWith(anfra.engine).queryDataset(principal, {
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
      });
      expect(result.result.records).toHaveLength(1);
      const [decided, completed] = await rowsOf(principal);
      expect(completed).toMatchObject({
        request_id: decided?.request_id,
        dataset: "ecommerce_sales",
        status: "ok",
        rows: 1,
        metrics: ["total_net_sales_excl_vat"],
      });
    } finally {
    }
  });

  it("tells an agent what to fix, and audits an engine that refused", async () => {
    const message = "a query answers 1 to 50000 rows, not 0";
    const service = serviceWith(
      stubEngine({
        query: () => Promise.reject(new SemanticRefusal("limit", message)),
      }),
    );
    const asker = person(["viewer"]);
    expect(
      await parsed(service.queryDataset(asker, query("open_sales", 0))),
    ).toEqual({ status: 400, code: "invalid_limit", message });
    expect(await rowsOf(asker)).toMatchObject([
      { status: "decided" },
      { decision: "allow", status: "invalid_limit" },
    ]);
    // The same bad limit on a hidden dataset still answers "not found".
    const hidden = await parsed(
      service.queryDataset(person(["viewer"]), query("restricted_finance", 0)),
    );
    expect(hidden.code).toBe("dataset_not_found");
  });
});

const UNAVAILABLE = {
  status: 503,
  code: "unavailable",
  message:
    "The api cannot decide or record this request right now. Retry in a few seconds.",
};

describe("failing closed", () => {
  it("refuses when the policy server is stopped, and answers again when it is back", async () => {
    // A forwarder to this checkout's Cerbos that this test stops and starts:
    // stopping the container itself would fail every other file that asks it.
    const upstream = cerbosUrl();
    const open = new Set<Socket>();
    const forwarder = createNetServer((client) => {
      const server = connect({
        host: upstream.hostname,
        port: Number(upstream.port),
      });
      for (const socket of [client, server]) {
        open.add(socket);
        socket.on("close", () => open.delete(socket));
        socket.on("error", () => socket.destroy());
      }
      client.pipe(server).pipe(client);
    });
    const listen = (port: number) =>
      new Promise<void>((resolve) =>
        forwarder.listen(port, "127.0.0.1", resolve),
      );
    await listen(0);
    const { port } = forwarder.address() as AddressInfo;
    const stop = async () => {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => forwarder.close(resolve));
    };
    const behind = createAuthorizer(
      new URL(`http://127.0.0.1:${String(port)}`),
    );
    const engine = stubEngine();
    const service = serviceWith(engine, behind);
    const principal = person(["admin"]);
    await stop();
    try {
      expect(
        await parsed(service.queryDataset(principal, query("open_sales"))),
      ).toMatchObject(UNAVAILABLE);
      expect(
        await parsed(service.describeDataset(principal, "open_sales")),
      ).toMatchObject(UNAVAILABLE);
      expect(engine.query).not.toHaveBeenCalled();
      expect(engine.show).not.toHaveBeenCalled();
      expect(await rowsOf(principal)).toMatchObject([
        { action: "query", decision: "deny", reason: "authorizer_unavailable" },
        {
          action: "describe",
          decision: "deny",
          reason: "authorizer_unavailable",
        },
      ]);
      await listen(port);
      await vi.waitFor(
        () => behind.authorize(person(["admin"]), "query", [...ASK_CERBOS]),
        { timeout: 30_000, interval: 250 },
      );
    } finally {
      await stop().catch(() => undefined);
    }
  });

  it("refuses when the policy server answers with an error", async () => {
    const broken = createServer((_request, response) => {
      response.statusCode = 500;
      response.end("{}");
    });
    await new Promise<void>((resolve) =>
      broken.listen(0, "127.0.0.1", resolve),
    );
    const { port } = broken.address() as AddressInfo;
    const engine = stubEngine();
    try {
      const service = serviceWith(
        engine,
        createAuthorizer(new URL(`http://127.0.0.1:${String(port)}`)),
      );
      expect(
        await parsed(
          service.queryDataset(person(["admin"]), query("open_sales")),
        ),
      ).toMatchObject(UNAVAILABLE);
    } finally {
      broken.close();
    }
    expect(engine.query).not.toHaveBeenCalled();
  });

  it("answers nothing it cannot record", async () => {
    const closed = new pg.Pool({ connectionString: roleUrl("audit_writer") });
    await closed.end();
    const service = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      publicBaseUrl: PUBLIC_BASE_URL,
      catalog,
      authorizer: cerbos,
      engine: stubEngine(),
      audit: createAuditLog(closed, api),
      limiter: createRateLimiter(api),
    });
    const admin = person(["admin"]);
    expect(
      await parsed(service.queryDataset(admin, query("open_sales"))),
    ).toMatchObject(UNAVAILABLE);
    expect(
      await parsed(service.describeDataset(admin, "missing")),
    ).toMatchObject(UNAVAILABLE);
  });
});

describe("the per-principal rate limit", () => {
  it("holds across two app instances, and is audited", async () => {
    const limit = { limit: 3, windowSeconds: 86400 };
    const pools = [1, 2].map(
      () => new pg.Pool({ connectionString: roleUrl("api_rw") }),
    );
    try {
      const [first, second] = pools.map((pool) =>
        serviceWith(stubEngine(), cerbos, pool, limit),
      );
      if (first === undefined || second === undefined)
        throw new Error("no pool");
      const principal = person(["viewer"]);
      const ask = (service: typeof first, who = principal) =>
        service.queryDataset(who, query("open_sales"));
      await ask(first);
      await ask(second);
      await ask(first);
      const refused = await parsed(ask(second));
      expect(refused).toMatchObject({ status: 429, code: "rate_limited" });
      const wait = Number(refused.retry_after);
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(86400);
      expect(refused.message).toBe(
        `Rate limited. Retry after ${String(wait)} s.`,
      );
      expect((await parsed(ask(first))).code).toBe("rate_limited");
      // Another principal has a count of its own.
      await ask(second, person(["viewer"]));
      expect(
        (await rowsOf(principal)).map((row) => [row.decision, row.status]),
      ).toEqual([
        ...[1, 2, 3].flatMap(() => [
          ["allow", "decided"],
          ["allow", "ok"],
        ]),
        ["deny", "rate_limited"],
        ["deny", "rate_limited"],
      ]);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  });
});

describe("old windows of the rate limit", () => {
  it("go without a take waiting for them, and every take still counts", async () => {
    const who = person(["viewer"]);
    const rows = async (older: boolean) =>
      (
        await api.query<{ count: number }>(
          `select count from query_rate where principal_kind=$1 and principal_id=$2 and window_start ${older ? "<" : ">="} now() - interval '1 day'`,
          [who.kind, who.id],
        )
      ).rows.map((row) => row.count);
    await api.query(
      "insert into query_rate(principal_kind,principal_id,window_start,count,bucket) values ($1,$2,now()-interval '2 days',7,'query')",
      [who.kind, who.id],
    );
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sweeps = 0;
    // The sweep is held open until the takes are done.
    const slow = {
      query: async (text: string, values?: unknown[]) => {
        if (text.startsWith("delete from query_rate")) {
          sweeps += 1;
          await held;
        }
        return api.query(text, values);
      },
    } as unknown as pg.Pool;
    const limit = { limit: 3, windowSeconds: 86400 };
    // Two app instances count in the same window.
    const instances = [
      createRateLimiter(slow, limit),
      createRateLimiter(slow, limit),
    ];
    const answers = [];
    for (let n = 0; n < 5; n++) answers.push(await instances[n % 2]?.take(who));
    expect(answers.map((answer) => answer?.allowed)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(sweeps).toBe(1);
    expect(await rows(true)).toEqual([7]);
    expect(await rows(false)).toEqual([5]);
    release();
    await vi.waitFor(async () => {
      expect(await rows(true)).toEqual([]);
    });
    expect(await rows(false)).toEqual([5]);
  });
});

describe("the sweep of old rate windows", () => {
  it("runs one at a time and at most once a minute per instance", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let release = () => {};
      let sweeps = 0;
      // Every take is a principal's first of its window, so each asks to sweep.
      const pool = {
        query: (text: string) => {
          if (!text.startsWith("delete from query_rate"))
            return Promise.resolve({ rows: [{ count: 1, retry_after: 60 }] });
          sweeps += 1;
          return new Promise((resolve) => {
            release = () => {
              resolve({ rows: [] });
            };
          });
        },
      } as unknown as pg.Pool;
      const limiter = createRateLimiter(pool, {
        limit: 3,
        windowSeconds: 60,
      });
      const take = () => limiter.take(person(["viewer"]));
      await take();
      expect(sweeps).toBe(1);
      // Within the minute, no second sweep starts.
      vi.advanceTimersByTime(30_000);
      await take();
      expect(sweeps).toBe(1);
      // Past the minute, the first is still running: still no second one.
      vi.advanceTimersByTime(31_000);
      await take();
      expect(sweeps).toBe(1);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      // Once it has ended, the next take past the minute starts one.
      await take();
      expect(sweeps).toBe(2);
      await take();
      expect(sweeps).toBe(2);
      release();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a CLI token's query", () => {
  const form = (fields: Record<string, string>, headers = {}) => ({
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });

  it("is audited with the browser session that approved the token", async () => {
    const { cookie } = await signIn();
    const started = await json(
      await send(
        "/api/auth/device/code",
        form({
          client_id: CLI_CLIENT_ID,
          scope: "metrics:read offline_access",
          resource: API,
        }),
      ),
    );
    const userCode = String(started.user_code);
    const deviceCode = String(started.device_code);
    try {
      const signedIn = { cookie, origin: BASE };
      await send("/device", form({ user_code: userCode }, signedIn));
      await send(
        "/device",
        form({ user_code: userCode, decision: "approve" }, signedIn),
      );
      // The CLI polls once the interval has passed.
      await migrator.query("update device_code set last_polled_at = null");
      const tokens = await json(
        await send(
          "/api/auth/oauth2/token",
          form({
            client_id: CLI_CLIENT_ID,
            resource: API,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: deviceCode,
          }),
        ),
      );
      const accessToken = String(tokens.access_token);
      const whoami = await rest.request("/api/v1/whoami", {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      const principal = (await whoami.json()) as Principal;
      principal.id = `${PREFIX}${principal.id}`;
      const sid = decodeJwt(accessToken).sid;

      await serviceWith(stubEngine()).queryDataset(
        principal,
        query("open_sales"),
      );

      expect(principal).toMatchObject({ client_id: CLI_CLIENT_ID, sid });
      const live = await api.query("select 1 from session where id = $1", [
        sid,
      ]);
      expect(live.rowCount).toBe(1);
      expect(await rowsOf(principal)).toMatchObject([
        { session_id: sid, client_id: CLI_CLIENT_ID, status: "decided" },
        { session_id: sid, client_id: CLI_CLIENT_ID, status: "ok" },
      ]);
    } finally {
      await migrator.query("delete from device_code where user_code = $1", [
        userCode,
      ]);
    }
  });

  it("is audited with no session when the caller has none", async () => {
    const principal = person(["viewer"]);
    await serviceWith(stubEngine()).queryDataset(
      principal,
      query("open_sales"),
    );
    expect(await rowsOf(principal)).toMatchObject([
      { session_id: null },
      { session_id: null },
    ]);
  });
});

describe("the decision is on record before anfra is asked", () => {
  const decision = (principal: Principal) =>
    api.query(
      "select * from audit_event where principal_id = $1 and status = 'decided'",
      [principal.id],
    );

  it("leaves its decision row when anfra throws, and records the failure under the same id", async () => {
    const service = serviceWith(
      stubEngine({ query: () => Promise.reject(new Error("anfra is down")) }),
    );
    const principal = person(["viewer"]);

    expect(
      await parsed(service.queryDataset(principal, query("open_sales"))),
    ).toMatchObject({ status: 502, code: "engine_unavailable" });

    const [decided, failed] = await rowsOf(principal);
    expect(decided).toMatchObject({ decision: "allow", status: "decided" });
    expect(failed).toMatchObject({
      request_id: decided?.request_id,
      status: "engine_unavailable",
      error: "engine_error",
    });
    expect(JSON.stringify(await rowsOf(principal))).not.toContain(
      "anfra is down",
    );
  });

  it("leaves its decision row when anfra never answers", async () => {
    const service = serviceWith(
      stubEngine({ query: () => new Promise<never>(() => undefined) }),
    );
    const principal = person(["viewer"]);

    void service.queryDataset(principal, query("open_sales"));

    await vi.waitFor(async () => {
      expect((await decision(principal)).rowCount).toBe(1);
    });
    expect(await rowsOf(principal)).toHaveLength(1);
  });

  it("calls anfra for nothing when the decision cannot be written", async () => {
    const closed = new pg.Pool({ connectionString: roleUrl("audit_writer") });
    await closed.end();
    const engine = stubEngine();
    const service = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      publicBaseUrl: PUBLIC_BASE_URL,
      catalog,
      authorizer: cerbos,
      engine,
      audit: createAuditLog(closed, api),
      limiter: createRateLimiter(api),
    });

    await answer(service.queryDataset(person(["admin"]), query("open_sales")));
    await answer(service.describeDataset(person(["admin"]), "open_sales"));

    expect(engine.query).not.toHaveBeenCalled();
    expect(engine.show).not.toHaveBeenCalled();
  });

  it("records a describe whose answer is not a dataset as the failure it is", async () => {
    const service = serviceWith(
      stubEngine({
        show: () =>
          Promise.resolve({
            object: { kind: "repo" as const, datasets: [] },
            diagnostics: [],
          }),
      }),
    );
    const principal = person(["viewer"]);

    expect(
      await parsed(service.describeDataset(principal, "open_sales")),
    ).toMatchObject({ status: 502 });

    expect(await rowsOf(principal)).toMatchObject([
      { status: "decided" },
      { status: "engine_unavailable", action: "describe" },
    ]);
  });
});

describe("a batch to Cerbos", () => {
  const one = { kind: "dataset", id: "d", attr: {} } as const;

  it("is refused when it names a resource twice", async () => {
    await expect(
      cerbos.authorize(person(["admin"]), "describe", [
        one,
        { ...one, attr: { tags: ["domain:sales"] } },
      ]),
    ).rejects.toBeInstanceOf(DuplicateResource);
  });

  it.each([
    ["answers in another order", ["b", "a"]],
    ["answers for something else", ["a", "c"]],
    ["answers fewer", ["a"]],
  ])("is refused when Cerbos %s", async (_, answered) => {
    const swapped = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          requestId: "r",
          results: answered.map((id) => ({
            resource: { kind: "dataset", id },
            actions: { describe: "EFFECT_ALLOW" },
          })),
        }),
      );
    });
    await new Promise<void>((resolve) =>
      swapped.listen(0, "127.0.0.1", resolve),
    );
    const { port } = swapped.address() as AddressInfo;
    try {
      await expect(
        createAuthorizer(new URL(`http://127.0.0.1:${String(port)}`)).authorize(
          person(["admin"]),
          "describe",
          [
            { ...one, id: "a" },
            { ...one, id: "b" },
          ],
        ),
      ).rejects.toMatchObject({ name: "AuthorizerUnavailable" });
    } finally {
      swapped.close();
    }
  });
});

describe("a rate limit that cannot count", () => {
  it("refuses the request and says so in the log", async () => {
    const service = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      publicBaseUrl: PUBLIC_BASE_URL,
      catalog,
      authorizer: cerbos,
      engine: stubEngine(),
      audit,
      limiter: {
        take: () => Promise.reject(new Error("no counter")),
        peek: () => Promise.reject(new Error("no counter")),
      },
    });
    const principal = person(["admin"]);

    expect(
      await parsed(service.describeDataset(principal, "open_sales")),
    ).toMatchObject({ status: 503, code: "unavailable" });

    expect(await rowsOf(principal)).toMatchObject([
      {
        decision: "deny",
        reason: "rate_limit_unavailable",
        error: "engine_error",
      },
    ]);
    expect(JSON.stringify(await rowsOf(principal))).not.toContain("no counter");
  });

  it("limits describe as it limits query, one count between them", async () => {
    const service = serviceWith(stubEngine(), cerbos, api, {
      limit: 2,
      windowSeconds: 86400,
    });
    const principal = person(["viewer"]);

    await service.describeDataset(principal, "open_sales");
    await service.queryDataset(principal, query("open_sales"));

    expect(
      await parsed(service.describeDataset(principal, "open_sales")),
    ).toMatchObject({ status: 429, code: "rate_limited" });
    expect(
      await parsed(service.queryDataset(principal, query("open_sales"))),
    ).toMatchObject({ status: 429, code: "rate_limited" });
  });
});

describe("a Postgres that stalls", () => {
  it("cancels a statement at the pool's deadline", async () => {
    const pool = deadlinedPool(roleUrl("api_rw"), 300);
    try {
      await expect(pool.query("select pg_sleep(30)")).rejects.toMatchObject({
        code: "57014",
      });
    } finally {
      await pool.end();
    }
  });

  it("refuses a request whose audit write is held up, without holding the request", async () => {
    const stalled = deadlinedPool(roleUrl("audit_writer"), 500);
    const locker = await migrator.connect();
    const engine = stubEngine();
    const service = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      publicBaseUrl: PUBLIC_BASE_URL,
      catalog,
      authorizer: cerbos,
      engine,
      audit: createAuditLog(stalled, api),
      limiter: createRateLimiter(api),
    });
    try {
      expect((await stalled.query("show statement_timeout")).rows).toEqual([
        { statement_timeout: "500ms" },
      ]);
      await locker.query("begin");
      await locker.query("lock table audit_event in access exclusive mode");
      expect(
        await parsed(
          service.queryDataset(person(["admin"]), query("open_sales")),
        ),
      ).toMatchObject(UNAVAILABLE);
      expect(engine.query).not.toHaveBeenCalled();
    } finally {
      await locker.query("rollback");
      locker.release();
      await stalled.end();
    }
  });
});

describe("a Postgres that stops answering", () => {
  it("is given up on by the client at its own deadline", async () => {
    const real = new URL(roleUrl("api_rw"));
    const postgres = { host: real.hostname, port: Number(real.port) };
    let frozen = false;
    const sockets: Socket[] = [];
    // A relay to Postgres that can be made to swallow everything, the way a
    // hung server or a dropped network does: nothing is cancelled server-side.
    const relay = createNetServer((client) => {
      const upstream = connect(postgres);
      sockets.push(client, upstream);
      client.on("data", (chunk) => frozen || upstream.write(chunk));
      upstream.on("data", (chunk) => frozen || client.write(chunk));
      for (const socket of [client, upstream]) socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const { port } = relay.address() as AddressInfo;
    real.hostname = "127.0.0.1";
    real.port = String(port);
    const pool = deadlinedPool(real.href, 60_000, 300);
    try {
      await pool.query("select 1");
      expect(pool.options.query_timeout).toBe(300);
      frozen = true;
      await expect(pool.query("select 1")).rejects.toThrow(/timeout/i);
    } finally {
      sockets.forEach((socket) => socket.destroy());
      relay.close();
      await pool.end();
    }
  });
});

describe("a batch with a repeated resource", () => {
  it("is refused as its own error, and logged as such", async () => {
    const one = { kind: "dataset", id: "d", attr: {} } as const;
    await expect(
      cerbos.authorize(person(["admin"]), "describe", [one, one]),
    ).rejects.toBeInstanceOf(DuplicateResource);

    const service = serviceWith(stubEngine(), {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: () => Promise.reject(new DuplicateResource()),
    });
    const principal = person(["admin"]);
    expect(
      await parsed(service.queryDataset(principal, query("open_sales"))),
    ).toMatchObject(UNAVAILABLE);
    expect(await rowsOf(principal)).toMatchObject([
      { decision: "deny", reason: "duplicate_resource" },
    ]);
  });
});
