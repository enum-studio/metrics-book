import {
  countsThings,
  type TableColumn,
} from "@metrics-book/charts/page-queries";
import { isEmptyValue } from "../../print-mode";
import type { TableRow } from "./data";

/**
 * The columns of a statement's table whose missing value is none: counts, by
 * their tags. A column beside its change keeps its own rule (`withTableChanges`).
 */
export const countColumns = (
  columns: readonly TableColumn[],
  tags: Readonly<Record<string, readonly string[]>> | undefined,
  withheld: (column: TableColumn) => boolean,
): string[] =>
  columns.flatMap((column) =>
    column.kind === "metric" &&
    countsThings(tags?.[column.name] ?? []) &&
    !withheld(column) &&
    !columns.some(({ change }) => change?.of.name === column.name)
      ? [column.name]
      : [],
  );

/**
 * The row with 0 for each count it lacks, where it holds another count: the
 * row was counted, and there was none of that kind. A row with no count at all
 * keeps its gaps, and so does an amount, a rate or a balance, which may be
 * unknown.
 */
export function withZeroCounts<Row extends TableRow>(
  row: Row,
  counts: readonly string[],
): Row {
  const missing = counts.filter((name) => isEmptyValue(row[name]));
  return missing.length === 0 || missing.length === counts.length
    ? row
    : { ...row, ...Object.fromEntries(missing.map((name) => [name, 0])) };
}
