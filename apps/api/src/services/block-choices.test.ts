import { pageFilters } from "@metrics-book/charts/page-filters";
import { expect, it } from "vitest";
import type { PageAnswer } from "./pages.js";
import { refuseBlockChoices, renderedBlockChoices } from "./block-choices.js";

const metrics = [{ dataset: "sales", metric: "net_sales" }];
const applied = pageFilters(
  [],
  {},
  { today: "2026-12-05", weekStarts: "monday", shown: [] },
);
const sections: PageAnswer["sections"] = [
  {
    blocks: [
      { prose: { text: "Read it." } },
      { trend: { metrics, grain: "month", window: 13 } },
    ],
  },
];
const refusal = (search: Record<string, string | string[]>): unknown => {
  try {
    refuseBlockChoices(sections, search, applied);
    return null;
  } catch (error) {
    return error;
  }
};

it.each<Record<string, string | string[]>>([
  {},
  { period: "last_month" },
  { "trend.net_sales.grain": "week" },
  { "trend.net_sales.grain": ["quarter"] },
  // The author's own step.
  { "trend.net_sales.grain": "month" },
  { "trend.0.1.view": "table" },
])("lets %j through", (search) => {
  expect(refusal(search)).toBeNull();
});

it("says which steps a trend offers", () => {
  expect(refusal({ "trend.net_sales.grain": "day" })).toMatchObject({
    status: 400,
    code: "pages.grain_not_offered",
    field: "filters.trend.net_sales.grain",
    value: "day",
    suggestion:
      "Use week, month, quarter, or leave the key out for the page's own step.",
  });
  expect(refusal({ "trend.net_sales.grain": ["week", "day"] })).toMatchObject({
    value: "week,day",
  });
});

it.each([
  "trend.margin.grain",
  "trend.net_sales.2.grain",
  "trend.0.1.grain",
  "trend.net-sales.grain",
])("names the page's trends when %s is none of them", (key) => {
  expect(refusal({ [key]: "week" })).toMatchObject({
    code: "pages.grain_not_offered",
    suggestion: "Use trend.net_sales.grain.",
  });
});

it("names each step as an export's renderer names its trend", () => {
  const trend = (metric: string, dataset = "sales") => ({
    trend: { metrics: [{ dataset, metric }], grain: "month", window: 13 },
  });
  const page = [
    { blocks: [trend("net_sales", "finance"), trend("orders")] },
    { blocks: [] },
    { blocks: [trend("net_sales"), trend("net_sales")] },
  ];
  const search = {
    period: "last_year",
    "trend.net_sales.grain": "day",
    "trend.orders.grain": "quarter",
    "trend.net_sales.2.grain": "week",
    "trend.net_sales.3.grain": ["quarter"],
  };
  // The renderer's page has no finance, so its net sales trends move up one.
  expect(
    renderedBlockChoices(
      page,
      search,
      ({ trend }) => trend?.metrics?.[0]?.dataset !== "finance",
    ),
  ).toEqual({
    period: "last_year",
    "trend.orders.grain": "quarter",
    "trend.net_sales.grain": "week",
    "trend.net_sales.2.grain": ["quarter"],
  });
  expect(renderedBlockChoices(page, search, () => true)).toEqual(search);
});

const split = (rows: string, dataset = "sales") => ({
  table: {
    rows,
    dataset,
    splits: [
      { rows, dataset },
      { rows: "orders.customer", dataset },
    ],
  },
});

it("matches a split against its full name", () => {
  for (const width of [80, 90]) {
    const rows = "orders.".padEnd(width, "a");
    const page = [{ blocks: [split(rows)] }];
    const key = `table.${rows}.by`;
    expect(() => {
      refuseBlockChoices(page, { [key]: [rows] }, applied);
    }).not.toThrow();
    expect(() => {
      refuseBlockChoices(page, { [key]: rows + "b" }, applied);
    }).toThrow();
  }
});

it("says which splits a table offers, and names the page's tables", () => {
  const page = [{ blocks: [split("orders.country")] }];
  const asked = (search: Record<string, string>): unknown => {
    try {
      refuseBlockChoices(page, search, applied);
      return null;
    } catch (error) {
      return error;
    }
  };
  expect(asked({ "table.orders.country.by": "orders.customer" })).toBeNull();
  // A table's own search and sort are not a split.
  expect(asked({ "table.0.0.search": "ann" })).toBeNull();
  expect(asked({ "table.orders.country.by": "orders.channel" })).toMatchObject({
    status: 400,
    code: "pages.split_not_offered",
    field: "filters.table.orders.country.by",
    value: "orders.channel",
    suggestion:
      "Use orders.country, orders.customer, or leave the key out for the one the page opens on.",
  });
  expect(asked({ "table.orders.channel.by": "orders.country" })).toMatchObject({
    code: "pages.split_not_offered",
    suggestion: "Use table.orders.country.by.",
  });
});

it("names each split as an export's renderer names its table", () => {
  const page = [
    { blocks: [split("orders.country", "finance"), split("orders.country")] },
  ];
  expect(
    renderedBlockChoices(
      page,
      { "table.orders.country.2.by": "orders.customer" },
      ({ table }) => table?.dataset !== "finance",
    ),
  ).toEqual({ "table.orders.country.by": "orders.customer" });
});
