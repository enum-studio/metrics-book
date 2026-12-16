import type { TrendGrain } from "@metrics-book/charts/page-filters";
import { useSyncExternalStore } from "react";

/** The grain and calendar range a series is drawn over. */
export type SeriesScope = {
  grain: TrendGrain;
  range: { start: string; end: string };
};

/** The point a person hovers on a chart: its series' scope and the point's date. */
export type HoverPoint = SeriesScope & { date: string };

let hovered: HoverPoint | null = null;
const listeners = new Set<() => void>();

/**
 * Publish the hovered point of a chart, or null when the pointer leaves it.
 * Like a hover itself, it is never kept: not in the URL, not across pages.
 */
export function publishHover(point: HoverPoint | null) {
  if (
    point === hovered ||
    (point !== null &&
      hovered !== null &&
      point.date === hovered.date &&
      sameScope(point, hovered))
  )
    return;
  hovered = point;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The point hovered on any chart now, or null. */
export function useHoveredPoint(): HoverPoint | null {
  return useSyncExternalStore(
    subscribe,
    () => hovered,
    () => null,
  );
}

const sameScope = (a: SeriesScope, b: SeriesScope) =>
  a.grain === b.grain &&
  a.range.start === b.range.start &&
  a.range.end === b.range.end;

/**
 * Where a hovered point falls in another series: the index of the point with
 * the same date, or null when the series has another grain or range, or no
 * point on that date. A series that does not match is left as it is.
 */
export function hoveredIndex(
  hover: HoverPoint | null,
  scope: SeriesScope,
  dates: readonly string[],
): number | null {
  if (hover === null || !sameScope(hover, scope)) return null;
  const index = dates.indexOf(hover.date);
  return index < 0 ? null : index;
}
