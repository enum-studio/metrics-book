import { pageFilters, trendRanges } from "@metrics-book/charts/page-filters";
import {
  pageReadRequest,
  railRequests,
  seriesAql,
} from "@metrics-book/charts/page-queries";
import { describe, expect, it, vi } from "vitest";
import type { Principal } from "../access/principal.js";
import { createLogger } from "../log.js";
import {
  createCompilePagesAhead,
  NotThePlanner,
  plannedRequests,
} from "./compile-pages-ahead.js";
import { createPageRead, type PageReadLine } from "./page-read.js";
import type { QueryAnswer } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";

// The compile ahead plans what a browser asks: see visit-queries.test.ts.

const AT = Date.parse("2026-11-24T12:00:00Z");
const ORDERS = { metric: "orders", dataset: "shop" };
const FILTERS = [
  { name: "period", kind: "period", default: "year_to_date" },
] as const;
const badges = railRequests(
  { groups: [{ pages: [{ badge: ORDERS }] }], filters: FILTERS },
  () => "orders.ordered_at",
  { today: "2026-11-24", weekStarts: "monday" },
);
/** A page's read as any open page's browser sends it, with no filter set. */
const BROWSER_BODY = JSON.parse(
  pageReadRequest({
    viewer: "person:p1",
    interactive: true,
    filters: {},
    parameter: null,
  }),
) as Record<string, unknown>;
const reader: Principal = {
  kind: "person",
  id: "p1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
};

describe("the compile ahead", () => {
  it("plans the rail's badges, then each page as a browser opens it, running nothing", async () => {
    const bodies: unknown[] = [];
    const times: (number | undefined)[] = [];
    const planned = {
      dataset: "shop",
      aql: "a page's query",
      input: undefined,
    };
    const pageRead = {
      start: (_who: unknown, _path: unknown, body: unknown) => {
        bodies.push(body);
        return Promise.resolve({ requests: [planned] } as never);
      },
    };
    const plan = plannedRequests({
      pageRead,
      pageReadAt: () => pageRead,
      railQueries: (_who, _id, at) => {
        times.push(at);
        return Promise.resolve(badges);
      },
      pagePaths: () => ["a"],
      logger: createLogger("error"),
    });
    const texts = badges.map(({ dataset, aql, input }) => ({
      dataset,
      aql,
      input,
    }));
    expect(await plan()).toEqual([...texts, planned]);
    expect(bodies).toEqual([{ ...BROWSER_BODY, plan: true }]);
    // The next day's pass asks the badges as of the next day.
    await plan(AT);
    expect(times).toEqual([undefined, AT]);
  });

  it("still plans the pages when the rail's badges cannot be planned", async () => {
    const plan = plannedRequests({
      pageRead: {
        start: () => Promise.resolve({ requests: [] } as never),
      },
      railQueries: () => Promise.reject(new Error("down")),
      pagePaths: () => ["a"],
      logger: createLogger("error"),
    });
    expect(await plan()).toEqual([]);
  });

  it("stops when the badges ask the planner to decide for someone else, wrapped or not", async () => {
    for (const refusal of [
      new NotThePlanner(),
      new Error("unavailable", { cause: new NotThePlanner() }),
    ])
      await expect(
        plannedRequests({
          pageRead: {
            start: () => Promise.reject(new Error("no page is planned")),
          },
          railQueries: () => Promise.reject(refusal),
          pagePaths: () => ["a"],
          logger: createLogger("error"),
        })(),
      ).rejects.toBe(refusal);
  });

  it("holds each KPI's prior period, which the browser asks for on the first hover", async () => {
    const pageRead = createPageRead({
      pages: {
        getPage: () =>
          Promise.resolve({
            days: { today: "2026-11-24", through: "2026-11-23" },
            sections: [
              {
                blocks: [{ kpi_tiles: { metrics: [ORDERS], sparkline: true } }],
              },
            ],
            filter_definitions: [...FILTERS],
            filters: ["period"],
            parameter: null,
            areas: [],
          }),
      },
      catalog: {
        forPrincipal: () => ({
          getMetric: () =>
            Promise.resolve({ values: { date: "orders.ordered_at" } }),
          pageMetricDescriptors: () => Promise.resolve({}),
          pageDescriptions: () =>
            Promise.resolve({ metrics: {}, dimensions: {} }),
          catalogTree: () => Promise.reject(new Error("not read here")),
          tableSchema: () => Promise.reject(new Error("not read here")),
        }),
      },
      queries: {
        weekStarts: "monday",
        queryDataset: (_who, { aql }) => {
          const fields = [...aql.matchAll(/(\w+):\s/gu)].map(
            (match) => match[1] ?? "",
          );
          return Promise.resolve({
            result: { fields, records: [fields.map(() => "1")] },
            columns: fields.map((name) => ({ name })),
            total_rows: 1,
            result_id: null,
          } as unknown as QueryAnswer);
        },
      },
      datasets: { rowRules: () => [] },
      limiter: {
        take: () => Promise.resolve({ allowed: true }),
        peek: () => Promise.resolve({ allowed: true }),
      } as unknown as RateLimiter,
    });
    const lines: PageReadLine[] = [];
    const opened = await pageRead.start(reader, "a", BROWSER_BODY, "r", {
      interactive: true,
    });
    await opened.run((line) => {
      lines.push(line);
    });
    const onHover = lines.flatMap((line) =>
      "deferred" in line ? line.deferred.map(({ query }) => query) : [],
    );
    expect(onHover).toHaveLength(1);
    const requests = await plannedRequests({
      pageRead,
      pagePaths: () => ["a"],
      logger: createLogger("error"),
    })();
    for (const { dataset, aql, input } of onHover)
      expect(requests).toContainEqual({ dataset, aql, input });
  });

  it("holds each trend's other metrics last, which the browser asks for once picked, and no read does", async () => {
    const trend = (metrics: string[], more = {}) => ({
      metrics: metrics.map((metric) => ({ metric, dataset: "shop" })),
      grain: "month",
      ...more,
    });
    const pages: Record<string, Record<string, unknown>[]> = {
      a: [
        { trend: trend(["orders", "returns", "hidden", "undated"]) },
        { trend: trend(["orders", "refunds"], { draw: "own_chart" }) },
      ],
      b: [{ trend: trend(["orders", "refunds"], { compare: false }) }],
    };
    const filters = [
      ...FILTERS,
      { name: "compare", kind: "compare", default: "prior_year" },
    ];
    const ran: string[] = [];
    const pageRead = createPageRead({
      pages: {
        getPage: (_who: Principal, path: string) =>
          Promise.resolve({
            days: { today: "2026-11-24", through: "2026-11-23" },
            sections: [{ blocks: pages[path] }],
            filter_definitions: filters,
            filters: ["period", "compare"],
            parameter: null,
            areas: [],
          }),
      },
      catalog: {
        forPrincipal: () => ({
          getMetric: (_who: Principal, { name }: { name: string }) =>
            name === "shop.hidden"
              ? Promise.reject(new ServiceError(403, "forbidden", "No."))
              : Promise.resolve({
                  values: {
                    date: name === "shop.undated" ? null : "orders.ordered_at",
                  },
                }),
          pageMetricDescriptors: () => Promise.resolve({}),
          pageDescriptions: () =>
            Promise.resolve({ metrics: {}, dimensions: {} }),
          catalogTree: () => Promise.reject(new Error("not read here")),
          tableSchema: () => Promise.reject(new Error("not read here")),
        }),
      },
      queries: {
        weekStarts: "monday",
        queryDataset: (_who: Principal, { aql }: { aql: string }) => {
          ran.push(aql);
          return Promise.reject(
            new ServiceError(400, "invalid_query", "Not run."),
          );
        },
      },
      datasets: { rowRules: () => [] },
      limiter: {
        take: () => Promise.resolve({ allowed: true }),
        peek: () => Promise.resolve({ allowed: true }),
      } as unknown as RateLimiter,
    } as unknown as Parameters<typeof createPageRead>[0]);
    // As the browser writes them (apps/web/src/pages/blocks/trend.tsx).
    const page = pageFilters(
      filters as unknown as Parameters<typeof pageFilters>[0],
      {},
      { today: "2026-11-24", weekStarts: "monday" },
    );
    const { range, comparison } = trendRanges({ grain: "month" }, page);
    if (comparison === null) throw new Error("the page compares");
    const picked = (metric: string, over: typeof range) => ({
      dataset: "shop",
      aql: seriesAql(metric, "orders.ordered_at", over, "month"),
      input: page.input,
    });
    const closed = [
      picked("returns", range),
      picked("returns", comparison),
      picked("refunds", range),
    ];
    const plan = plannedRequests({
      pageRead,
      pagePaths: () => Object.keys(pages),
      logger: createLogger("error"),
    });
    const visit = await plan();
    expect(visit.length).toBeGreaterThan(0);
    const texts = (requests: unknown[]) =>
      requests.map((request) => JSON.stringify(request));
    // Boot plans what opening the pages sends, and none of these.
    expect(texts(visit)).not.toEqual(
      expect.arrayContaining([texts(closed)[0]]),
    );
    expect(texts(await plan(undefined, "closed_trends"))).toEqual(
      texts(closed),
    );
    expect(texts(await plan(undefined, "all"))).toEqual(
      texts([...visit, ...closed]),
    );
    // A read asked to list them still runs none, for a reader or the warm-up.
    const opened = await pageRead.start(reader, "a", BROWSER_BODY, "r", {
      interactive: true,
      closedTrends: true,
    });
    await opened.run(() => undefined);
    // The plan is what a route answers: it never names them.
    expect(opened.plan.queries.length).toBeGreaterThan(0);
    expect(JSON.stringify(opened.plan)).not.toContain(closed[0]?.aql);
    expect(ran.length).toBeGreaterThan(0);
    expect(ran).not.toContain(closed[0]?.aql);
    expect(ran).not.toContain(closed[1]?.aql);
  });

  it("tells a running pass to end once the api shuts down", async () => {
    const looked: boolean[] = [];
    const ahead = createCompilePagesAhead({
      planned: () => Promise.resolve([]),
      closedTrends: () => Promise.resolve([]),
      compile: async (_requests, stop) => {
        looked.push(stop());
        await vi.waitFor(() => {
          expect(stop()).toBe(true);
        });
        looked.push(stop());
        return {
          asked: 0,
          present: 0,
          kept: 0,
          skipped: 0,
          moved: 0,
          stopped: true,
          ms: 1,
        };
      },
      trigger: () => Promise.resolve({ runs: "a", catalog: "x" }),
      audit: { record: () => Promise.resolve() },
      logger: createLogger("error"),
      pollMs: 1,
    });
    ahead.start();
    await vi.waitFor(() => {
      expect(looked).toEqual([false]);
    });
    await ahead.stop();
    expect(looked).toEqual([false, true]);
  });

  it("compiles the closed trends once after boot, then with the pages at each change", async () => {
    const trigger = { runs: "a", catalog: "x" };
    const recorded: string[] = [];
    const compiled: string[][] = [];
    const request = (aql: string) => ({
      dataset: "shop",
      aql,
      input: undefined,
    });
    const ahead = createCompilePagesAhead({
      planned: () => Promise.resolve([request("a visit"), request("a trend")]),
      closedTrends: () => Promise.resolve([request("a trend")]),
      compile: (requests) => {
        compiled.push(requests.map(({ aql }) => aql));
        return Promise.resolve({
          asked: requests.length,
          present: 0,
          kept: requests.length,
          skipped: 0,
          moved: 0,
          stopped: false,
          ms: 1,
        });
      },
      trigger: () => Promise.resolve({ ...trigger }),
      audit: {
        record: ({ resource }) => {
          recorded.push(resource.id);
          return Promise.resolve();
        },
      },
      logger: createLogger("error"),
      pollMs: 1,
    });
    ahead.start();
    await vi.waitFor(() => {
      expect(recorded).toEqual(["pages:closed_trends"]);
    });
    trigger.runs = "b";
    await vi.waitFor(() => {
      expect(recorded).toEqual(["pages:closed_trends", "pages:publish"]);
    });
    await ahead.stop();
    expect(compiled).toEqual([["a trend"], ["a visit", "a trend"]]);
  });
});
