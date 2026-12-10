import {
  changeRoundsToZero,
  formatDifference,
  formatIsTextOnly,
  formatStatus,
  statusChangeText,
  type FormatStatus,
  type NumberBrand,
} from "@metrics-book/charts";
import type { Compare } from "@metrics-book/charts/page-filters";
import type { ReactNode } from "react";

/**
 * A formatted value as the kit's status chip (`mb-status`, packages/kit), in
 * its format section's status, or as it is when the section names none
 * (docs/specs/2026-12-09-conditional-formats.md).
 */
export function StatusChip({
  status,
  figure = false,
  children,
}: {
  status: FormatStatus | null;
  /** The section shows a figure, which keeps the value's size on a tile. */
  figure?: boolean;
  children: ReactNode;
}) {
  if (status === null) return children;
  return (
    <span
      data-status={status}
      data-figure={figure ? "" : undefined}
      className="mb-status"
    >
      {children}
    </span>
  );
}

/**
 * How a tile's or a metric sheet's value shows a status: "dot", a dot and
 * the word in the status colour one step below the value (the kit's own
 * look), or "chip", the chip at body size (pages/blocks/tiles.css). One
 * internal switch for a person to compare the two; it ships as "dot".
 */
export const HEADLINE_STATUS: "dot" | "chip" = "dot";

/** What a change is measured against, in the words a change line ends with. */
export const againstWords = (compare: Compare) =>
  compare === "prior_year" ? "last year" : "the prior period";

/**
 * The change line under a status, in two parts: how many levels the value's
 * status moved from the comparison's, in words, and, when the section shows
 * a figure, the change figure ahead of it, built here once as "↓ 5.1%". Null
 * when either value has no status, so a value with one shows no coloured line
 * beside it at all and the line disappears when there is nothing to compare.
 * A text-only section such as "At risk" shows the words alone.
 */
export const statusChange = (
  value: number | null,
  comparison: number | null,
  format: string | null,
  compare: Compare,
  brand: NumberBrand,
): { figure: string | null; words: string } | null => {
  if (value === null || comparison === null) return null;
  const words = statusChangeText(
    formatStatus(value, format),
    formatStatus(comparison, format),
    againstWords(compare),
  );
  if (words === null) return null;
  const delta = value - comparison;
  // As on a tile without a status: a change that rounds to 0.0% has no arrow.
  const flat = changeRoundsToZero(
    delta,
    comparison === 0 ? null : delta / Math.abs(comparison),
    format,
    brand,
  );
  const figure = formatIsTextOnly(value, format)
    ? null
    : `${flat ? "" : delta > 0 ? "\u2191 " : delta < 0 ? "\u2193 " : ""}${formatDifference(
        delta,
        format,
        { ...brand, signDisplay: "never" },
      )}`;
  return { figure, words };
};

/**
 * The parts of a status change line. The figure is kept whole (tiles.css);
 * the words wrap, so the line breaks between the two or inside the words and
 * never spills past a narrow tile.
 */
export function StatusChangeLine({
  change,
}: {
  change: { figure: string | null; words: string };
}) {
  return (
    <>
      {change.figure !== null && (
        <>
          <span data-status-figure>{change.figure}</span>
          {" \u00b7 "}
        </>
      )}
      <span>{change.words}</span>
    </>
  );
}

/** Whether a status's section shows a figure beside its word. */
export const showsFigure = (value: number | null, format: string | null) =>
  formatStatus(value, format) !== null && !formatIsTextOnly(value, format);
