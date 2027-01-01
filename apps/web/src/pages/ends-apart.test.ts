import { describe, expect, it } from "vitest";
import {
  missesChange,
  NOTHING_COMPLETE,
  planUntil,
  tableWaits,
} from "./ends-apart";
import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import { filtersFor, pageFilters, type ShellFilter } from "./filters";

const SHELL: ShellFilter[] = [
  { name: "period", kind: "period", default: "month_to_date" },
  { name: "compare", kind: "compare", default: "prior_period" },
];
/** A page whose orders were last read in the month before. */
const page = (search: Record<string, string> = {}, through = "2026-12-04") =>
  pageFilters(SHELL, search, {
    today: "2026-12-05",
    through,
    late: { "shop.orders": "2026-11-28" },
    weekStarts: "monday",
  });
const said = (
  name: string,
  inputs: Record<string, unknown>,
  filters = page(),
  metric = "shop.orders",
) => missesChange(name, inputs, filtersFor(filters, [metric]), filters);

describe("a block whose own source leaves it no complete day", () => {
  it("says so where it would show a change", () => {
    for (const [name, inputs] of [
      ["trend", { grain: "day" }],
      ["table", { columns: [{ metric: "orders", change: "percent" }] }],
      ["map", { compare: true }],
      ["waterfall", {}],
      ["profit_and_loss", {}],
    ] as const)
      expect(said(name, inputs), name).toBe(true);
  });

  it("says nothing where it shows no change, still draws one, or says it itself", () => {
    for (const [name, inputs] of [
      ["trend", { grain: "day", compare: false }],
      // A window compares its own weeks, whatever the page's period holds.
      ["trend", { grain: "week", window: 8 }],
      ["table", { columns: [{ metric: "orders" }] }],
      ["map", {}],
      ["waterfall", { completed_days: true }],
      ["profit_and_loss", { period: false }],
      ["pivot", {}],
      // Each tile says it beside its own number.
      ["kpi_tiles", {}],
    ] as const)
      expect(said(name, inputs), name).toBe(false);
  });

  it("says so under a weekly trend with no whole week before its source stopped", () => {
    // November 2026 starts on a Sunday, the one day the source still holds.
    const filters = pageFilters(
      SHELL,
      { period: "last_month" },
      {
        today: "2026-12-05",
        through: "2026-12-04",
        late: { "shop.orders": "2026-11-01" },
        weekStarts: "monday",
      },
    );
    expect(said("trend", { grain: "week" }, filters)).toBe(true);
    expect(said("trend", { grain: "day" }, filters)).toBe(false);
  });

  it("leaves it to the filter bar where the whole page has none, and to a block on time", () => {
    const trend = { grain: "day" };
    expect(said("trend", trend, page({}, "2026-11-30"))).toBe(false);
    expect(said("trend", trend, page({ compare: "none" }))).toBe(false);
    expect(said("trend", trend, page(), "shop.net_sales")).toBe(false);
  });
});

it("says to which day a number set against a plan runs, and that none is complete yet", () => {
  const plan = ["shop.net_sales", "shop.plan_net_sales"];
  const on = (today: string, through: string, period = "month_to_date") =>
    planUntil(
      filtersFor(
        pageFilters(
          SHELL,
          { period },
          { today, through, weekStarts: "monday" },
        ),
        plan,
      ),
      "en-GB",
    );
  expect(on("2026-12-05", "2026-12-04")).toBe("to 4 Dec");
  expect(on("2026-12-01", "2026-11-30", "today")).toBe(NOTHING_COMPLETE);
  // A month to date on its first day is the month before, which is whole.
  expect(on("2026-12-01", "2026-11-30")).toBeUndefined();
  // Every other number keeps its period and says nothing.
  expect(planUntil(page(), "en-GB")).toBeUndefined();
});

it("says under a table with a plan that no day is complete yet, and only then", () => {
  const columns = ["net_sales", "plan_net_sales"].map((metric) => ({
    dataset: "shop",
    metric,
  }));
  const on = (
    today: string,
    through: string,
    period: string,
    shown = columns,
  ) =>
    tableWaits(
      "table",
      filtersOfBlock(
        "table",
        { columns: shown },
        pageFilters(
          SHELL,
          { period },
          { today, through, weekStarts: "monday" },
        ),
      ),
    );
  expect(on("2026-12-01", "2026-11-30", "today")).toBe(true);
  expect(on("2026-12-05", "2026-12-04", "today")).toBe(true);
  expect(on("2026-12-05", "2026-12-04", "month_to_date")).toBe(false);
  expect(on("2026-12-01", "2026-11-30", "month_to_date")).toBe(false);
  expect(on("2026-12-01", "2026-11-30", "today", columns.slice(0, 1))).toBe(
    false,
  );
});
