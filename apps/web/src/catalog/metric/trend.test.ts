import { expect, it, vi } from "vitest";
import { bandOf } from "./trend";

// The band is worked out here; ECharts draws it and has its own tests.
vi.mock("../../charts/line", () => ({ LineView: () => null }));

it("starts the band at the step that holds the first day that can change", () => {
  const weeks = ["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21"];
  expect(bandOf(weeks, "2026-12-13")).toEqual({ from: "2026-12-07" });
  expect(bandOf(weeks, "2026-12-14")).toEqual({ from: "2026-12-14" });
});

it("gives a band in the last step the width of the line that leads to it", () => {
  const months = ["2026-10-01", "2026-11-01", "2026-12-01"];
  expect(bandOf(months, "2026-12-13")).toEqual({ from: "2026-11-01" });
});

it("covers the whole chart where every day can still change", () => {
  const days = ["2026-12-20", "2026-12-21", "2026-12-22"];
  expect(bandOf(days, "2026-12-13")).toEqual({ from: "2026-12-20" });
  expect(bandOf([], "2026-12-13")).toBeUndefined();
});
