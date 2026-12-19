import { isDecimal } from "@metrics-book/charts";

/**
 * The rows a list leaves out, as they add nothing to its number: those whose
 * value is `empty`, or `zero`, which is empty or 0.
 */
export type LeaveOut = "empty" | "zero";
/** How many rows were left out, and how many keys none of the others has. */
export type LeftOut = { rows: number; keys: number };

type Cell = string | boolean | null;

/** Read from its digits: Number() makes 0 of a value too small for it. */
const isZero = (cell: Cell) =>
  typeof cell === "string" &&
  isDecimal(cell) &&
  !/[1-9]/u.test(cell.replace(/e.*$/iu, ""));

/**
 * Leaves the rows that add nothing to a number out of its list, as they arrive
 * and before they are stored, so the pages, the CSV and what the rows come to
 * hold the others alone. It reads the reader's own rows, after the row rules
 * and masks, so what it counts is theirs to see. Each row is judged by itself:
 * two that cancel out both stay.
 */
export function rowSieve(
  { value, key, leaveOut }: { value: string; key: string; leaveOut: LeaveOut },
  fields: readonly string[],
) {
  const at = fields.indexOf(value);
  const keyAt = fields.indexOf(key);
  if (at < 0 || keyAt < 0)
    throw new Error("A list of rows has a key and a value");
  const kept = new Set<Cell>();
  const left = new Set<Cell>();
  let rows = 0;
  return {
    keep<Row extends readonly Cell[]>(batch: readonly Row[]): Row[] {
      return batch.filter((row) => {
        const cell = row[at] ?? null;
        const keeps = cell !== null && !(leaveOut === "zero" && isZero(cell));
        if (!keeps) rows += 1;
        (keeps ? kept : left).add(row[keyAt] ?? null);
        return keeps;
      });
    },
    left: (): LeftOut => ({
      rows,
      keys: [...left].filter((key) => !kept.has(key)).length,
    }),
  };
}
