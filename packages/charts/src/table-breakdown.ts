import {
  checkTableJoinKeys,
  tableColumnsQuery,
  tableComparison,
  tableParts,
  unappliedTableSplit,
  TableJoinError,
} from "@metrics-book/charts/page-queries";
import type { Range } from "@metrics-book/charts/page-filters";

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
