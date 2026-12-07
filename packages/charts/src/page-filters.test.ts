import { describe, expect, it } from "vitest";
import {
  guideRanges,
  pageFilters,
  trendComparisonName,
  trendRanges,
  type FilterSearch,
  type ShellFilter,
} from "./page-filters.js";

it("reads a guide's last 90 days against the same days a year before", () => {
  expect(guideRanges("2026-11-30")).toEqual({
    range: { start: "2026-09-02", end: "2026-11-30" },
    comparison: { start: "2025-09-02", end: "2025-11-30" },
  });
});

it("steps a leap day back to the last day of February", () => {
  expect(guideRanges("2028-02-29")).toEqual({
    range: { start: "2027-12-02", end: "2028-02-29" },
    comparison: { start: "2026-12-02", end: "2027-02-28" },
  });
});

const SHELL: ShellFilter[] = [
  { name: "period", kind: "period" },
  { name: "compare", kind: "compare" },
];
/** The page's filters on Saturday 5 December 2026, as the filter bar reads them. */
const page = (search: FilterSearch = {}, weekStarts = "monday") =>
  pageFilters(SHELL, search, { today: "2026-12-05", weekStarts });

describe("a trend's ranges", () => {
  it("draws a month window that ends with the page's period and compares it a year earlier", () => {
    expect(trendRanges({ grain: "month", window: 13 }, page())).toEqual({
      grain: "month",
      range: { start: "2025-12-01", end: "2026-12-05" },
      comparison: { start: "2024-12-01", end: "2025-12-05" },
    });
    expect(
      trendRanges(
        { grain: "month", window: 13 },
        page({ compare: "prior_year" }),
      ).comparison,
    ).toEqual({ start: "2024-12-01", end: "2025-12-05" });
  });

  it("starts a week window on the brand's first weekday", () => {
    expect(trendRanges({ grain: "week", window: 8 }, page())).toEqual({
      grain: "week",
      range: { start: "2026-10-12", end: "2026-12-05" },
      comparison: { start: "2026-08-17", end: "2026-10-10" },
    });
    expect(
      trendRanges({ grain: "week", window: 8 }, page({}, "sunday")).range,
    ).toEqual({ start: "2026-10-11", end: "2026-12-05" });
  });

  it("compares a week window with the same weeks a year earlier, so each week still starts on the brand's weekday", () => {
    expect(
      trendRanges({ grain: "week", window: 8 }, page({ compare: "prior_year" }))
        .comparison,
    ).toEqual({ start: "2025-10-13", end: "2025-12-06" });
  });

  it("draws a day window as the days that end on the period's last day", () => {
    expect(trendRanges({ grain: "day", window: 30 }, page())).toEqual({
      grain: "day",
      range: { start: "2026-11-06", end: "2026-12-05" },
      comparison: { start: "2026-10-07", end: "2026-11-05" },
    });
    expect(
      trendRanges({ grain: "day", window: 30 }, page({ compare: "prior_year" }))
        .comparison,
    ).toEqual({ start: "2025-11-06", end: "2025-12-05" });
  });

  it("ends the window where a past period ends", () => {
    expect(
      trendRanges({ grain: "month", window: 3 }, page({ period: "last_month" }))
        .range,
    ).toEqual({ start: "2026-09-01", end: "2026-11-30" });
  });

  it("compares a month trend without a window a year earlier under the previous period", () => {
    expect(trendRanges({ grain: "month" }, page())).toEqual({
      grain: "month",
      range: { start: "2026-12-01", end: "2026-12-05" },
      comparison: { start: "2025-12-01", end: "2025-12-05" },
    });
  });

  it("compares a whole February with the whole February a year earlier", () => {
    const leap = pageFilters(
      SHELL,
      { period: "last_month" },
      { today: "2025-03-10", weekStarts: "monday" },
    );
    expect(trendRanges({ grain: "month" }, leap).comparison).toEqual({
      start: "2024-02-01",
      end: "2024-02-29",
    });
  });

  it("reads a day or week trend without a window over the page's own ranges", () => {
    const filters = page({ period: "last_30_days" });
    expect(trendRanges({}, filters)).toEqual({
      grain: "day",
      range: filters.range,
      comparison: filters.comparison,
    });
    expect(trendRanges({ grain: "week" }, filters)).toEqual({
      grain: "week",
      range: filters.range,
      comparison: filters.comparison,
    });
  });

  it("reads the page's period when a window comes without a grain, which mb check refuses", () => {
    const filters = page();
    expect(trendRanges({ window: 13 }, filters)).toEqual({
      grain: "day",
      range: filters.range,
      comparison: filters.comparison,
    });
  });

  it("compares nothing when the page compares nothing", () => {
    expect(
      trendRanges({ grain: "month", window: 13 }, page({ compare: "none" }))
        .comparison,
    ).toBeNull();
  });

  it("names the comparison for what it shows", () => {
    expect(trendComparisonName("month", "prior_period")).toBe("Last year");
    expect(trendComparisonName("day", "prior_year")).toBe("Last year");
    expect(trendComparisonName("week", "prior_period")).toBe("Previous period");
  });
});
