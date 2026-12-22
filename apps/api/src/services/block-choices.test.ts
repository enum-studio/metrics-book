import { pageFilters } from "@metrics-book/charts/page-filters";
import { expect, it } from "vitest";
import type { PageAnswer } from "./pages.js";
import {
  refuseBlockChoices,
  refuseBlockViews,
  refuseOpenRows,
  renderedBlockChoices,
} from "./block-choices.js";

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

const folds = (dataset = "sales") => ({
  table: {
    rows: "orders.country",
    dataset,
    breakdown: { by: "orders.city", kind: "one" },
  },
});

it("refuses open rows of a table that does not fold out, and names those that do", () => {
  const page = [
    { blocks: [{ prose: { text: "Read it." } }, folds()] },
    { blocks: [split("orders.country")] },
  ];
  const asked = (search: Record<string, string | string[]>): unknown => {
    try {
      refuseOpenRows(page, search);
      return null;
    } catch (error) {
      return error;
    }
  };
  expect(asked({ "table.0.1.open": ["DK", "No such country"] })).toBeNull();
  expect(
    asked({ "table.0.1.openall": ["1"], "table.0.1.closed": "DK" }),
  ).toBeNull();
  // A table's own search is no open row.
  expect(asked({ "table.1.0.search": "ann" })).toBeNull();
  expect(asked({ "table.1.0.open": "DK" })).toMatchObject({
    status: 400,
    code: "pages.open_not_offered",
    field: "filters.table.1.0.open",
    suggestion: "Use table.0.1.open.",
  });
  expect(asked({ "table.0.1.openall": "yes" })).toMatchObject({
    code: "pages.open_not_offered",
    value: "yes",
    suggestion: "Use table.0.1.openall=1, or leave the key out.",
  });
});

it("names open rows by the place their table has on an export's page", () => {
  const page = [
    { blocks: [folds("finance")] },
    { blocks: [folds("finance"), folds()] },
  ];
  const shown = ({ table }: { table?: { dataset?: string } }) =>
    table?.dataset !== "finance";
  const search = {
    "table.0.0.open": "SE",
    "table.1.1.openall": "1",
    "table.1.1.closed": ["DK"],
  };
  // The first section is gone, and so is the block before the table. The open
  // row of a table the renderer does not show is not sent at all.
  expect(renderedBlockChoices(page, search, shown)).toEqual({
    "table.0.0.openall": "1",
    "table.0.0.closed": ["DK"],
  });
  expect(renderedBlockChoices(page, search, () => true)).toEqual(search);
});

const viewed: PageAnswer["sections"] = [
  {
    blocks: [
      {
        trend: {
          metrics: [...metrics, { dataset: "sales", metric: "orders" }],
        },
      },
      {
        table: {
          rows: "country",
          columns: [{ dataset: "sales", metric: "net_sales" }],
          search: true,
          segments: { channel: ["web", "shop"], mine: "owner" },
        },
      },
      { kpi_tiles: { metrics } },
      { waterfall: {} },
      {
        map: {
          metrics,
          mix: { by: "products.category", label: "Buys more of" },
        },
      },
      { map: { metrics } },
      { map: { metrics, mix: { by: "products.category; drop" } } },
    ],
  },
];
const viewRefusal = (search: Record<string, string | string[]>): unknown => {
  try {
    refuseBlockViews(viewed, search);
    return null;
  } catch (error) {
    return error;
  }
};

it.each<Record<string, string | string[]>>([
  { "trend.0.0.metric": "sales.orders" },
  { "trend.0.0.view": ["table"] },
  {
    "table.0.1.sort": "net_sales",
    "table.0.1.direction": "asc",
    "table.0.1.page": "2",
    "table.0.1.segment": "channel:web",
    "table.0.1.search": "den",
  },
  { "waterfall.0.3.scale": "zero" },
  // What each place has more of, on a map that compares its parts.
  { "map.0.4.metric": "mix" },
  // Other choices have their own refusals.
  { "trend.net_sales.grain": "nope", "table.0.1.open": "DK", period: "x" },
])("lets a picture show its block as %j", (search) => {
  expect(viewRefusal(search)).toBeNull();
});

it.each<[string, string | string[]]>([
  ["trend.0.0.metric", "sales.margin"],
  ["trend.0.0.metric", ["sales.net_sales", "sales.orders"]],
  ["trend.0.0.step", "week"],
  // No trend stands there.
  ["trend.0.1.metric", "sales.net_sales"],
  ["trend.7.0.metric", "sales.net_sales"],
  ["table.0.1.sort", "margin"],
  ["table.0.1.direction", "down"],
  ["table.0.1.page", "-1"],
  ["table.0.1.search", "x".repeat(201)],
  ["table.0.1.search", "a\nb"],
  ["table.0.1.search", "a\u0000b"],
  // A reader's own rows: the renderer is no reader.
  ["table.0.1.segment", "mine"],
  // Tiles without a breakdown unfold nothing.
  ["kpi_tiles.0.2.unfolded", "1"],
  // A map that compares no parts has no mix to show.
  ["map.0.5.metric", "mix"],
  // Nor one whose mix the map could not read.
  ["map.0.6.metric", "mix"],
  ["constructor.0.0.name", "x"],
  ["trend.0.0.constructor", "x"],
])("refuses a picture %s as %j", (key, value) => {
  expect(viewRefusal({ [key]: value })).toMatchObject({
    status: 400,
    code: "pages.choice_not_offered",
    field: `filters.${key}`,
  });
});

it("says what a block offers a picture", () => {
  expect(viewRefusal({ "trend.0.0.metric": "sales.margin" })).toMatchObject({
    suggestion:
      "Use sales.net_sales, sales.orders, or leave the key out for the block as the page opens it.",
  });
});

it("names a picture's choices by the place its renderer finds the block at", () => {
  expect(
    renderedBlockChoices(
      viewed,
      {
        channel: "web",
        "trend.0.0.metric": "sales.orders",
        "table.0.1.sort": "net_sales",
      },
      (block) => "table" in block,
    ),
  ).toEqual({ channel: "web", "table.0.0.sort": "net_sales" });
});
