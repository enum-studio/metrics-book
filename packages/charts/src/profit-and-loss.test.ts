import { describe, expect, it } from "vitest";
import {
  bottomLine,
  ratioChange,
  statementChange,
  statementColumnsAql,
  statementGroups,
  statementLines,
  statementShare,
  statementSteps,
  statementValues,
  stepToDate,
} from "./profit-and-loss.js";

const ref = (metric: string, dataset = "shop") => ({ metric, dataset });
/** Net sales, less costs, a group of two costs taken off, and the profit. */
const inputs = {
  lines: [
    { metric: ref("net_sales"), base: true },
    { metric: ref("cost_of_goods"), sign: -1 },
    { metric: ref("gross_profit"), total: true },
    {
      label: "Fulfilment",
      sign: -1,
      lines: [
        { metric: ref("order_costs") },
        { metric: ref("refunds"), sign: -1 },
      ],
    },
    { metric: ref("marketing", "ads"), sign: -1 },
    { metric: ref("profit"), total: true },
  ],
};

describe("a statement's lines", () => {
  it("flattens nested lines in reading order with each line's sign toward the bottom line", () => {
    const lines = statementLines(inputs);
    expect(
      lines.map((line) => [
        line.index,
        line.ref?.metric ?? line.label,
        line.depth,
        line.parent,
        line.effective,
      ]),
    ).toEqual([
      [0, "net_sales", 0, null, 1],
      [1, "cost_of_goods", 0, null, -1],
      [2, "gross_profit", 0, null, 1],
      [3, "Fulfilment", 0, null, -1],
      [4, "order_costs", 1, 3, -1],
      // A line taken off a group that is itself taken off adds back.
      [5, "refunds", 1, 3, 1],
      [6, "marketing", 0, null, -1],
      [7, "profit", 0, null, 1],
    ]);
    expect(lines[3]?.children).toEqual([4, 5]);
    expect(bottomLine(lines)).toBe(7);
  });

  it("reads nothing when a line is unresolved, a group has no lines or nesting runs too deep", () => {
    expect(statementLines({ lines: [{ metric: "net_sales" }] })).toEqual([]);
    expect(statementLines({ lines: [{ label: "Costs" }] })).toEqual([]);
    expect(statementLines({ lines: [] })).toEqual([]);
    const deep = {
      lines: [
        {
          label: "a",
          lines: [
            {
              label: "b",
              lines: [{ label: "c", lines: [{ metric: ref("x") }] }],
            },
          ],
        },
      ],
    };
    expect(statementLines(deep)).toEqual([]);
  });

  it("groups one query per dataset and date field, in the order the first line reads", () => {
    const lines = statementLines(inputs);
    const groups = statementGroups(lines, (index) =>
      lines[index]?.ref?.dataset === "ads" ? "spend_date" : "order_date",
    );
    expect(groups).toEqual([
      {
        index: 0,
        dataset: "shop",
        date: "order_date",
        lines: [0, 1, 2, 4, 5, 7],
      },
      { index: 1, dataset: "ads", date: "spend_date", lines: [6] },
    ]);
    expect(
      statementColumnsAql(
        ["net_sales", "profit"],
        "order_date",
        { start: "2026-01-01", end: "2026-03-31" },
        "month",
      ),
    ).toMatch(
      /^explore \{ dimensions \{ bucket: order_date \| month\(\) \} measures \{ value_0: net_sales, value_1: profit \} filters \{ .+ \} sorts \{ bucket asc \} \}$/,
    );
  });
});

describe("a statement's values", () => {
  const lines = statementLines(inputs);
  const raw: Record<number, number> = {
    0: 1000,
    1: 600,
    2: 400,
    4: 50,
    5: 10,
    6: 100,
    7: 260,
  };
  const shown = statementValues(lines, (index) => raw[index] ?? null);

  it("shows a line taken off as negative so every column adds down to the bottom line", () => {
    // The group is order costs less refunds, taken off: -(50 - 10).
    expect(shown).toEqual([1000, -600, 400, -40, -50, 10, -100, 260]);
    expect((shown[2] ?? 0) + (shown[3] ?? 0) + (shown[6] ?? 0)).toBe(shown[7]);
  });

  it("gives each line's share of the base and leaves no share without one", () => {
    expect(statementShare(shown[1] ?? null, shown[0] ?? null)).toBe(-0.6);
    expect(statementShare(5, 0)).toBeNull();
    expect(statementShare(null, 1000)).toBeNull();
  });

  it("says a change on the line's own amount and judges it by the bottom line", () => {
    // Costs up from 500 to 600: a 20% rise, and worse.
    expect(statementChange(-600, -500, -1)).toEqual({
      change: 0.2,
      better: false,
    });
    // Sales up from 800 to 1000: a 25% rise, and better.
    expect(statementChange(1000, 800, 1)).toEqual({
      change: 0.25,
      better: true,
    });
    expect(statementChange(0, 0, 1)).toEqual({ change: null, better: null });
    expect(statementChange(10, null, 1)).toEqual({
      change: null,
      better: null,
    });
  });
});

describe("a statement's columns", () => {
  it("names each month a period touches and marks the month still under way", () => {
    const range = { start: "2026-10-15", end: "2026-12-10" };
    const steps = statementSteps(range, "month");
    expect(steps).toEqual(["2026-10-01", "2026-11-01", "2026-12-01"]);
    expect(steps.map((step) => stepToDate(step, range, "month"))).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("starts weeks on Monday", () => {
    const range = { start: "2026-12-02", end: "2026-12-13" };
    expect(statementSteps(range, "week")).toEqual(["2026-11-30", "2026-12-07"]);
    expect(stepToDate("2026-12-07", range, "week")).toBe(false);
  });
});

describe("rates and section bands", () => {
  const lines = statementLines({
    lines: [
      { section: "Sales" },
      { metric: ref("net_sales"), base: true },
      { metric: ref("profit"), total: true },
      { metric: ref("margin"), ratio: true },
      { section: "" },
    ],
  });

  it("reads a band as a section with no metric and a rate as a line that adds to nothing", () => {
    expect(
      lines.map((line) => [line.kind, line.label, line.effective]),
    ).toEqual([
      ["section", "Sales", 1],
      ["line", null, 1],
      ["line", null, 1],
      ["ratio", null, 1],
      ["section", "", 1],
    ]);
    // The rate and the band after the total leave it the bottom line.
    expect(bottomLine(lines)).toBe(2);
  });

  it("reads nothing when a rate or a band is nested or a rate has no metric", () => {
    const nested = (line: Record<string, unknown>) =>
      statementLines({ lines: [{ label: "Costs", lines: [line] }] });
    expect(nested({ metric: ref("margin"), ratio: true })).toEqual([]);
    expect(nested({ section: "Inner" })).toEqual([]);
    expect(
      statementLines({ lines: [{ label: "x", ratio: true, lines: [] }] }),
    ).toEqual([]);
  });

  it("gives a rate's change in points, judged by its direction", () => {
    expect(ratioChange(0.32, 0.3, false).better).toBe(true);
    expect(ratioChange(0.32, 0.3, false).change).toBeCloseTo(0.02);
    expect(ratioChange(0.32, 0.3, true).better).toBe(false);
    expect(ratioChange(0.3, 0.3, false)).toEqual({ change: 0, better: null });
    expect(ratioChange(null, 0.3, false)).toEqual({
      change: null,
      better: null,
    });
  });
});
