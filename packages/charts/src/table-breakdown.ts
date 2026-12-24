import { sameNumber } from "@metrics-book/charts";
import {
  checkTableJoinKeys,
  columnsOf,
  tableColumnsQuery,
  tableComparison,
  tableParts,
  tableText,
  tableTotal,
  unappliedTableSplit,
  withTableChanges,
  TableJoinError,
  type ChangeFacts,
  type TableColumn,
} from "@metrics-book/charts/page-queries";
import type { FilterSearch, Range } from "@metrics-book/charts/page-filters";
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

/** The most parts an open row shows. Their sum is checked over all of them. */
const SHOWN_PARTS = 50;
/** The parts an open row shows, and how many more there are. */
export const firstParts = <T>(parts: readonly T[]) => ({
  shown: parts.slice(0, SHOWN_PARTS),
  more: Math.max(0, parts.length - SHOWN_PARTS),
});

/**
 * The rows of one table that stand open: those `named`, or with `all` every
 * row but those. They stand in a page's address, and in the filters of an
 * export, under the table's own place on the page: `table.0.1.open` once for
 * each open row, or `table.0.1.openall` set to 1 with `table.0.1.closed`.
 */
export type OpenRows = { all: boolean; named: readonly string[] };
const OPEN_ROWS_KEY = /^table\.(\d+\.\d+)\.(?:open|openall|closed)$/u;
/** The place of the table whose rows a key opens, such as "0.1"; undefined for any other key. */
export const openRowsPlace = (key: string): string | undefined =>
  OPEN_ROWS_KEY.exec(key)?.[1];
/** What a table's open rows are kept under, by its place on the page. */
export const openRowsPrefix = (place: string) => `table.${place}.`;

export function openRowsOf(prefix: string, search: Inputs): OpenRows {
  const given = (name: string) => [search[`${prefix}${name}`] ?? []].flat();
  const all = given("openall").some((value) => String(value) === "1");
  return {
    all,
    named: given(all ? "closed" : "open").flatMap((value) =>
      typeof value === "string" && value !== "" ? [value] : [],
    ),
  };
}

/** Whether the row with this key stands open. One without a key is in no address. */
export const rowIsOpen = ({ all, named }: OpenRows, key: string): boolean =>
  named.includes(key) !== all;

/** The most values one filter of an export holds. */
const FILTER_VALUES = 100;

/**
 * The filters that open the same rows in an export: only of a table, at the
 * split it shows, whose rows fold out. Over the values a filter holds, the rows
 * opened last stay, and the file says how many are closed. Rows closed one by one
 * are all sent: the export refuses too many rather than open some of them again.
 */
export const offeredOpenRows = (
  sections: readonly { blocks: readonly Inputs[] }[],
  search: Inputs,
): FilterSearch =>
  Object.fromEntries(
    [...new Set(Object.keys(search).map(openRowsPlace))].flatMap((place) => {
      if (place === undefined) return [];
      const [section = -1, block = -1] = place.split(".").map(Number);
      const table = sections[section]?.blocks[block]?.table as
        Inputs | undefined;
      if (tableBreakdown(table ?? {}) === undefined) return [];
      const prefix = openRowsPrefix(place);
      const { all, named } = openRowsOf(prefix, search);
      const keys = all ? [...named] : named.slice(-FILTER_VALUES);
      return [
        ...(all ? [[`${prefix}openall`, ["1"]] as const] : []),
        ...(keys.length > 0
          ? [[`${prefix}${all ? "closed" : "open"}`, keys] as const]
          : []),
      ];
    }),
  );

/** The names a table's part reads go by in `mb pages plan`. */
export const BREAKDOWN_PARTS = {
  current: "table_breakdown",
  comparison: "table_breakdown_comparison",
  whole: "table_breakdown_whole",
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
  options: {
    anonymous: boolean;
    range: Range;
    comparison: Range | null;
    whole?: Range | undefined;
  },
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
      : [
          query("comparison", compared.metrics, comparison),
          ...(options.whole === undefined
            ? []
            : [query("whole", compared.metrics, options.whole)]),
        ]),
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

/** A row's key as its parts are kept by. */
export const partsKey = (row: Inputs, key: string) =>
  JSON.stringify(row[key] ?? null);

/** Parts are found by their row's key, so a key on two rows has none to show. */
export function checkTableRowKeys(rows: readonly Inputs[], key: string) {
  if (new Set(rows.map((row) => partsKey(row, key))).size < rows.length)
    throw new TableJoinError(
      "Several rows have the same key, so their parts cannot be told apart. Use a label with one value per row, or remove it.",
    );
}

/** The field that names one part among every row's. No field of a dataset has a name like it. */
const PART = "part of a row";

/**
 * Each row's parts, and what they do not make up of it, by `partsKey`. `reads`
 * are the rows of the part queries, the current period's and, for a table that
 * shows a change, the comparison's. A part with nothing this period keeps its
 * row there, as a group does.
 */
export function tableRowParts(
  inputs: Inputs,
  breakdown: TableBreakdown,
  table: { dataset: string; key: string; rows: readonly Inputs[] },
  [now, before, whole]: readonly {
    metrics: readonly string[];
    rows: readonly Inputs[];
  }[],
  options: {
    /** The columns that show a change; none on a page that compares with nothing. */
    changes: readonly TableColumn[];
    factsOf: (column: TableColumn) => ChangeFacts;
  },
): {
  parts: ReadonlyMap<string, readonly Inputs[]>;
  gaps: ReadonlyMap<string, readonly PartsGap[]>;
} {
  const { by } = breakdown;
  const { dataset, key } = table;
  const named = (rows: readonly Inputs[] = []): Inputs[] =>
    rows.map((row) => ({
      ...row,
      [PART]: JSON.stringify([row[key] ?? null, row[by] ?? null]),
    }));
  const current = named(now?.rows);
  const known = new Set(current.map((row) => row[PART]));
  const compared =
    before === undefined
      ? []
      : [
          {
            dataset,
            metrics: before.metrics,
            rows: named(before.rows),
            cut: false,
            whole: whole && { rows: named(whole.rows), cut: false },
          },
        ];
  const lost = compared.flatMap(({ rows }) =>
    rows
      .filter((row) => !known.has(row[PART]))
      .map((row): Inputs => ({
        [PART]: row[PART],
        [key]: row[key],
        [by]: row[by],
      })),
  );
  const parts = new Map<string, Inputs[]>();
  for (const row of withTableChanges(
    options.changes,
    PART,
    dataset,
    [...current, ...lost],
    compared,
    options.factsOf,
  )) {
    const under = partsKey(row, key);
    const own = parts.get(under);
    if (own === undefined) parts.set(under, [row]);
    else own.push(row);
  }
  const tags = new Map(
    columnsOf(inputs).map((column) => [
      column.name,
      options.factsOf(column).tags,
    ]),
  );
  const gaps = new Map(
    table.rows.flatMap((row) => {
      const under = partsKey(row, key);
      const found = tablePartsGaps(
        inputs,
        breakdown,
        row,
        parts.get(under) ?? [],
        (name) => tags.get(name) ?? [],
      );
      return found.length === 0 ? [] : [[under, found] as const];
    }),
  );
  return { parts, gaps };
}

/**
 * Whether the rows read again still hold the numbers the parts were compared
 * with. An answer does not say which publish it read, so no difference is said
 * before this has been asked.
 */
export function tableRowsStand(
  { key, rows }: { key: string; rows: readonly Inputs[] },
  gaps: ReadonlyMap<string, readonly PartsGap[]>,
  again: readonly Inputs[],
): boolean {
  const read = new Map(again.map((row) => [partsKey(row, key), row]));
  return rows.every((row) => {
    const under = partsKey(row, key);
    return (gaps.get(under) ?? []).every(({ column }) =>
      sameNumber(tableText(read.get(under)?.[column]), tableText(row[column])),
    );
  });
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

/**
 * What a table says of its parts, the same on the screen, in an export and to
 * an agent. `by` is the finer dimension and `row` the opened one, each as the
 * reader sees it named.
 */
export const partsText = {
  /** `undated` where the page's period leaves the table's rows alone. */
  none: (by: string, undated: boolean) =>
    `No parts by ${by} ${undated ? "across all dates" : "in this period"}.`,
  cut: (by: string, undated: boolean) =>
    `There are too many parts by ${by} to read at once. Narrow ${undated ? "a filter" : "the period or a filter"}.`,
  /** Where the reader is not told why, as anyone on a public demo. */
  refused: (by: string) => `Parts by ${by} cannot be shown.`,
  /** Said where a page cannot read itself again, as the screen does. */
  moved: () =>
    "The data was published again while these parts were read. Read them once more.",
  more: (count: number) => `and ${count.toLocaleString("en-US")} more`,
  note: (kind: PartsNote["kind"], by: string, row: string, columns?: string) =>
    kind === "unchecked"
      ? `Not checked: whether the parts of ${columns ?? ""} add up.`
      : `Parts by ${by} overlap${columns === undefined ? "" : ` in ${columns}`}: they can add up to more than ${row}.`,
  gap: (made: string, column: string, whole: string) =>
    `Does not add up: the parts make ${made} in ${column}, not ${whole}.`,
  /**
   * What an export leaves out, since nobody can open a row in a file: the rows
   * that stand closed among those it shows, and the open ones it does not
   * show. Undefined where it leaves out nothing.
   */
  left: (
    by: string,
    {
      closed,
      shown,
      missing,
    }: { closed: number; shown: number; missing: number },
  ): string | undefined => {
    const said = [
      ...(closed === 0
        ? []
        : [
            closed === shown
              ? `Parts by ${by} are not shown.`
              : `Parts by ${by} are not shown for ${String(closed)} of ${String(shown)} rows.`,
          ]),
      ...(missing === 0
        ? []
        : [
            missing === 1
              ? "1 open row is not among the rows shown."
              : `${String(missing)} open rows are not among the rows shown.`,
          ]),
    ];
    return said.length === 0 ? undefined : said.join(" ");
  },
};
