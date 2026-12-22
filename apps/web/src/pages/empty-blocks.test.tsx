import { mapHeatOf } from "@metrics-book/charts/page-queries";
import { statementLines } from "@metrics-book/charts/profit-and-loss";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { trendQuery } from "./blocks/data";
import { heatQuery, mapQuery, type MapAnswer } from "./blocks/map/data";
import { pivotPartQuery } from "./blocks/pivot/data";
import {
  statementQuery,
  type StatementData,
} from "./blocks/profit-and-loss/data";
import { pageQuery, type Page } from "./data";
import { pageFilters } from "./filters";
import { close, openAt, PAGE, SHELL, TODAY } from "./test-open";

// An empty map draws no chart; ECharts would only slow the test.
vi.mock("../charts/map", () => ({ heatRamp: () => [], default: () => null }));

afterEach(close);

/**
 * Which blocks beside a table may say that they read nothing, and so leave
 * their section out of a page with a statement. empty-sections.test.tsx holds
 * the rule itself.
 */
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const SALES = { dataset: "shop", metric: "net_sales" };
const ORDERS = { dataset: "shop", metric: "orders" };
type Inputs = Readonly<Record<string, unknown>>;
type Seeds = readonly (readonly [QueryKey, unknown])[];

/** Opens a statement's page with this block in a section named Passes. */
const show = (name: string, inputs: Inputs, seeds: Seeds) =>
  openAt("/pages/sales/overview", (client: QueryClient) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [
        { blocks: [{ statement: { size: "a4" } }] },
        { title: "Passes", blocks: [{ [name]: inputs }] },
      ],
    } as unknown as Page);
    for (const [queryKey, data] of seeds)
      if (data instanceof ApiError)
        client.getQueryCache().build(client, { queryKey }).setState({
          status: "error",
          error: data,
          errorUpdateCount: 1,
          errorUpdatedAt: Date.now(),
        });
      else client.setQueryData(queryKey, data);
  });
const passes = () =>
  document.querySelectorAll<HTMLElement>(".block-stack > section")[1];
const closing = () =>
  document.querySelector("[data-sections-empty]")?.textContent;
const expectLeftOut = () => {
  expect(passes()?.hidden).toBe(true);
  expect(closing()).toBe("Nothing in this period: Passes");
};
const expectKept = () => {
  expect(passes()?.hidden).toBe(false);
  expect(passes()?.querySelector("[data-empty-state]")).not.toBeNull();
  expect(closing()).toBeUndefined();
};

const trend = (metrics: Inputs[]): [Inputs, Seeds] => [
  { metrics, grain: "day", compare: false, annotations: false },
  [
    [
      trendQuery(SALES, FILTERS, null, "day", false).queryKey,
      {
        label: "Net sales",
        governed: "Net sales",
        format: null,
        direction: null,
        current: [],
        previous: [],
      },
    ],
  ],
];
const pivot = (
  metrics: Inputs[],
  date: string | null = "shop.day",
): [Inputs, Seeds] => {
  const inputs = { rows: "shop.store", columns: "shop.kind", metrics };
  return [
    inputs,
    [
      [
        pivotPartQuery(inputs, 0, "cells", FILTERS, null, "person:viewer")
          .queryKey,
        {
          cells: [],
          partial: false,
          capped: false,
          truncated: false,
          limit: 100,
          format: null,
          date,
          csv: null,
        },
      ],
    ],
  ];
};
const POINTS: MapAnswer = {
  points: [],
  missing: 0,
  capped: false,
  label: "Net sales",
  format: null,
  direction: null,
  amount: true,
  dated: true,
  csv: null,
  data: { columns: [], rows: [] },
};
const map = (metrics: Inputs[], extra: Inputs = {}): [Inputs, Seeds] => {
  const inputs = {
    points: "stores.location_id",
    latitude: "stores.latitude",
    longitude: "stores.longitude",
    metrics,
    ...extra,
  };
  return [
    inputs,
    [[mapQuery(SALES, inputs, FILTERS, null, "current").queryKey, POINTS]],
  ];
};

it.each([
  ["trend", trend],
  ["pivot", pivot],
  ["map", map],
] as const)(
  "leaves out a %s that read nothing, unless another of its metrics may have values",
  async (name, block) => {
    await show(name, ...block([SALES]));
    expectLeftOut();
    close();
    await show(name, ...block([SALES, ORDERS]));
    expectKept();
  },
);

it("keeps a pivot and a map without dates, and does not blame the period", async () => {
  await show("pivot", ...pivot([SALES], null));
  expectKept();
  expect(passes()?.textContent).toContain("Nothing to show");
  close();
  const [inputs, [seed]] = map([SALES]);
  if (seed === undefined) throw new Error("No seed");
  await show("map", inputs, [[seed[0], { ...POINTS, dated: false }]]);
  expectKept();
  expect(passes()?.textContent).toContain("Nothing to show");
  expect(document.body.textContent).not.toContain("in this period");
});

it("keeps a map whose rows have no usable place, which its note counts", async () => {
  const [inputs, [seed]] = map([SALES]);
  if (seed === undefined) throw new Error("No seed");
  await show("map", inputs, [
    [seed[0], { ...POINTS, missing: 1, data: { columns: [], rows: [["1"]] } }],
  ]);
  expectKept();
  expect(passes()?.querySelector("[data-map-note]")).not.toBeNull();
});

const HEAT = {
  heat: {
    points: "customers.customer_id",
    latitude: "customers.latitude",
    longitude: "customers.longitude",
    metric: "shop.number_of_customers",
  },
};
const PLACE = {
  key: "7",
  label: "Seven",
  latitude: 55,
  longitude: 12,
  category: null,
  value: 3,
};
/** A map without points, over a heat layer with this answer. */
const showHeat = (answer: MapAnswer | ApiError) => {
  const [inputs, seeds] = map([SALES], HEAT);
  const heat = mapHeatOf(inputs);
  if (heat === null) throw new Error("No heat");
  return show("map", inputs, [
    ...seeds,
    [heatQuery(heat, FILTERS, null).queryKey, answer],
  ]);
};

it("leaves out a map without points whose heat has no places either", async () => {
  await showHeat(POINTS);
  expectLeftOut();
});

it.each<[string, MapAnswer | ApiError, string]>([
  ["has places", { ...POINTS, points: [PLACE] }, "there are no points"],
  ["is masked", { ...POINTS, masked: true }, "is masked for you"],
  ["failed", new ApiError(503, "unavailable", "No answer"), "No answer"],
])(
  "keeps a map without points whose heat %s, and says why it shows none",
  async (_, answer, why) => {
    await showHeat(answer);
    expectKept();
    const note = passes()?.querySelector("[data-map-note]")?.textContent;
    expect(note).toContain("The heat is not shown: ");
    expect(note).toContain(why);
  },
);

it("leaves out a profit and loss without a value, and keeps one with a line withheld", async () => {
  const inputs = { lines: [{ metric: SALES }] };
  const key = statementQuery(
    inputs,
    FILTERS,
    null,
    undefined,
    "person:viewer",
    undefined,
  ).queryKey;
  const empty: StatementData = {
    lines: statementLines(inputs).map((line) => ({
      ...line,
      name: "Net sales",
      format: null,
      lowerIsBetter: false,
    })),
    grain: "month",
    steps: ["2026-11-01"],
    current: [null],
    comparison: null,
    cells: [[null]],
    withheld: [],
  };
  await show("profit_and_loss", inputs, [[key, empty]]);
  expectLeftOut();
  close();
  await show("profit_and_loss", inputs, [[key, { ...empty, withheld: [0] }]]);
  expect(passes()?.hidden).toBe(false);
  expect(closing()).toBeUndefined();
});
