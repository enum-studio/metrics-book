import {
  pageReadRequest,
  railRequests,
} from "@metrics-book/charts/page-queries";
import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { createLogger } from "../log.js";
import { NotThePlanner, plannedRequests } from "./compile-pages-ahead.js";
import { createPageRead, type PageReadLine } from "./page-read.js";
import type { QueryAnswer } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";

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
      now: () => new Date(AT),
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
});
