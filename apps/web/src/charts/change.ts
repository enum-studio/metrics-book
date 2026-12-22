import {
  changeRoundsToZero,
  changeText,
  formatValue,
  pointsRoundToZero,
  relativeChange,
  roundsToZero,
  type NumberBrand,
} from "@metrics-book/charts";

/** Which way a metric gets better: its `direction:` tag, which its catalog entry carries in its tags. */
export type Direction = "higher" | "lower" | null;

/**
 * Better or worse by the metric's direction. No change is flat, and so is one
 * that shows as zero at the shown precision: its relative change (`relative`,
 * when there is one) rounds to 0.0%, or `flat` says its amount rounds to zero
 * (`changeRoundsToZero`, for a change with no relative one). A metric with no
 * direction has no verdict.
 */
export function verdict(
  change: number,
  direction: Direction,
  relative: number | null = null,
  flat = false,
) {
  if (change === 0 || flat || (relative !== null && roundsToZero(relative)))
    return "flat";
  if (direction === null) return null;
  return change > 0 === (direction === "higher") ? "better" : "worse";
}

/**
 * The one judgement of a change a table, a tile and a drawing share: better,
 * worse or flat by the metric's direction. A rate (`points`) moves in points
 * and is flat when they round to zero; any other change is flat when its
 * share (`relative`, when there is one) or its amount rounds to zero at the
 * shown precision.
 */
export function judgeChange({
  change,
  relative,
  points,
  format,
  direction,
  brand,
}: {
  change: number;
  relative: number | null;
  points: boolean;
  format: string | null;
  direction: Direction;
  brand: NumberBrand;
}) {
  return points
    ? verdict(change, direction, null, pointsRoundToZero(change, format))
    : verdict(
        change,
        direction,
        relative,
        changeRoundsToZero(change, relative, format, brand),
      );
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
  const said = change === null ? null : verdict(change, direction, change);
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

/** The arrow before a change: none when it is flat, else up or down by its sign. */
export const changeArrow = (
  change: number,
  result: ReturnType<typeof verdict>,
) => (result === "flat" ? "" : change > 0 ? "↑ " : change < 0 ? "↓ " : "");
