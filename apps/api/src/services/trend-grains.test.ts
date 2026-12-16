import { pageFilters } from "@metrics-book/charts/page-filters";
import { expect, it } from "vitest";
import type { PageAnswer } from "./pages.js";
import { refuseTrendGrains, renderedTrendGrains } from "./trend-grains.js";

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
    refuseTrendGrains(sections, search, applied);
    return null;
  } catch (error) {
    return error;
  }
};

it.each<Record<string, string | string[]>>([
  {},
  { period: "last_month" },
  { "trend.0.1.grain": "week" },
  { "trend.0.1.grain": ["quarter"] },
  // The author's own step.
  { "trend.0.1.grain": "month" },
  { "trend.0.1.view": "table" },
])("lets %j through", (search) => {
  expect(refusal(search)).toBeNull();
});

it("says which steps a trend offers", () => {
  expect(refusal({ "trend.0.1.grain": "day" })).toMatchObject({
    status: 400,
    code: "pages.grain_not_offered",
    field: "filters.trend.0.1.grain",
    value: "day",
    suggestion:
      "Use week, month, quarter, or leave the key out for the page's own step.",
  });
  expect(refusal({ "trend.0.1.grain": ["week", "day"] })).toMatchObject({
    value: "week,day",
  });
});

it("says where the page's trends are when a key names none", () => {
  expect(refusal({ "trend.0.0.grain": "week" })).toMatchObject({
    code: "pages.grain_not_offered",
    suggestion: "Use trend.0.1.grain.",
  });
});

it("puts each step at the place an export's renderer finds its trend", () => {
  const trend = { trend: { metrics, grain: "month", window: 13 } };
  const left = { table: { metrics: [{ dataset: "finance", metric: "cost" }] } };
  const page = [
    { blocks: [left] },
    { blocks: [left, trend, left, trend] },
    { blocks: [] },
    { blocks: [trend] },
  ];
  const search = {
    period: "last_year",
    "trend.1.1.grain": "week",
    "trend.1.3.grain": ["quarter"],
    "trend.3.0.grain": "week",
  };
  expect(
    renderedTrendGrains(page, search, (block) => !("table" in block)),
  ).toEqual({
    period: "last_year",
    "trend.0.0.grain": "week",
    "trend.0.1.grain": ["quarter"],
    "trend.2.0.grain": "week",
  });
  expect(renderedTrendGrains(page, search, () => true)).toEqual(search);
});
