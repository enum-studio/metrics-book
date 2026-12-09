import {
  formatStatus,
  statusChangeText,
  type FormatStatus,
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
  children,
}: {
  status: FormatStatus | null;
  children: ReactNode;
}) {
  if (status === null) return children;
  return (
    <span data-status={status} className="mb-status">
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
 * The change line under a status, in words: how many levels the value's
 * status moved from the comparison's. Null when either value has no status:
 * a value without one keeps its coloured change line, and a value with one
 * shows no coloured line beside its status at all.
 */
export const statusChange = (
  value: number | null,
  comparison: number | null,
  format: string | null,
  compare: Compare,
) =>
  value === null || comparison === null
    ? null
    : statusChangeText(
        formatStatus(value, format),
        formatStatus(comparison, format),
        againstWords(compare),
      );
