import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  hoveredIndex,
  publishHover,
  useHoveredPoint,
  type SeriesScope,
} from "./hover-sync";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const WEEKS: SeriesScope = {
  grain: "week",
  range: { start: "2026-11-01", end: "2026-11-30" },
};
const DATES = ["2026-11-02", "2026-11-09", "2026-11-16"];

afterEach(() => {
  publishHover(null);
});

it("finds the hovered point in a series of the same grain and range", () => {
  expect(hoveredIndex({ ...WEEKS, date: "2026-11-09" }, WEEKS, DATES)).toBe(1);
});

it("skips a series of another grain or range, or without the date", () => {
  expect(hoveredIndex(null, WEEKS, DATES)).toBeNull();
  expect(
    hoveredIndex({ ...WEEKS, grain: "day", date: "2026-11-09" }, WEEKS, DATES),
  ).toBeNull();
  expect(
    hoveredIndex(
      {
        grain: "week",
        range: { start: "2026-10-01", end: "2026-11-30" },
        date: "2026-11-09",
      },
      WEEKS,
      DATES,
    ),
  ).toBeNull();
  expect(
    hoveredIndex({ ...WEEKS, date: "2026-11-10" }, WEEKS, DATES),
  ).toBeNull();
});

it("tells its readers only when the hovered point changes", () => {
  const seen = vi.fn<(date: string | null) => void>();
  function Reader() {
    seen(useHoveredPoint()?.date ?? null);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(<Reader />);
  });
  act(() => {
    publishHover({ ...WEEKS, date: "2026-11-09" });
  });
  act(() => {
    publishHover({ ...WEEKS, date: "2026-11-09" });
  });
  act(() => {
    publishHover(null);
  });
  expect(seen.mock.calls.map(([date]) => date)).toEqual([
    null,
    "2026-11-09",
    null,
  ]);
  act(() => {
    root.unmount();
  });
});
