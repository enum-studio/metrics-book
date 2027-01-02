import { Hono } from "hono";
import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { Resource } from "../auth/authenticate.js";
import { createQueryService, type QueryDeps } from "../services/query.js";
import type { QueryResultLinks } from "../services/query-result-links.js";
import type { RateLimiter } from "../services/rate-limit.js";
import { queryRoutes } from "./query.js";

// Which count a question of POST /api/v1/query draws on. Only what the
// credential proved picks it: a signed-in person's own browser session has a
// count of its own, and every other caller keeps the query bucket. Both counts
// refuse here, so the question stops at the count, before any decision.

const ORIGIN = "https://metrics.example.com";
const session: Principal = {
  kind: "person",
  id: "reader",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "s1" },
};
/** An export that may ask the question below, so it reaches the count. */
const PINNED: NonNullable<Principal["page_export"]> = {
  id: "00000000-0000-4000-8000-000000000001",
  format: "pdf",
  catalog_datasets: ["sales"],
  query_datasets: ["sales"],
  row_scopes: {},
  alert_sources: {},
  record_sources: {},
  alert_rules: [],
  reference_date: "2026-12-01",
  conditions: [],
  filters: [],
};

/** The query route for one caller, and what each count was asked. */
function route(principal: Principal, separate = true) {
  const taken: { count: "query" | "questions"; asked: unknown[] }[] = [];
  const refusing = (count: "query" | "questions") =>
    ({
      take(who: Principal, ...rest: unknown[]) {
        taken.push({ count, asked: [who.kind, who.id, ...rest] });
        return Promise.resolve({ allowed: false, retryAfter: 7 });
      },
    }) as unknown as RateLimiter;
  const audited: { status?: string; reason?: string; principal: Principal }[] =
    [];
  const unreached = new Proxy(
    {},
    {
      get(_, name) {
        throw new Error(`${String(name)} is not reached`);
      },
    },
  );
  const queries = createQueryService({
    limiter: refusing("query"),
    ...(separate && { pageQuestions: refusing("questions") }),
    audit: {
      record: (event: (typeof audited)[number]) => {
        audited.push(event);
        return Promise.resolve();
      },
      recordAll: (events: typeof audited) => {
        audited.push(...events);
        return Promise.resolve();
      },
    },
    catalog: { names: () => ["sales"] },
    engine: { timeoutMs: 1000, weekStarts: "monday" },
    authorizer: unreached,
    results: unreached,
    pool: unreached,
    publicBaseUrl: new URL(ORIGIN),
    ui: unreached,
  } as unknown as QueryDeps);
  const app = new Hono().route(
    "/api/v1",
    queryRoutes(
      () => Promise.resolve(principal),
      { url: `${ORIGIN}/api/v1` } as unknown as Resource,
      queries,
      {} as QueryResultLinks,
    ),
  );
  const ask = (headers: Record<string, string> = {}, address = "", more = {}) =>
    app.request(`${ORIGIN}/api/v1/query${address}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        ...headers,
      },
      body: JSON.stringify({
        dataset: "sales",
        aql: "explore { measures { net_sales } }",
        ...more,
      }),
    });
  return { ask, taken, audited, queries };
}

it("counts a browser session's question under the person's own questions, and refuses past it with an audit row", async () => {
  const { ask, taken, audited } = route(session);
  const refused = await ask();
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe("7");
  expect(taken).toEqual([
    {
      count: "questions",
      asked: ["person", "questions:reader", "query", "dataset_query"],
    },
  ]);
  // The audit names the person, never the name of the count.
  expect(audited).toHaveLength(1);
  expect(audited[0]).toMatchObject({
    status: "rate_limited",
    reason: "rate_limited",
    principal: { id: "reader" },
  });
});

it("counts two sessions of one person together", async () => {
  const asked = [];
  for (const id of ["s1", "s2"]) {
    const { ask, taken } = route({
      ...session,
      connection: { kind: "session", id },
    });
    await ask();
    asked.push(taken);
  }
  expect(asked[0]).toHaveLength(1);
  expect(asked[1]).toEqual(asked[0]);
});

it("counts a question an admin asks while viewing as a person for that person", async () => {
  const { ask, taken } = route({
    ...session,
    impersonation: {
      id: "i1",
      actor_person_id: "admin",
      actor_session_id: "s0",
      expires_at: "2030-01-01T00:00:00.000Z",
    },
  });
  await ask();
  expect(taken.map(({ count, asked }) => [count, asked[1]])).toEqual([
    ["questions", "questions:reader"],
  ]);
});

const others: [string, Principal][] = [
  [
    "a person's API key",
    { ...session, via: "api", connection: { kind: "api_key", id: "k1" } },
  ],
  [
    "a service account",
    {
      ...session,
      kind: "service_account",
      id: "loader",
      via: "api",
      connection: { kind: "api_key", id: "k2" },
    },
  ],
  [
    "a device token of mb",
    {
      ...session,
      via: "api",
      client_id: "mb-cli",
      connection: {
        kind: "oauth",
        id: "mb-cli",
        sessionId: "s1",
      } as unknown as NonNullable<Principal["connection"]>,
    },
  ],
  [
    "an MCP token",
    {
      ...session,
      via: "mcp",
      client_id: "assistant",
      connection: {
        kind: "oauth",
        id: "assistant",
        sessionId: "s1",
      } as unknown as NonNullable<Principal["connection"]>,
    },
  ],
  [
    "a visitor of the demo",
    {
      kind: "anonymous",
      id: "anonymous",
      roles: [],
      attributes: {},
      via: "browser",
      client_id: null,
    },
  ],
  [
    "a guest of the demo",
    {
      ...session,
      kind: "anonymous",
      id: "guest:1",
      guest: { id: "guest:1", actions: new Set<string>(), address: "digest" },
    },
  ],
  [
    "a browser principal with no session credential",
    {
      kind: "person",
      id: "reader",
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    },
  ],
  [
    "an app's read for a person",
    { ...session, app_read: { app: "orders", read: "sales", unmask: [] } },
  ],
];

it.each(others)(
  "keeps %s on the query bucket, whatever the request says of itself",
  async (_, principal) => {
    const { ask, taken } = route(principal);
    const claims: Record<string, string>[] = [
      {},
      { cookie: "session=s1", "sec-fetch-site": "same-origin" },
      {
        "x-requested-with": "XMLHttpRequest",
        "x-rate-bucket": "questions",
        "x-page": "sales/overview",
      },
    ];
    for (const claim of claims) expect((await ask(claim)).status).toBe(429);
    expect(taken).toHaveLength(3);
    for (const { count, asked } of taken) {
      expect(count).toBe("query");
      expect(asked).toEqual([
        principal.kind,
        principal.id,
        "query",
        "dataset_query",
      ]);
    }
  },
);

it("refuses a field or parameter that would name the count, before any count", async () => {
  for (const principal of [session, others[0]?.[1] ?? session]) {
    const { ask, taken } = route(principal);
    expect((await ask({}, "?overRest=true")).status).toBe(400);
    for (const named of [
      { overRest: true },
      { bucket: "questions" },
      { prepaid: { kind: "prepaid_read" } },
    ])
      expect((await ask({}, "", named)).status).toBe(400);
    expect(taken).toEqual([]);
  }
});

it("keeps a page export and a caller that is not the query route on the query bucket", async () => {
  const input = {
    dataset: "sales",
    aql: "explore { measures { net_sales } }",
  };
  // MCP, search and every service call queryDataset without the route's word.
  const { queries, taken } = route(session);
  await expect(queries.queryDataset(session, input)).rejects.toMatchObject({
    status: 429,
  });
  await expect(queries.describeDataset(session, "sales")).rejects.toMatchObject(
    { status: 429 },
  );
  expect(taken.map(({ count }) => count)).toEqual(["query", "query"]);
  // An export asked for in a browser reads with that session, so only the
  // export it carries keeps its question here.
  const rendering = route({ ...session, page_export: PINNED });
  await expect(
    rendering.queries.queryDataset({ ...session, page_export: PINNED }, input, {
      overRest: true,
    }),
  ).rejects.toMatchObject({ status: 429 });
  expect(rendering.taken).toEqual([
    { count: "query", asked: ["person", "reader", "query", "dataset_query"] },
  ]);
});

it("keeps a browser session on the query bucket where no separate count is given", async () => {
  const { ask, taken } = route(session, false);
  expect((await ask()).status).toBe(429);
  expect(taken.map(({ count }) => count)).toEqual(["query"]);
});
