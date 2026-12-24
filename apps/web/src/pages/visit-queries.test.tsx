import { pageFilters, trendRanges } from "@metrics-book/charts/page-filters";
import {
  pageReadRequest,
  railRequests,
  screenQuery,
  seriesAql,
} from "@metrics-book/charts/page-queries";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { metricQuery } from "../catalog/values/queries";
import { pageQuery, type Page } from "./data";
import { close, openAt, OVER, PAGE, SHELL, TODAY } from "./test-open";

// The browser's half of one list. The api warms and compiles ahead what
// pageReadRequest and railRequests build and what a page's read says it left
// for later (apps/api/src/services/visit-queries.ts). A visit that asks
// anything else is cold for every reader, so this fails until the new query is
// on that list or named here as left out on purpose.

const served = vi.hoisted(() => ({
  answer: undefined as ((request: Request) => Promise<Response>) | undefined,
}));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => {
        if (served.answer === undefined) throw new Error("no answer set");
        return served.answer(request);
      },
    }),
  };
});
afterEach(() => {
  close();
  served.answer = undefined;
});

const DATE = "orders.ordered_at";
const SALES = { dataset: "shop", metric: "net_sales" };
const QUERY = "/api/v1/query";
const READ = "/api/v1/pages/sales%2Foverview/read";
const columns = (name: string) => [
  { name, adhoc: true, fieldName: name, isMeasure: true, label: name },
];
const answer = (value: number) => ({
  columns: columns("value"),
  result: { fields: ["value"], records: [[value]] },
  result_id: `result-${String(value)}`,
  next_cursor: null,
  has_more: false,
  total_rows: 1,
});
const series = (value: number, week = "2026-11-02") => ({
  ...answer(value),
  columns: [],
  result: { fields: ["bucket", "value"], records: [[week, value]] },
});
/** What the server plans for the first hover, sent with the read. */
const PRIOR = {
  dataset: "shop",
  aql: "the prior period, as the server wrote it",
  limit: 1000,
  page_size: 1000,
};

it("asks nothing the warm-up and the compile ahead do not, on opening a page and pointing at a KPI", async () => {
  const sent: { path: string; body: unknown }[] = [];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/me/recents")
      return new Response(null, { status: 204 });
    const body: unknown = await request.json();
    sent.push({ path, body });
    if (path === READ)
      return new Response(
        [
          {
            deferred: [
              { block: "0.0", part: "tile:0:previous_spark", query: PRIOR },
            ],
          },
          { block: "0.0", part: "tile:0:current", answer: answer(100) },
          { block: "0.0", part: "tile:0:comparison", answer: answer(80) },
          { block: "0.0", part: "tile:0:spark", answer: series(50) },
          { done: true, queries: 2 },
        ]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(""),
        { headers: { "content-type": "application/x-ndjson" } },
      );
    if (path !== QUERY) throw new Error(`The page asked for ${path}`);
    return Response.json(
      JSON.stringify(body) === JSON.stringify(PRIOR)
        ? // The week of the previous period that stands against 2 November.
          series(40, "2026-10-05")
        : answer(7),
    );
  };
  const page: Page = {
    ...PAGE,
    days: OVER,
    metric_descriptors: {
      viewer: "person:viewer",
      items: {
        "shop.net_sales": {
          format: "#,##0",
          tags: [],
          values: { date: DATE },
          label: "Net sales",
        },
      },
    },
    sections: [
      { blocks: [{ kpi_tiles: { metrics: [SALES], sparkline: true } }] },
    ],
  };
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    client.setQueryData(metricQuery("shop.orders").queryKey, {
      name: "orders",
      dataset: "shop",
      label: null,
      tags: [],
      values: { date: DATE },
      from_template: false,
      format: "#,##0",
    } as never);
    // Every query a page's own screen sends runs; what surrounds it is seeded.
    client.setQueryDefaults(["pages"], { enabled: true });
  });
  // The badge's number is drawn, and the KPI's.
  await vi.waitFor(() => {
    expect(document.querySelector("[data-badge]")?.textContent).toBe("7");
    expect(document.querySelector("[data-kpi-value]")?.textContent).toBe("100");
  });
  const link = document.querySelector<HTMLElement>("[data-kpi-link]");
  if (link === null) throw new Error("no KPI link");
  act(() => {
    link.focus();
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-kpi-hint]")?.textContent).toContain(
      "biggest gap",
    );
  });
  const badges = railRequests(SHELL, () => DATE, {
    today: TODAY,
    weekStarts: "monday",
  });
  expect(badges).toHaveLength(1);
  const listed = [
    {
      path: READ,
      body: JSON.parse(
        pageReadRequest({
          viewer: "person:viewer",
          interactive: true,
          filters: {},
          parameter: null,
        }),
      ) as unknown,
    },
    ...[...badges, PRIOR].map((body) => ({
      path: QUERY,
      body: JSON.parse(JSON.stringify(body)) as unknown,
    })),
  ];
  const texts = (requests: typeof sent) =>
    requests.map((request) => JSON.stringify(request)).sort();
  // The same text, not only the same fields: the api keys on it.
  expect(texts(sent)).toEqual(texts(listed));
});

it("sends what the compile ahead lists when a reader picks another metric of a trend", async () => {
  const sent: string[] = [];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/me/recents")
      return new Response(null, { status: 204 });
    if (path === READ)
      return new Response(
        ["current", "comparison"]
          .map((period) => ({
            block: "0.0",
            part: `trend:0:${period}`,
            answer: series(50),
          }))
          .concat({ done: true, queries: 2 } as never)
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(""),
        { headers: { "content-type": "application/x-ndjson" } },
      );
    if (path !== QUERY) return new Response(null, { status: 404 });
    sent.push(await request.text());
    return Response.json(series(40));
  };
  const described = (label: string) => ({
    format: "#,##0",
    tags: [],
    values: { date: DATE },
    label,
  });
  const inputs = {
    metrics: [SALES, { dataset: "shop", metric: "returns" }],
    grain: "month",
  };
  const page: Page = {
    ...PAGE,
    metric_descriptors: {
      viewer: "person:viewer",
      items: {
        "shop.net_sales": described("Net sales"),
        "shop.returns": described("Returns"),
      },
    },
    sections: [{ blocks: [{ trend: inputs }] }],
  };
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    client.setQueryDefaults(["pages"], { enabled: true });
  });
  const other = await vi.waitFor(() => {
    const found = [
      ...document.querySelectorAll<HTMLElement>("main [role=tab]"),
    ].find((each) => each.title === "returns");
    if (found === undefined) throw new Error("no other metric to pick");
    return found;
  });
  expect(sent.some((body) => body.includes("returns"))).toBe(false);
  act(() => {
    other.click();
  });
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday", shown: PAGE.filters },
  );
  const { range, comparison, grain } = trendRanges(inputs, filters);
  if (comparison === null) throw new Error("the page compares");
  // The same text the api plans (compile-pages-ahead.test.ts): it keys on it.
  await vi.waitFor(() => {
    expect(sent.filter((body) => body.includes("returns")).sort()).toEqual(
      [range, comparison]
        .map((over) =>
          JSON.stringify(
            screenQuery(
              "shop",
              seriesAql("returns", DATE, over, grain),
              filters.input,
            ),
          ),
        )
        .sort(),
    );
  });
});
