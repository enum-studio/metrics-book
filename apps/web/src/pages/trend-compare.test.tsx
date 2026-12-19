import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { tileQuery } from "./blocks/data";
import { pageQuery } from "./data";
import { pageFilters } from "./filters";
import { close, openAt, PAGE, SHELL, TODAY } from "./test-open";

type Rows = [string, number][];
const served = vi.hoisted(
  (): {
    parts: Record<string, [string, number][]>;
    series: (aql: string) => [string, number][];
  } => ({ parts: {}, series: () => [] }),
);
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  const answer = (rows: Rows, fields = ["bucket", "value"]) => ({
    columns: [],
    result: { fields, records: rows },
    result_id: "result",
    next_cursor: null,
    has_more: false,
    total_rows: rows.length,
    masked_fields: [],
  });
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/v1/me/recents")
          return new Response(null, { status: 204 });
        if (path === "/api/v1/query") {
          const { aql } = (await request.json()) as { aql: string };
          return Response.json(
            aql.includes("bucket")
              ? answer(served.series(aql))
              : answer([["1", 1]], ["value"]),
          );
        }
        const lines = [
          ...Object.entries(served.parts).map(([part, rows]) => ({
            block: "0.0",
            part,
            answer: answer(rows),
          })),
          { done: true, queries: 1 },
        ];
        return new Response(
          lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
          { headers: { "content-type": "application/x-ndjson" } },
        );
      },
    }),
  };
});
vi.mock("../charts/line", () => ({
  LineView: (props: { categories: string[] }) => (
    <div data-line data-points={props.categories.join("|")} />
  ),
}));

afterEach(close);

const SALES = { dataset: "shop", metric: "net_sales" };
const METRIC = {
  label: "Net sales",
  format: "#,##0",
  tags: [],
  values: { date: "orders.ordered_at" },
};

/** A month's first day, `index` months after January 2025. */
const month = (index: number) =>
  `${String(2025 + Math.floor(index / 12))}-${String((index % 12) + 1).padStart(2, "0")}-01`;
/** Thirteen months to November 2026, and last year's from the history's start in January 2025. */
const CURRENT: Rows = Array.from({ length: 13 }, (_, index) => [
  month(10 + index),
  210 + index,
]);
const PREVIOUS: Rows = Array.from({ length: 11 }, (_, index) => [
  month(index),
  100 + index,
]);

const open = async (current: Rows, search = "") => {
  served.parts = {
    "trend:0:current": current,
    "trend:0:comparison": PREVIOUS,
  };
  await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      metric_descriptors: {
        viewer: "person:viewer",
        items: { "shop.net_sales": METRIC },
      },
      sections: [
        {
          blocks: [
            {
              trend: {
                metrics: [SALES],
                grain: "month",
                window: 13,
                annotations: false,
              },
            },
          ],
        },
      ],
    });
    for (const name of ["read", "trend"])
      client.setQueryDefaults(["pages", name], { enabled: true });
  });
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
/** Each row of the trend's table: its month, this year's value and last year's. */
const rows = () =>
  [...document.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")]
      .slice(0, 3)
      .map((cell) => cell.textContent),
  );

it("sets last year's values against their own months where the history starts later", async () => {
  await open(CURRENT, "?trend.0.0.view=table");
  expect(rows()).toEqual([
    ["November 2025", "210", "No value"],
    ["December 2025", "211", "No value"],
    ["January 2026", "212", "100"],
    ["February 2026", "213", "101"],
    ["March 2026", "214", "102"],
    ["April 2026", "215", "103"],
    ["May 2026", "216", "104"],
    ["June 2026", "217", "105"],
    ["July 2026", "218", "106"],
    ["August 2026", "219", "107"],
    ["September 2026", "220", "108"],
    ["October 2026", "221", "109"],
    ["November 2026", "222", "110"],
  ]);
});

it("keeps a month without rows on the line, as a gap", async () => {
  await open(CURRENT.filter(([date]) => date !== "2026-03-01"));
  expect(
    document.querySelector<HTMLElement>("[data-line]")?.dataset.points,
  ).toBe(CURRENT.map(([date]) => date).join("|"));
});

it("sets each week of a tile's sparkline against the week 52 weeks earlier", async () => {
  // The week of 9 November has no rows this year. Last year's range starts on
  // a Sunday, so it answers a week before the first one compared.
  served.series = (aql) =>
    aql.includes("2025-")
      ? [
          ["2025-10-20", 5],
          ["2025-10-27", 10],
          ["2025-11-03", 20],
          ["2025-11-10", 30],
          ["2025-11-17", 40],
          ["2025-11-24", 50],
        ]
      : [
          ["2026-10-26", 1],
          ["2026-11-02", 2],
          ["2026-11-16", 4],
          ["2026-11-23", 5],
        ];
  const filters = pageFilters(
    SHELL.filters,
    { period: "last_30_days", compare: "prior_year" },
    { today: TODAY, weekStarts: "monday" },
  );
  const tile = await new QueryClient().query(
    tileQuery(SALES, filters, null, true, {
      metric: METRIC,
      viewer: "person:viewer",
    }),
  );
  expect(
    tile.spark.map(({ value }, index) => [
      value,
      tile.previousSpark?.[index]?.value,
    ]),
  ).toEqual([
    [1, 10],
    [2, 20],
    [null, 30],
    [4, 40],
    [5, 50],
  ]);
});
