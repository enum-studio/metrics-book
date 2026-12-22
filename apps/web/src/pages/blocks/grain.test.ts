import { expect, it } from "vitest";
import { trendGrain } from "./trend";

const page = (start: string, end: string) => ({
  period: "last_30_days" as const,
  range: { start, end },
  comparison: null,
  compare: "none" as const,
  weekStarts: "monday",
});

it.each([
  ["2026-01-01", "2026-03-31", "day"],
  ["2026-01-01", "2026-04-01", "week"],
  ["2026-01-01", "2026-11-24", "week"],
  ["2024-01-01", "2026-11-24", "month"],
])("draws %s through %s at %s grain by default", (start, end, grain) => {
  expect(trendGrain({}, page(start, end))).toBe(grain);
});

it.each(["day", "week", "month"])("keeps an explicit %s grain", (grain) => {
  expect(trendGrain({ grain }, page("2024-01-01", "2026-11-24"))).toBe(grain);
});
