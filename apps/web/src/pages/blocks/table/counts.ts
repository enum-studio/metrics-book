import {
  countsThings,
  type TableColumn,
} from "@metrics-book/charts/page-queries";
import { isEmptyValue } from "../../print-mode";
import type { TableRow } from "./data";

/** The counts of a statement's table, by column name. */
export type CountColumns = {
  /** Every count: one with a value says its row was counted. */
  counted: readonly string[];
  /** Those whose missing value is then none. */
  filled: readonly string[];
};
export const NO_COUNTS: CountColumns = { counted: [], filled: [] };

/**
 * The columns that count things, by their tags. One that shows its change says
 * its row was counted, but keeps its own rule for a missing value
 * (`withTableChanges`).
 */
export function countColumns(
  columns: readonly TableColumn[],
  tags: Readonly<Record<string, readonly string[]>> | undefined,
  withheld: (column: TableColumn) => boolean,
): CountColumns {
  const counted = columns.flatMap((column) =>
    column.kind === "metric" &&
    countsThings(tags?.[column.name] ?? []) &&
    !withheld(column)
      ? [column.name]
      : [],
  );
  return {
    counted,
    filled: counted.filter(
      (name) => !columns.some(({ change }) => change?.of.name === name),
    ),
  };
}

/**
 * The row with 0 for each count it lacks, where it holds another count: the
 * row was counted, and there was none of that kind. A row with no count at all
 * keeps its gaps, and so does an amount, a rate or a balance, which may be
 * unknown.
 */
export function withZeroCounts<Row extends TableRow>(
  row: Row,
  { counted, filled }: CountColumns,
): Row {
  const missing = filled.filter((name) => isEmptyValue(row[name]));
  return missing.length === 0 ||
    counted.every((name) => isEmptyValue(row[name]))
    ? row
    : { ...row, ...Object.fromEntries(missing.map((name) => [name, 0])) };
}
