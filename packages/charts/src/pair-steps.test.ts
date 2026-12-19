import { describe, expect, it } from "vitest";
import { pairSteps, type TrendRanges } from "./page-filters.js";

const points = (...rows: [string, number][]) =>
  rows.map(([date, value]) => ({ date, value }));
const month = (year: number, month: number) =>
  `${String(year)}-${String(month).padStart(2, "0")}-01`;
/** One point a month from `year`-`from`, its value the month's number. */
const months = (year: number, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => ({
    date: month(year, from + index),
    value: from + index,
  }));

const pair = (
  ranges: TrendRanges,
  current: ReturnType<typeof points>,
  previous: ReturnType<typeof points>,
) => {
  const paired = pairSteps(current, previous, ranges, "monday");
  return paired.current.map(({ date, value }, index) => [
    date,
    value,
    paired.previous[index]?.value,
  ]);
};

describe("pairSteps", () => {
  const year: TrendRanges = {
    grain: "month",
    range: { start: "2026-01-01", end: "2026-06-30" },
    comparison: { start: "2025-01-01", end: "2025-06-30" },
  };

  it("leaves the months before a later history without a value", () => {
    expect(pair(year, months(2026, 1, 4), months(2025, 3, 4))).toEqual([
      ["2026-01-01", 1, null],
      ["2026-02-01", 2, null],
      ["2026-03-01", 3, 3],
      ["2026-04-01", 4, 4],
    ]);
  });

  it("shows a month without rows as a gap and moves nothing after it", () => {
    const current = months(2026, 1, 4).filter((_, index) => index !== 1);
    expect(pair(year, current, months(2025, 1, 4))).toEqual([
      ["2026-01-01", 1, 1],
      ["2026-02-01", null, 2],
      ["2026-03-01", 3, 3],
      ["2026-04-01", 4, 4],
    ]);
  });

  it("reads a month the comparison lacks as no value, never a neighbour's", () => {
    const previous = months(2025, 1, 4).filter((_, index) => index !== 1);
    expect(pair(year, months(2026, 1, 4), previous)).toEqual([
      ["2026-01-01", 1, 1],
      ["2026-02-01", 2, null],
      ["2026-03-01", 3, 3],
      ["2026-04-01", 4, 4],
    ]);
  });

  it("pairs a week with the one 52 weeks earlier, through a 53rd week", () => {
    const ranges: TrendRanges = {
      grain: "week",
      range: { start: "2026-12-21", end: "2027-01-10" },
      comparison: { start: "2025-12-22", end: "2026-01-11" },
    };
    expect(
      pair(
        ranges,
        points(["2026-12-21", 1], ["2026-12-28", 2], ["2027-01-04", 3]),
        // The week of 29 December 2025 has no rows.
        points(["2025-12-22", 10], ["2026-01-05", 30]),
      ),
    ).toEqual([
      ["2026-12-21", 1, 10],
      ["2026-12-28", 2, null],
      ["2027-01-04", 3, 30],
    ]);
  });

  it("goes by the week where the calendar range a year earlier starts a day before it", () => {
    const ranges: TrendRanges = {
      grain: "week",
      range: { start: "2026-10-26", end: "2026-11-08" },
      comparison: { start: "2025-10-26", end: "2025-11-08" },
    };
    expect(
      pair(
        ranges,
        points(["2026-10-26", 1], ["2026-11-02", 2]),
        // The first holds the one day of its week the range reaches.
        points(["2025-10-20", 5], ["2025-10-27", 10], ["2025-11-03", 20]),
      ),
    ).toEqual([
      ["2026-10-26", 1, 10],
      ["2026-11-02", 2, 20],
    ]);
  });

  it("gives 29 February no day a year earlier, and keeps the days after it in place", () => {
    const ranges: TrendRanges = {
      grain: "day",
      range: { start: "2028-02-28", end: "2028-03-01" },
      comparison: { start: "2027-02-28", end: "2027-03-01" },
    };
    expect(
      pair(
        ranges,
        points(["2028-02-28", 1], ["2028-02-29", 2], ["2028-03-01", 3]),
        points(["2027-02-28", 10], ["2027-03-01", 30]),
      ),
    ).toEqual([
      ["2028-02-28", 1, 10],
      ["2028-02-29", 2, null],
      ["2028-03-01", 3, 30],
    ]);
  });

  it("stops where the period before is shorter than this one", () => {
    const ranges: TrendRanges = {
      grain: "day",
      range: { start: "2027-03-01", end: "2027-03-31" },
      comparison: { start: "2027-02-01", end: "2027-02-28" },
    };
    expect(
      pair(
        ranges,
        points(["2027-03-01", 1], ["2027-03-28", 2], ["2027-03-29", 3]),
        points(["2027-02-01", 10], ["2027-02-28", 20]),
      ).filter(([date]) =>
        ["2027-03-01", "2027-03-28", "2027-03-29"].includes(String(date)),
      ),
    ).toEqual([
      ["2027-03-01", 1, 10],
      ["2027-03-28", 2, 20],
      ["2027-03-29", 3, null],
    ]);
  });

  it("keeps a comparison without rows, or none at all, empty", () => {
    expect(pairSteps(months(2026, 1, 2), [], year, "monday").previous).toEqual(
      [],
    );
    expect(
      pairSteps(
        months(2026, 1, 2),
        months(2025, 1, 2),
        { ...year, comparison: null },
        "monday",
      ).previous,
    ).toEqual([]);
  });
});
