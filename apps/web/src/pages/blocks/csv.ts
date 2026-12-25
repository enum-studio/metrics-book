import { isDecimal } from "@metrics-book/charts";
import { tableText } from "@metrics-book/charts/page-queries";
import type { PageFilters, Range } from "@metrics-book/charts/page-filters";
import {
  statementValues,
  type StatementLine,
} from "@metrics-book/charts/profit-and-loss";

/** Text a spreadsheet would run as a formula is quoted off. */
function harmless(value: unknown) {
  const written = tableText(value);
  return typeof value === "string" &&
    !isDecimal(value) &&
    /^[=+\-@\t\r]/u.test(written)
    ? `'${written}`
    : written;
}

/** One cell as the server's CSV writes it. */
function cell(value: unknown) {
  const written = harmless(value);
  return /[",\r\n]/u.test(written)
    ? `"${written.replaceAll('"', '""')}"`
    : written;
}

/**
 * A written CSV with one empty column for each sentence, which heads it: how a
 * file says what it does not hold (D17), with every line as wide as its
 * headings and no line added for a reader to take as data.
 */
export function csvWithNotes(text: string, notes: readonly string[]) {
  if (notes.length === 0) return text;
  // A line break inside quotes is part of a cell, not the end of a line.
  let quoted = false;
  let headed = false;
  return (text.endsWith("\n") ? text : `${text}\r\n`).replace(
    /"|\r?\n/gu,
    (found) => {
      if (found === '"') quoted = !quoted;
      if (found === '"' || quoted) return found;
      const added = headed
        ? ",".repeat(notes.length)
        : notes.map((note) => `,${cell(note)}`).join("");
      headed = true;
      return added + found;
    },
  );
}

/** Lines of cells as a CSV file, the first of them its headings. */
export const csvText = (lines: readonly (readonly unknown[])[]) =>
  lines.map((line) => `${line.map(cell).join(",")}\r\n`).join("");

/**
 * One cell as a spreadsheet takes it from the clipboard. It trims a cell and reads
 * one that begins with a quote as a quoted one, so a formula is looked for as it
 * would then stand, and every cell that holds a quote is written as a quoted one.
 */
function pasted(value: unknown) {
  const line = tableText(value).replace(
    /[\t\n\v\f\r\u0085\u2028\u2029]+/gu,
    " ",
  );
  const written =
    typeof value === "string" &&
    !isDecimal(value) &&
    /^["\s]*[=+\-@]/u.test(line)
      ? `'${line}`
      : line;
  return written.includes('"') ? `"${written.replaceAll('"', '""')}"` : written;
}

/** The same lines as a spreadsheet takes them from the clipboard. */
export const tabbedText = (lines: readonly (readonly unknown[])[]) =>
  lines.map((line) => line.map(pasted).join("\t")).join("\n");

type Points = readonly { date: string; value: number | null }[];

/**
 * Trends by the day each step starts, with the compared days beside them where
 * the page compares. `completeTo` is the last complete day of a period still
 * running, where the comparison stops.
 */
export function trendCsv(
  trends: readonly { label: string; current: Points; previous: Points }[],
  completeTo?: string,
) {
  // `previous` holds one point for each of `current`, or none at all.
  const read = trends.map(({ current, previous }) => ({
    current: new Map(current.map((point) => [point.date, point.value])),
    previous: new Map(
      current.map((point, index) => [point.date, previous[index]]),
    ),
  }));
  const compared = trends.some((trend) => trend.previous.length > 0);
  const complete = compared && completeTo !== undefined;
  const dates = [
    ...new Set(
      trends.flatMap((trend) => trend.current.map((point) => point.date)),
    ),
  ].sort();
  const labels = trends.map((trend) => trend.label);
  return csvText([
    [
      "date",
      ...labels,
      ...(compared
        ? ["comparison_date", ...labels.map((label) => `${label} comparison`)]
        : []),
      ...(complete ? ["complete_to"] : []),
    ],
    ...dates.map((date) => [
      date,
      ...read.map((trend) => trend.current.get(date)),
      ...(compared
        ? [
            read.map((trend) => trend.previous.get(date)?.date).find(Boolean),
            ...read.map((trend) => trend.previous.get(date)?.value),
          ]
        : []),
      ...(complete ? [completeTo] : []),
    ]),
  ]);
}

/**
 * The columns a file has beside a number that holds today: its value over the
 * complete days, which the comparison is set against, and the last of them.
 * Every tile of a block has them where one can, so the lines keep one heading.
 */
export function completeColumns({
  whole,
  days,
}: Pick<PageFilters, "whole" | "days">) {
  const shown = whole !== undefined || days?.late !== undefined;
  return {
    headings: shown ? ["complete_days", "complete_to"] : [],
    cells: (value?: unknown, over?: Range) =>
      shown ? [value ?? null, over?.end ?? null] : [],
  };
}

/** A tile per line: its number, and the comparison where the page compares. */
export function tileCsv(
  tiles: readonly {
    label: string;
    value: number | null;
    comparison: number | null;
    whole?: number | null;
  }[],
  completeTo?: string,
) {
  const complete = tiles.some((tile) => tile.whole !== undefined);
  const dated = complete && completeTo !== undefined;
  return csvText([
    [
      "metric",
      "value",
      "comparison",
      ...(complete ? ["complete_days"] : []),
      ...(dated ? ["complete_to"] : []),
    ],
    ...tiles.map((tile) => [
      tile.label,
      tile.value,
      tile.comparison,
      ...(complete ? [tile.whole ?? null] : []),
      ...(dated ? [tile.whole === undefined ? null : completeTo] : []),
    ]),
  ]);
}

/** A waterfall's opening, movements and closing, as its table lists them. */
export function waterfallCsv(
  rows: readonly {
    kind: string;
    label: string;
    current: unknown;
    comparison: unknown;
    base?: unknown;
  }[],
  { openingDate, closingDate }: { openingDate: string; closingDate: string },
  { comparison, whole }: Pick<PageFilters, "comparison" | "whole">,
) {
  const compared = comparison !== null;
  const complete = completeColumns({ whole });
  const name = (row: (typeof rows)[number]) =>
    row.kind === "opening"
      ? `Opening ${openingDate}`
      : row.kind === "closing"
        ? `Closing ${closingDate}`
        : row.label;
  return csvText([
    [
      "movement",
      "value",
      ...(compared ? ["comparison"] : []),
      ...complete.headings,
    ],
    ...rows.map((row) => [
      name(row),
      row.current,
      ...(compared ? [row.comparison] : []),
      ...complete.cells(row.base, whole),
    ]),
  ]);
}

/** A statement's lines by step, signed and totalled as it draws them; folded lines too. */
export function statementCsv(
  data: {
    lines: readonly (StatementLine & { name: string })[];
    steps: readonly string[];
    current: readonly (number | null)[];
    comparison: readonly (number | null)[] | null;
    /** The totals over the period's complete days, where they are not all of it. */
    whole?: readonly (number | null)[] | null;
    cells: readonly (readonly (number | null)[])[];
    withheld: readonly number[];
  },
  completeTo?: string,
) {
  const lines = [...data.lines];
  const withheld = new Set(data.withheld);
  const values = (raw: (index: number) => number | null) =>
    statementValues(lines, raw, withheld);
  const current = values((index) => data.current[index] ?? null);
  const comparison =
    data.comparison && values((index) => data.comparison?.[index] ?? null);
  const whole = data.whole && values((index) => data.whole?.[index] ?? null);
  const steps = data.steps.map((_, column) =>
    values((index) => data.cells[index]?.[column] ?? null),
  );
  return csvText([
    [
      "line",
      ...data.steps,
      "total",
      ...(comparison ? ["comparison"] : []),
      ...(whole ? ["complete_days"] : []),
      ...(whole && completeTo !== undefined ? ["complete_to"] : []),
    ],
    ...lines.map((line) => [
      line.name,
      ...steps.map((column) => column[line.index]),
      current[line.index],
      ...(comparison ? [comparison[line.index]] : []),
      ...(whole ? [whole[line.index]] : []),
      ...(whole && completeTo !== undefined ? [completeTo] : []),
    ]),
  ]);
}
