import { sameNumber } from "@metrics-book/charts";
import {
  checkTableJoinKeys,
  columnsOf,
  tableColumnsQuery,
  tableComparison,
  tableParts,
  tableTotal,
  unappliedTableSplit,
  TableJoinError,
} from "@metrics-book/charts/page-queries";
import type { Range } from "@metrics-book/charts/page-filters";
import { decimalSum } from "@metrics-book/charts/waterfall";

type Inputs = Readonly<Record<string, unknown>>;

/**
 * The finer dimension a table's rows fold out into, as `mb build` wrote it.
 * `one`: each row has one value of it, so the parts of a sum make up the row.
 * `several`: a row can have many, so the parts overlap and are never added up.
 */
export type TableBreakdown = { by: string; kind: "one" | "several" };
export function tableBreakdown(inputs: Inputs): TableBreakdown | undefined {
  const { by, kind } = (inputs.breakdown ?? {}) as Partial<TableBreakdown>;
  return typeof by === "string" && (kind === "one" || kind === "several")
    ? { by, kind }
    : undefined;
}

/** The names a table's part reads go by in `mb pages plan`. */
export const BREAKDOWN_PARTS = {
  current: "table_breakdown",
  comparison: "table_breakdown_comparison",
} as const;

/**
 * The queries of a table's parts: every metric column by the row key and the
 * finer dimension, and the changing ones over the comparison period. They read
 * the parts of every row, so no row's value is sent to the server and opening
 * the next row asks nothing. `date` is the table's own date field. They ask for
 * no order: a sort by a masked field is refused, and a cut answer shows no
 * parts, so which of them it holds does not matter. No query is left where the
 * reader may see no metric column.
 */
export function tableBreakdownQueries(
  inputs: Inputs,
  { by }: TableBreakdown,
  table: { dataset: string; key: string; date: string | null },
  options: { anonymous: boolean; range: Range; comparison: Range | null },
) {
  const { dataset, key, date } = table;
  const query = (
    read: keyof typeof BREAKDOWN_PARTS,
    metrics: readonly string[],
    range: Range,
  ) => ({
    part: BREAKDOWN_PARTS[read],
    dataset,
    metrics,
    ...tableColumnsQuery(key, metrics, {
      anonymous: options.anonymous,
      date,
      range,
      beside: [by],
      sorted: false,
    }),
  });
  const [{ metrics }] = tableParts(inputs, dataset);
  if (metrics.length === 0) return [];
  const { comparison } = options;
  const [compared] =
    comparison === null
      ? []
      : tableComparison(inputs, dataset, key, () => date !== null);
  return [
    query("current", metrics, options.range),
    ...(comparison === null || compared === undefined
      ? []
      : [query("comparison", compared.metrics, comparison)]),
  ];
}

/**
 * Whether the answers of a table's part reads can be shown. False when one was
 * cut at its limit, or when `rows` is not every page of it: which rows it holds
 * whole cannot be told, so none is shown.
 * Throws where the parts would land under a wrong row: a key masked to a value
 * that several rows share, or a grouping that was not applied.
 */
export function tablePartsWhole(
  inputs: Inputs,
  { by }: TableBreakdown,
  key: string,
  reads: readonly {
    limit: number;
    rows: readonly unknown[];
    fields: readonly { name: string; alias: string }[];
    answer: {
      /** The rows of the whole answer, over all its pages. */
      total_rows: number;
      masked_fields?: readonly { field: string; mask: unknown }[];
      warnings?: readonly { code: string; metric?: string; field?: string }[];
    };
  }[],
): boolean {
  if (
    reads.some(
      ({ limit, rows, answer }) =>
        rows.length >= limit || rows.length < answer.total_rows,
    )
  )
    return false;
  for (const { answer } of reads) {
    const problem = unappliedTableSplit(inputs, answer.warnings);
    if (problem !== undefined) throw new TableJoinError(problem);
  }
  // The parts are matched to the table's own rows, one answer or two.
  checkTableJoinKeys(key, [...reads, ...reads]);
  checkTableJoinKeys(by, reads);
  return true;
}

/** A column whose parts do not make up the row's own number, and what they make. */
export type PartsGap = { column: string; sum: number | string };

/** The numbers a row's parts are read for, withheld columns left out by the caller. */
const metricColumns = (inputs: Inputs) =>
  columnsOf(inputs).flatMap(({ kind, name }) =>
    kind === "metric" ? [name] : [],
  );

/** A column's governed tags, by its name in the table. */
type TagsOf = (column: string) => readonly string[];

/**
 * The columns whose parts do not make up the row's own number, where each row
 * has one value of the finer dimension. A sum (`rollup:sum`) is checked over
 * every part, to what adding floating points loses. Where a row has a number
 * and no part at all, a distinct count is missing them too. A part without a
 * number adds nothing, and a row without one has nothing to compare with.
 */
export function tablePartsGaps(
  inputs: Inputs,
  { kind }: TableBreakdown,
  row: Inputs,
  parts: readonly Inputs[],
  tagsOf: TagsOf,
): PartsGap[] {
  if (kind === "several") return [];
  return metricColumns(inputs).flatMap((column) => {
    const tags = tagsOf(column);
    const adds =
      tags.includes("rollup:sum") ||
      (parts.length === 0 && tags.includes("rollup:distinct"));
    const whole = tableTotal(row[column]);
    if (!adds || whole === null) return [];
    const numbers = parts.flatMap((part) => tableTotal(part[column]) ?? []);
    const sum = decimalSum(numbers);
    const size = numbers.reduce<number>(
      (added, value) => added + Math.abs(Number(value)),
      0,
    );
    return sameNumber(String(sum), String(whole), size)
      ? []
      : [{ column, sum: plain(sum) }];
  });
}

/** A sum as its digits, never as `855801e-2`: a reader sees it. */
function plain(sum: number | string): number | string {
  if (typeof sum === "number") return sum;
  const [units = "", power = "0"] = sum.split("e");
  const places = -Number(power);
  if (places === 0) return units;
  const digits = units.replace("-", "").padStart(places + 1, "0");
  return `${units.startsWith("-") ? "-" : ""}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** What a table says of one row's parts besides a gap. */
export type PartsNote = {
  kind: "overlap" | "unchecked";
  /** The columns it is about; null is every one. */
  columns: readonly string[] | null;
};

/**
 * What to say of one row's parts. Where a row can have several values, that
 * every column's parts overlap. Where it has one, which columns count the same
 * thing in several parts (`rollup:distinct`), and which have no `rollup:` tag
 * to say whether they add. A rate, an average or a balance gets no word, since
 * nobody expects one to add.
 */
export function tablePartsNotes(
  inputs: Inputs,
  { kind }: TableBreakdown,
  row: Inputs,
  parts: readonly Inputs[],
  tagsOf: TagsOf,
): PartsNote[] {
  if (kind === "several")
    return parts.length > 1 ? [{ kind: "overlap", columns: null }] : [];
  const columns = metricColumns(inputs);
  const notes: PartsNote[] = [
    {
      kind: "overlap",
      columns:
        parts.length > 1
          ? columns.filter((name) => tagsOf(name).includes("rollup:distinct"))
          : [],
    },
    {
      kind: "unchecked",
      columns:
        parts.length > 0
          ? columns.filter(
              (name) =>
                tableTotal(row[name]) !== null &&
                !tagsOf(name).some((tag) => tag.startsWith("rollup:")),
            )
          : [],
    },
  ];
  return notes.filter(({ columns }) => columns?.length !== 0);
}
