import {
  HOME_TILE_VIEW,
  pageReadRequest,
  railRequests,
} from "@metrics-book/charts/page-queries";
import { describe, expect, it } from "vitest";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createLogger } from "../log.js";
import {
  createAnswerWarmUp,
  warmPrincipal,
  type WarmShape,
} from "./answer-warm-up.js";
import type { QueryAnswer, QueryInput } from "./query.js";
import { queryAnswerCache } from "./query-answers.js";
import type { ValuesQueries } from "./metric-values.js";
import { ServiceError } from "./service-error.js";
import type { Ui } from "./ui-core.js";
import {
  createHomeReads,
  createRailQueries,
  oneAtATime,
  type RailQueries,
} from "./visit-queries.js";

// What the warm-up asks before a reader does is what a browser asks. The
// compile ahead's half is compile-pages-ahead.test.ts; the browser's, that a
// visit asks nothing outside the same list, is
// apps/web/src/pages/visit-queries.test.tsx.

const AT = Date.parse("2026-11-24T12:00:00Z");
const NO_QUERIES: ValuesQueries = {
  weekStarts: "monday",
  queryDataset: () => Promise.reject(new Error("no query is run")),
};
const DAY = { today: "2026-11-24", weekStarts: "monday" };
const ORDERS = { metric: "orders", dataset: "shop" };
const MARGIN = { metric: "margin", dataset: "finance" };
const page = (path: string, badge: typeof ORDERS | null) => ({
  path,
  title: path,
  kind: "dashboard" as const,
  subpages: [],
  badge,
  icon: null,
});
const SHELL = {
  days: { today: DAY.today, through: "2026-11-23" },
  groups: [
    {
      name: "Sales",
      pages: [
        page("a", ORDERS),
        page("b", null),
        page("c", ORDERS),
        page("d", MARGIN),
      ],
    },
  ],
  filters: [
    { name: "period", kind: "period", default: "year_to_date" },
    { name: "country", kind: "dimension", dimension: "shops.country" },
  ],
} as const;
const DATES: Record<string, string | null> = {
  "shop.orders": "orders.ordered_at",
  "finance.margin": "ledger.day",
};
const dateOf = ({ dataset, metric }: typeof ORDERS) =>
  DATES[`${dataset}.${metric}`] ?? null;

const DECLARED = {
  groups: [{ name: "Sales", pages: ["b", { page: "a", badge: ORDERS }] }],
} as unknown as Pick<PageCatalog["shell"], "groups" | "ui">;

const rail = (
  getMetric: (
    name: string,
  ) => Promise<{ values: { date: string | null } | null }> = (name) =>
    Promise.resolve({ values: { date: DATES[name] ?? null } }),
) =>
  createRailQueries({
    shell: DECLARED,
    pages: {
      getShell: () => Promise.resolve(SHELL),
    } as unknown as Parameters<typeof createRailQueries>[0]["pages"],
    catalog: {
      forPrincipal: () => ({ getMetric: (_who, { name }) => getMetric(name) }),
    },
    weekStarts: "monday",
  });

const reader: Principal = {
  kind: "person",
  id: "p1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
};
const asked = (read: RailQueries | undefined) => {
  if (read === undefined) throw new Error("no rail queries");
  return read(reader, "request-1", AT);
};

describe("the rail's queries", () => {
  it("are the browser's: each badge once, over the project's default period", async () => {
    const requests = await asked(rail());
    expect(requests).toEqual(railRequests(SHELL, dateOf, DAY));
    expect(requests.map(({ dataset }) => dataset)).toEqual(["shop", "finance"]);
    expect(requests[0]?.aql).toContain("@2026-01-01");
    expect(requests[0]?.aql).toContain("@2026-11-24");
  });

  it("leave out a badge the reader may not see or without a date, and fail when the catalog does", async () => {
    const without = await asked(
      rail((name) =>
        name === "shop.orders"
          ? Promise.reject(new ServiceError(403, "forbidden", "No"))
          : Promise.resolve({ values: { date: "ledger.day" } }),
      ),
    );
    expect(without.map(({ dataset }) => dataset)).toEqual(["finance"]);
    expect(await asked(rail(() => Promise.resolve({ values: null })))).toEqual(
      [],
    );
    await expect(
      asked(rail(() => Promise.reject(new Error("down")))),
    ).rejects.toThrow("down");
  });

  it("are none where the project declares no badge, so its shell is not read", () => {
    expect(
      createRailQueries({
        shell: {
          groups: [{ name: "Sales", pages: ["a", { page: "b", icon: "x" }] }],
        },
        pages: {
          getShell: () => Promise.reject(new Error("not read")),
        },
        catalog: {
          forPrincipal: () => {
            throw new Error("not read");
          },
        },
        weekStarts: "monday",
      }),
    ).toBeUndefined();
  });
});

describe("the home's reads", () => {
  const metric = (dataset: string, name: string, tier: string | null) => ({
    dataset,
    name,
    tier,
  });
  const TREE = {
    domains: [
      {
        metrics: [metric("shop", "a", "north_star"), metric("shop", "b", null)],
      },
      { metrics: [metric("shop", "c", "north_star")] },
    ],
  };
  const home = async (
    named: { dataset: string; metric: string }[] | undefined,
    teams: { dataset: string; metric: string }[][] = [],
    ownLists: {
      team: string;
      metrics: { dataset: string; metric: string }[];
    }[] = [],
  ) => {
    const read: unknown[] = [];
    const reads = createHomeReads({
      shell: {},
      pages: {
        getShell: () =>
          Promise.resolve({
            ...SHELL,
            ...(named && { home: { metrics: named } }),
            ...(ownLists.length > 0 && { home_teams: ownLists }),
          }),
      } as unknown as Parameters<typeof createHomeReads>[0]["pages"],
      catalog: { catalogTree: () => Promise.resolve(TREE) },
      teamNumbers: () => Promise.resolve(teams),
      queries: NO_QUERIES,
      values: () => ({
        read: (_who, name, view) => {
          read.push([name, view]);
          return Promise.resolve({} as never);
        },
      }),
    });
    if (reads === undefined) throw new Error("no home reads");
    for (const each of await reads(reader, "request-1")) await each();
    return read;
  };

  it("are the project's key numbers the reader may see, against last year, else its north stars", async () => {
    expect(
      await home([
        { dataset: "shop", metric: "b" },
        { dataset: "finance", metric: "hidden" },
        { dataset: "shop", metric: "a" },
      ]),
    ).toEqual([
      ["shop.b", HOME_TILE_VIEW],
      ["shop.a", HOME_TILE_VIEW],
    ]);
    expect(await home(undefined)).toEqual([
      ["shop.a", HOME_TILE_VIEW],
      ["shop.c", HOME_TILE_VIEW],
    ]);
  });

  it("add each held team's numbers to the project's, each read once", async () => {
    expect(
      await home(
        [{ dataset: "shop", metric: "a" }],
        [
          [
            { dataset: "shop", metric: "c" },
            { dataset: "shop", metric: "a" },
          ],
        ],
      ),
    ).toEqual([
      ["shop.a", HOME_TILE_VIEW],
      ["shop.c", HOME_TILE_VIEW],
    ]);
  });

  it("add the list shell.yml gives a team the reader holds, not another team's", async () => {
    expect(
      await home(
        [{ dataset: "shop", metric: "a" }],
        [],
        [
          { team: "viewer", metrics: [{ dataset: "shop", metric: "b" }] },
          { team: "finance", metrics: [{ dataset: "shop", metric: "c" }] },
        ],
      ),
    ).toEqual([
      ["shop.a", HOME_TILE_VIEW],
      ["shop.b", HOME_TILE_VIEW],
    ]);
  });

  it("send one query at a time, in order, past one that fails", async () => {
    let running = 0;
    let most = 0;
    const ran: string[] = [];
    const slow = async (_who: Principal, { aql }: QueryInput) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      ran.push(aql);
      if (aql === "b") throw new Error("b failed");
      return {} as QueryAnswer;
    };
    const queries = oneAtATime({
      weekStarts: "monday",
      queryDataset: slow,
      queryPageDataset: slow,
    });
    const settled = await Promise.allSettled([
      ...["a", "b", "c"].map((aql) =>
        queries.queryPageDataset?.(reader, { dataset: "shop", aql }, {}),
      ),
      queries.queryDataset(reader, { dataset: "shop", aql: "d" }),
    ]);
    expect(settled.map(({ status }) => status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect(ran).toEqual(["a", "b", "c", "d"]);
    expect(most).toBe(1);
  });

  it.each([
    ["no web app", { enabled: false, sections: { off: [] }, links: {} }],
    [
      "neither section",
      { enabled: true, sections: { off: ["home", "pages"] }, links: {} },
    ],
  ] satisfies [string, Ui][])(
    "and the rail's are none where the project serves %s",
    (_what, ui) => {
      const shell = { ...DECLARED, ui };
      const never = () => Promise.reject(new Error("not read"));
      expect(
        createHomeReads({
          shell,
          pages: { getShell: never },
          catalog: { catalogTree: never },
          queries: NO_QUERIES,
          values: () => ({ read: never }),
        }),
      ).toBeUndefined();
      expect(
        createRailQueries({
          shell,
          pages: { getShell: never },
          catalog: { forPrincipal: () => ({ getMetric: never }) },
          weekStarts: "monday",
        }),
      ).toBeUndefined();
    },
  );
});

/** A page's read as any open page's browser sends it, with no filter set. */
const BROWSER_BODY = JSON.parse(
  pageReadRequest({
    viewer: "person:p1",
    interactive: true,
    filters: {},
    parameter: null,
  }),
) as Record<string, unknown>;

const VIEWER: WarmShape = { roles: ["viewer"], attributes: {} };
const ANALYST: WarmShape = { roles: ["analyst"], attributes: {} };

/** A warm-up over two pages and a home tile whose badges answer as `query` does. */
function warming(query: (input: QueryInput) => Promise<unknown>) {
  const order: string[] = [];
  const bodies: unknown[] = [];
  const queried: QueryInput[] = [];
  let at = 0;
  const badges = railRequests(SHELL, dateOf, DAY);
  const warm = createAnswerWarmUp({
    pool: {
      query: (text: string) =>
        Promise.resolve({
          rows: text.includes("catalog_sync")
            ? [{ git_sha: "abc", at: new Date(0) }]
            : text.includes("audit_event") || text.includes("recent_visit")
              ? []
              : [{ role: "served", run_id: "run_1", at: "t1" }],
        }),
    } as never,
    pageRead: {
      start: (principal, path, body) => {
        order.push(`${principal.id} ${path}`);
        bodies.push(body);
        return Promise.resolve({ run: () => Promise.resolve() } as never);
      },
    },
    queries: {
      queryPageDataset: (principal, input) => {
        order.push(`${principal.id} ${input.dataset}`);
        queried.push(input);
        return query(input) as Promise<QueryAnswer>;
      },
    },
    queryAnswers: queryAnswerCache(),
    railQueries: () => Promise.resolve(badges),
    homeReads: (principal) =>
      Promise.resolve([
        () => {
          order.push(`${principal.id} home`);
          return Promise.resolve();
        },
      ]),
    pagePaths: ["a", "b"],
    readerShapes: () => Promise.resolve([VIEWER, ANALYST]),
    logger: createLogger("error"),
    pauseMs: 0,
    now: () => at,
  });
  return {
    warm,
    order,
    bodies,
    queried,
    badges,
    later: (ms: number) => {
      at += ms;
    },
  };
}

describe("the warm-up", () => {
  it("asks the rail's badges and the home's tiles for every shape before any page, then each page as a browser opens it", async () => {
    const { warm, order, bodies, queried, badges } = warming(() =>
      Promise.resolve({}),
    );
    const report = await warm.pass();
    const viewer = warmPrincipal(VIEWER).id;
    const analyst = warmPrincipal(ANALYST).id;
    expect(order).toEqual(
      ["shop", "finance"]
        .map((dataset) => `${viewer} ${dataset}`)
        .concat(["shop", "finance"].map((dataset) => `${analyst} ${dataset}`))
        .concat(
          ["home", "a", "b"].flatMap((path) => [
            `${viewer} ${path}`,
            `${analyst} ${path}`,
          ]),
        ),
    );
    expect(queried).toEqual([...badges, ...badges]);
    expect(bodies).toEqual(Array.from({ length: 4 }, () => BROWSER_BODY));
    expect(report).toMatchObject({
      badges: 4,
      key_numbers: 2,
      reads: 8,
      failed: 0,
    });
  });

  it("goes on past a badge a shape may not read, and asks again one the engine failed", async () => {
    let down = true;
    const { warm, order, later } = warming((input) =>
      input.dataset === "shop"
        ? Promise.reject(new ServiceError(403, "forbidden", "No"))
        : down
          ? Promise.reject(new ServiceError(503, "busy", "Busy"))
          : Promise.resolve({}),
    );
    expect(await warm.pass()).toMatchObject({
      badges: 0,
      refused: 2,
      failed: 2,
      reads: 6,
    });
    down = false;
    order.length = 0;
    later(60_000);
    expect(await warm.pass()).toMatchObject({
      badges: 2,
      retried: 2,
      failed: 0,
    });
    // The badges alone: the pages they failed beside were answered.
    expect(order).toHaveLength(4);
  });
});
