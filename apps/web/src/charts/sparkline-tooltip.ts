import { formatValue, type NumberBrand } from "@metrics-book/charts";
import { calendarDate } from "../shell/dates";
import { withToDate, wordsAfter, type ToDate } from "./to-date";

type Grain = Parameters<typeof calendarDate>[1];

/** Space kept between the tooltip and the window's edge, in pixels. */
const MARGIN = 4;
/** Space between the hovered point and the tooltip. */
const GAP = 12;

/**
 * Where a sparkline's tooltip goes, as ECharts' `position` wants it: relative
 * to the chart's box. Centred over the point and above it; below it when
 * there is no room above, and clamped inside the window sideways, so a tile
 * at the edge of the screen never clips it.
 */
export function placeTooltip({
  point,
  box,
  size,
  viewport,
}: {
  /** The pointer's position inside the chart's box. */
  point: readonly [number, number];
  /** The chart's box in the window. */
  box: { left: number; top: number };
  size: { width: number; height: number };
  viewport: { width: number; height: number };
}): [number, number] {
  const clamp = (value: number, room: number) =>
    Math.max(MARGIN, Math.min(value, room - MARGIN));
  const left = clamp(
    box.left + point[0] - size.width / 2,
    viewport.width - size.width,
  );
  const above = box.top + point[1] - size.height - GAP;
  const top = clamp(
    above >= MARGIN ? above : box.top + point[1] + GAP,
    viewport.height - size.height,
  );
  return [left - box.left, top - box.top];
}

/** The index a key moves to, or null when the key does nothing. */
export function stepIndex(
  current: number | null,
  key: string,
  count: number,
): number | null {
  if (count === 0) return null;
  const last = count - 1;
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
      return current === null ? 0 : Math.min(last, current + 1);
    case "ArrowLeft":
    case "ArrowDown":
      return current === null ? last : Math.max(0, current - 1);
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return null;
  }
}

/** The tooltip as lines of plain text: the period, then the value. */
export function pointLines({
  category,
  name,
  value,
  dateGrain,
  format,
  brand,
  toDate,
}: {
  category: string;
  name: string;
  value: number | null;
  dateGrain?: Grain;
  format: string | null;
  brand: NumberBrand;
  toDate?: ToDate;
}): string[] {
  const date =
    dateGrain === undefined ? category : calendarDate(category, dateGrain);
  return [
    withToDate(date, category, toDate),
    `${name}: ${formatValue(value, format, brand)}`,
  ];
}

/**
 * The tooltip as DOM, not markup: the app's CSP allows no inline style
 * attribute, and ECharts would parse text as HTML. The colours, border and
 * font come from the chart theme's tooltip, the one the larger charts use.
 */
export function tooltipElement(lines: readonly string[]): HTMLElement {
  const root = document.createElement("div");
  root.dataset["sparklineTooltip"] = "";
  for (const [index, text] of lines.entries()) {
    const row = document.createElement("div");
    row.textContent = text;
    if (index === 0) row.style.opacity = "0.75";
    root.append(row);
  }
  return root;
}

/** What a screen reader gets for the graph: its range, ends and extremes. */
export function rangeSummary({
  label,
  categories,
  values,
  dateGrain,
  format,
  brand,
  toDate,
}: {
  label: string;
  categories: readonly string[];
  values: readonly (number | null)[];
  dateGrain?: Grain;
  format: string | null;
  brand: NumberBrand;
  toDate?: ToDate;
}): string {
  const shown = values.flatMap((value, index) =>
    value === null ? [] : [{ value, category: categories[index] ?? "" }],
  );
  const first = shown[0];
  const last = shown.at(-1);
  if (first === undefined || last === undefined) return label;
  const date = (category: string) =>
    dateGrain === undefined ? category : calendarDate(category, dateGrain);
  // The range is its steps' own dates; a step that holds only part of its
  // days says so beside its date, not glued on to it.
  const words = wordsAfter(date(last.category), last.category, toDate);
  const lastDate =
    words === undefined
      ? date(last.category)
      : `${date(last.category)} (${words})`;
  const money = (value: number) => formatValue(value, format, brand);
  const numbers = shown.map((point) => point.value);
  return `${label}: ${date(first.category)} to ${lastDate}, from ${money(first.value)} to ${money(last.value)}, low ${money(Math.min(...numbers))}, high ${money(Math.max(...numbers))}`;
}
