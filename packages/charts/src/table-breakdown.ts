import {
  columnsOf,
  tableComparison,
  tableColumnsQuery,
  tableParts,
  tableTotal,
} from "@metrics-book/charts/page-queries";
import type { Range } from "@metrics-book/charts/page-filters";
import {
  decimalSum,
  waterfallDifference,
} from "@metrics-book/charts/waterfall";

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

/**
 * The queries of a table's parts: every metric column by the row key and the
 * finer dimension, and the changing ones over the comparison period. They read
 * the parts of every row, so no row's value is sent to the server and opening
 * the next row asks nothing. `date` is the table's own date field.
 */
export function tableBreakdownQueries(
  inputs: Inputs,
  { by }: TableBreakdown,
  table: { dataset: string; key: string; date: string | null },
  options: { anonymous: boolean; range: Range; comparison: Range | null },
) {
  const { dataset, key, date } = table;
  const query = (metrics: readonly string[], range: Range) => ({
    dataset,
    metrics,
    ...tableColumnsQuery(key, metrics, {
      anonymous: options.anonymous,
      date,
      range,
      beside: [by],
    }),
  });
  const { comparison } = options;
  const [main] = tableParts(inputs, dataset);
  const [compared] =
    comparison === null
      ? []
      : tableComparison(inputs, dataset, key, () => date !== null);
  return {
    current: query(main.metrics, options.range),
    comparison:
      comparison === null || compared === undefined
        ? null
        : query(compared.metrics, comparison),
  };
}

/**
 * What a row's parts add up to where that is not the row's own number, or null
 * when they make it up. Whole numbers and decimal text are added exactly; a
 * floating-point number may be off by its own rounding. A part without a
 * number adds nothing, and a row without one has nothing to compare with.
 */
export function tablePartsGap(
  parts: readonly unknown[],
  row: unknown,
): number | string | null {
  const whole = tableTotal(row);
  if (whole === null) return null;
  const numbers = parts.flatMap((part) => tableTotal(part) ?? []);
  const sum = decimalSum(numbers);
  const gap = Math.abs(Number(waterfallDifference(sum, whole)));
  const values = [whole, ...numbers];
  const rounded = values.some(
    (value) => typeof value === "number" && !Number.isInteger(value),
  );
  const largest = Math.max(...values.map((value) => Math.abs(Number(value))));
  return gap <= (rounded ? largest * 1e-9 : 0) ? null : plain(sum);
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

/** What a table says under one row's parts. */
export type PartsNote =
  | { kind: "overlap"; columns: readonly string[] | null }
  | { kind: "gap"; column: string; sum: number | string };

/**
 * What to say of one row's parts. Where a row can have several values, that
 * every column's parts overlap (`columns` is null). Where it has one, which
 * columns count the same thing in several parts (`rollup:distinct`), and each
 * sum (`rollup:sum`) the parts do not make up. A rate, an average or a balance
 * gets no word, since nobody expects one to add.
 */
export function tablePartsNotes(
  inputs: Inputs,
  { kind }: TableBreakdown,
  row: Inputs,
  parts: readonly Inputs[],
  tagsOf: (metric: string) => readonly string[],
): PartsNote[] {
  if (kind === "several")
    return parts.length > 1 ? [{ kind: "overlap", columns: null }] : [];
  const metrics = columnsOf(inputs).flatMap(({ kind, name }) =>
    kind === "metric" ? [name] : [],
  );
  const shared = metrics.filter((name) =>
    tagsOf(name).includes("rollup:distinct"),
  );
  return [
    ...(shared.length > 0 && parts.length > 1
      ? [{ kind: "overlap" as const, columns: shared }]
      : []),
    ...metrics.flatMap((name) => {
      if (!tagsOf(name).includes("rollup:sum")) return [];
      const sum = tablePartsGap(
        parts.map((part) => part[name]),
        row[name],
      );
      return sum === null ? [] : [{ kind: "gap" as const, column: name, sum }];
    }),
  ];
}
