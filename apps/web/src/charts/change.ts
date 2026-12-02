import {
  changeText,
  formatValue,
  relativeChange,
  type NumberBrand,
} from "@metrics-book/charts";

/** Which way a metric gets better: its `direction:` tag, which its catalog entry carries in its tags. */
export type Direction = "higher" | "lower" | null;

/** Better or worse by the metric's direction. No change is flat; a metric with no direction has no verdict. */
export function verdict(change: number, direction: Direction) {
  if (change === 0) return "flat";
  if (direction === null) return null;
  return change > 0 === (direction === "higher") ? "better" : "worse";
}

/**
 * The tooltip of one point: its date, the value, the comparison period's
 * value and the change, with better or worse by the metric's direction.
 * Plain lines for ECharts' richText tooltip, which the CSP allows.
 */
export function pointTooltip({
  date,
  name,
  value,
  previous,
  comparisonLabel,
  format,
  brand,
  direction,
}: {
  date: string;
  name: string;
  value: number | null;
  previous?: number | null;
  comparisonLabel: string;
  format: string | null;
  brand: NumberBrand;
  direction: Direction;
}) {
  const change =
    previous === undefined ? null : relativeChange(value, previous);
  const said = change === null ? null : verdict(change, direction);
  return [
    date,
    `${name}: ${formatValue(value, format, brand)}`,
    ...(previous === undefined
      ? []
      : [`${comparisonLabel}: ${formatValue(previous, format, brand)}`]),
    ...(change === null
      ? []
      : [
          `Change: ${changeText(change, brand)}${said === null || said === "flat" ? "" : `, ${said}`}`,
        ]),
  ].join("\n");
}
