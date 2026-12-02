import { expect, it } from "vitest";
import { guideRanges } from "./page-filters.js";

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
