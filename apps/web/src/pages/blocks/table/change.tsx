import {
  changeRoundsToZero,
  formatDifference,
  formatValue,
  percentFormat,
  pointsRoundToZero,
  pointsText,
  type NumberBrand,
} from "@metrics-book/charts";
import { changeArrow, verdict, type Direction } from "../../../charts/change";
import { gridValue } from "../../../charts/compact-value";
import type { PageFilters } from "../../filters";
import { Figure } from "../figure";

/** What a change is measured against, as a tile says it. */
export const against = (compare: PageFilters["compare"]) =>
  compare === "prior_year" ? "vs last year" : "vs prior period";

/**
 * A metric column's change on the comparison period: an arrow and the figure,
 * coloured by the metric's direction. A rate changes in points, however the
 * column says its change. No change to show, as for a group too small for a
 * percent, is a quiet dash.
 */
export function Change({
  change,
  as,
  format,
  direction,
  brand,
  short = false,
}: {
  change: number | null;
  as: "percent" | "number";
  format: string | null;
  direction: Direction;
  brand: NumberBrand;
  /** Whether the column's numbers stand short. */
  short?: boolean;
}) {
  if (change === null)
    return (
      <span className="inline-block text-ink-muted" aria-label="No change">
        <span aria-hidden="true">-</span>
      </span>
    );
  const points = percentFormat(format);
  const relative = !points && as === "percent" ? change : null;
  const result = verdict(
    change,
    direction,
    relative,
    points
      ? pointsRoundToZero(change, format)
      : changeRoundsToZero(change, relative, format, brand),
  );
  const unsigned = { ...brand, signDisplay: "never" } as const;
  return (
    <span
      data-table-change
      data-outcome={
        result === "better" || result === "worse" ? result : undefined
      }
      className="mb-change inline-block whitespace-nowrap tabular-nums"
    >
      <span aria-hidden="true">{changeArrow(change, result)}</span>
      {points ? (
        pointsText(change, format, unsigned)
      ) : relative !== null ? (
        formatValue(Math.abs(relative), "0.0%", brand)
      ) : (
        <Figure
          full={formatDifference(change, format, unsigned)}
          short={
            short ? gridValue(change, format, unsigned, formatDifference) : null
          }
        />
      )}
      <span className="sr-only">
        {result === "flat"
          ? ", unchanged"
          : `${change > 0 ? " up" : " down"}${result === null ? "" : `, ${result}`}`}
      </span>
    </span>
  );
}
