import { rangeFilter, type Range } from "@metrics-book/charts/page-filters";
import {
  readsCompleteDays,
  scalarAql as blockScalarAql,
  type Grain,
  type TableLayout,
} from "@metrics-book/charts/page-queries";
import type { QueryTransforms } from "../semantic/query-input.js";
import { ServiceError } from "./service-error.js";

// A page's queries, planned on the server
// (docs/specs/2026-12-02-page-query-planner.md): scalars merge across blocks
// and periods into as few explores as anfra can answer exactly, a series'
// windows merge when no bucket can hold dates of two of them, every other
// ask runs as the query its block runs today, and queries run top of the
// page first.

/** Most queries one page read may run. */
export const MAX_PAGE_QUERIES = 40;
/**
 * Most once figures that cannot share a query are split (`options.apart`) and
 * a running period's complete days are read.
 */
export const MAX_SPLIT_QUERIES = 120;
/** The blocks of the first screen: their asks never merge with later ones. */
export const FIRST_SCREEN_BLOCKS = 4;

/** Where an ask's answer goes: a block, the part of it, and its page order. */
export type AskOrigin = {
  /** The block's id on the page. */
  block: string;
  /** The part of the block's data, such as `tile:0:current`. */
  part: string;
  /** The block's position on the page, 0 at the top. */
  priority: number;
};

/** One number: a metric over one period, under the page's filters. */
export type ScalarAsk = AskOrigin & {
  kind: "scalar";
  dataset: string;
  /** The metric's date field, as its definition names it. */
  date: string;
  /** The measure: the metric's name, with its filter when the page limits it (`figureAql`). */
  metric: string;
  range: Range;
  input: QueryTransforms | undefined;
};

/** A series a block reads: one metric bucketed by a date grain over one window. */
export type SeriesShape = {
  /** The measure, as a scalar's. */
  metric: string;
  /** The metric's date field, as its definition names it. */
  date: string;
  range: Range;
  grain: Grain;
};

/** A query a block runs as it is: a series, a table, a statement. */
export type OwnAsk = AskOrigin & {
  kind: "own";
  /** What the query reads when it is a series, so its windows can merge. */
  series?: SeriesShape;
  /** The prior weekly points of a built-in KPI, used on focus or hover. */
  onKpiInspection?: boolean;
  /** A drawing script receives the stored result's CSV URL in Anfra.block.data. */
  requiresStoredResult?: true;
  /** What the page says of its entity: an export has a grant for it (`entityReads`). */
  entityRead?: true;
  tableLayout?: TableLayout;
  dataset: string;
  aql: string;
  input: QueryTransforms | undefined;
  limit?: number;
  page_size?: number;
};

export type PageAsk = ScalarAsk | OwnAsk;

/** One part a planned query answers, and the column that holds it. */
export type PlannedPart = AskOrigin & {
  /** The column of a merged scalar; null when the answer is the part's own. */
  column: string | null;
  /**
   * The rows of a merged series that are this part's: those whose bucket
   * starts on or after `from` (the earliest start of a bucket holding the
   * window's first day) and on or before `through` (its last day).
   */
  rows?: { from: string; through: string };
  tableLayout?: TableLayout;
};

export type PlannedQuery = {
  /** The export scope grants this waterfall query its own period. */
  exportWaterfall?: string[];
  /** What the page says of its entity; an export's own grant sets its filters. */
  entityRead?: true;
  requiresStoredResult?: true;
  dataset: string;
  aql: string;
  input: QueryTransforms | undefined;
  limit?: number;
  page_size?: number;
  /** The best (lowest) priority of the parts it answers. */
  priority: number;
  parts: PlannedPart[];
};

/** Canonical query for one or more distinct measures on the same date and range. */
export function periodScalarAql(
  metrics: readonly string[],
  date: string,
  range: Range,
): string {
  const first = metrics[0];
  if (!first) throw new Error("Expected at least one measure");
  if (metrics.length === 1) return blockScalarAql(first, date, range);
  const measures = metrics
    .map((metric, i) => `m${String(i)}: ${metric}`)
    .join(", ");
  return `explore { measures { ${measures} } filters { ${rangeFilter(date, range)} } }`;
}

/** The exact query a lone scalar's block runs today. */
const scalarAql = (ask: ScalarAsk) =>
  blockScalarAql(ask.metric, ask.date, ask.range);

/**
 * Plans a page's asks: scalars on one dataset, date field and input merge
 * into one explore, each period a measure filtered to its own dates inside
 * the span of them all. On a row-ruled dataset the row-plan proof accepts
 * only a plain filtered select, so scalars merge there only within one
 * period. Two that count the same thing by different joins never merge
 * (`options.apart`). Asks of the first screen never merge with later ones. Every other
 * ask is its own query. Queries come out top of the page first.
 *
 * The bound holds the page read whole. A read that leaves the tiles'
 * comparison series until a reader inspects one plans without them, and is
 * refused only where the whole read is. An export can need more: a waterfall
 * over days its pinned periods do not cover reads each of its periods in a
 * query of its own (`options.waterfall`), and those count too.
 */
export function planPage(
  asks: readonly PageAsk[],
  options: PlanOptions & {
    maxQueries?: number;
    deferKpiComparisons?: boolean;
    /**
     * The page's asks as they are when every source is on time. A source that
     * is behind ends its metrics' days earlier, so fewer asks can merge, which
     * no author can change: the page's bound counts these. `asks` without it.
     */
    onTime?: readonly PageAsk[] | undefined;
  },
): PlannedQuery[] {
  // The bound is on what the page asks, which its author can change. Queries
  // that only split because anfra cannot share them, and those over the
  // complete days of the running period a reader picked, have a bound of
  // their own.
  const authored = (options.onTime ?? asks).filter(
    ({ part }) => !readsCompleteDays(part),
  );
  const counted = mergedQueries(authored, { ...options, apart: undefined });
  const max = options.maxQueries ?? MAX_PAGE_QUERIES;
  if (counted.length > max) throw tooManyQueries(counted, max);
  const read =
    options.deferKpiComparisons === true
      ? asks.filter((ask) => ask.kind !== "own" || !ask.onKpiInspection)
      : asks;
  const planned = mergedQueries(read, options);
  const most = Math.max(max, MAX_SPLIT_QUERIES);
  if (planned.length > most) throw tooManyQueries(planned, most);
  return planned;
}

type PlanOptions = {
  ruled: (dataset: string) => boolean;
  firstScreen?: number;
  /** A waterfall sharing a dataset can need a different date pin from other blocks. */
  waterfall?: (ask: ScalarAsk) => boolean;
  /**
   * The asks of one merge in groups that anfra answers right together
   * (shared-lists.ts), each group a query of its own. Without it all merge.
   */
  apart?: ((asks: readonly ScalarAsk[]) => ScalarAsk[][]) | undefined;
};

/** The queries that answer every ask, merged where one answers several exactly. */
function mergedQueries(
  asks: readonly PageAsk[],
  options: PlanOptions,
): PlannedQuery[] {
  const firstScreen = options.firstScreen ?? FIRST_SCREEN_BLOCKS;
  const groups = new Map<string, ScalarAsk[]>();
  const planned: PlannedQuery[] = [];
  const seriesGroups = new Map<string, SeriesAsk[]>();
  for (const ask of asks) {
    if (ask.kind === "own") {
      if (
        ask.series !== undefined &&
        !ask.requiresStoredResult &&
        ask.tableLayout === undefined &&
        !options.ruled(ask.dataset)
      ) {
        const key = JSON.stringify([
          ask.block,
          ask.dataset,
          ask.series.metric,
          ask.series.date,
          ask.series.grain,
          ask.input ?? null,
          ask.limit ?? null,
          ask.page_size ?? null,
        ]);
        const group = seriesGroups.get(key) ?? [];
        group.push({ ...ask, series: ask.series });
        seriesGroups.set(key, group);
        continue;
      }
      planned.push({
        dataset: ask.dataset,
        aql: ask.aql,
        input: ask.input,
        ...(ask.limit !== undefined && { limit: ask.limit }),
        ...(ask.page_size !== undefined && { page_size: ask.page_size }),
        ...(ask.requiresStoredResult && { requiresStoredResult: true }),
        ...(ask.entityRead && { entityRead: true }),
        priority: ask.priority,
        parts: [
          {
            ...origin(ask),
            column: null,
            ...(ask.tableLayout && { tableLayout: ask.tableLayout }),
          },
        ],
      });
      continue;
    }
    const key = JSON.stringify([
      ask.dataset,
      ask.date,
      ask.input ?? null,
      ask.priority < firstScreen,
      options.ruled(ask.dataset) ? [ask.range.start, ask.range.end] : null,
      options.waterfall?.(ask)
        ? [ask.block, ask.range.start, ask.range.end]
        : null,
    ]);
    const group = groups.get(key) ?? [];
    group.push(ask);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const first = group[0];
    const split = options.apart?.(group) ?? [group];
    if (!first || !options.waterfall?.(first)) {
      for (const together of split)
        planned.push(scalarQuery(together, options.ruled));
      continue;
    }
    // One query for the visible measures sharing a block, field, range and
    // filters. The export reader rebuilds its AQL from the grant before use.
    for (const together of split)
      planned.push({
        ...scalarQuery(together, () => true),
        exportWaterfall: [...new Set(together.map((ask) => ask.metric))],
      });
  }
  for (const group of seriesGroups.values())
    planned.push(...seriesQueries(group));
  return planned.sort((a, b) => a.priority - b.priority);
}

function origin({ block, part, priority }: AskOrigin): AskOrigin {
  return { block, part, priority };
}

function scalarQuery(
  group: readonly ScalarAsk[],
  ruled: (dataset: string) => boolean,
): PlannedQuery {
  const [first] = group;
  if (first === undefined) throw new Error("A scalar group holds no ask");
  const priority = Math.min(...group.map((ask) => ask.priority));
  const base = { dataset: first.dataset, input: first.input, priority };
  // Each distinct metric and period once, however many blocks ask for it.
  const measures = new Map<string, { name: string; ask: ScalarAsk }>();
  const measureOf = (ask: ScalarAsk) =>
    JSON.stringify([ask.metric, ask.range.start, ask.range.end]);
  for (const ask of group)
    if (!measures.has(measureOf(ask)))
      measures.set(measureOf(ask), {
        name: `m${String(measures.size)}`,
        ask,
      });
  if (measures.size === 1)
    return {
      ...base,
      aql: scalarAql(first),
      parts: group.map((ask) => ({ ...origin(ask), column: "value" })),
    };
  const parts = group.map((ask) => ({
    ...origin(ask),
    column: measures.get(measureOf(ask))?.name ?? null,
  }));
  const named = [...measures.values()];
  if (ruled(first.dataset))
    return {
      ...base,
      aql: periodScalarAql(
        named.map(({ ask }) => ask.metric),
        first.date,
        first.range,
      ),
      parts,
    };
  const span = {
    start: named.map(({ ask }) => ask.range.start).sort()[0] ?? "",
    end:
      named
        .map(({ ask }) => ask.range.end)
        .sort()
        .at(-1) ?? "",
  };
  return {
    ...base,
    aql: `explore { measures { ${named
      .map(
        ({ name, ask }) =>
          `${name}: ${ask.metric} | where(${rangeFilter(ask.date, ask.range)})`,
      )
      .join(", ")} } filters { ${rangeFilter(first.date, span)} } }`,
    parts,
  };
}

type SeriesAsk = OwnAsk & { series: SeriesShape };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const dayText = (day: number) =>
  new Date(day * DAY_MS).toISOString().slice(0, 10);

/**
 * The earliest day a bucket holding `day` can start on: the day itself, the
 * first day of its month, quarter or year, or six days before it for a week, whatever day weeks
 * start on.
 */
function earliestBucketStart(day: string, grain: Grain): string {
  if (grain === "month") return `${day.slice(0, 7)}-01`;
  if (grain === "quarter") {
    const month = Number(day.slice(5, 7));
    const first = month - ((month - 1) % 3);
    return `${day.slice(0, 4)}-${String(first).padStart(2, "0")}-01`;
  }
  if (grain === "year") return `${day.slice(0, 4)}-01-01`;
  if (grain === "week") return dayText(dayNumber(day) - 6);
  return day;
}

/** True when `day` is the last day of its bucket: a day, or the last day of a month, quarter or year. */
function bucketEnd(day: string, grain: Grain): boolean {
  if (grain === "day") return true;
  if (grain === "week") return false;
  const next = dayText(dayNumber(day) + 1);
  return earliestBucketStart(next, grain) === next;
}

/**
 * Whether two windows of a series merge exactly, `earlier` starting first:
 * no bucket holds dates of both, or every bucket that does lies wholly
 * inside both. Then each bucket groups the same rows as in its window's own
 * query, and a window's buckets are those from the bucket of its first day
 * to its last day. A week's start is not known here, so weeks merge only
 * apart.
 */
function windowsMerge(earlier: Range, later: Range, grain: Grain): boolean {
  if (earliestBucketStart(later.start, grain) > earlier.end) return true;
  if (grain === "week") return false;
  const shared = earlier.end < later.end ? earlier.end : later.end;
  return (
    earliestBucketStart(later.start, grain) === later.start &&
    bucketEnd(shared, grain)
  );
}

const BUCKET_MONTHS = { month: 1, quarter: 3, year: 12 } as const;

/** The most buckets a window can touch at its grain. */
function bucketsAtMost(range: Range, grain: Grain): number {
  const days = dayNumber(range.end) - dayNumber(range.start) + 1;
  if (grain === "day") return days;
  if (grain === "week") return Math.floor(days / 7) + 2;
  const months = (day: string) => {
    const first = earliestBucketStart(day, grain);
    return Number(first.slice(0, 4)) * 12 + Number(first.slice(5, 7));
  };
  return (months(range.end) - months(range.start)) / BUCKET_MONTHS[grain] + 1;
}

/**
 * A block's asks of one series shape: each window once, and windows that
 * merge exactly (`windowsMerge`) merged into one query, each a measure
 * filtered to its window under a filter that is exactly their union. So
 * every bucket groups the same rows its windows' own queries group, and the
 * part takes the rows of its own window's buckets with its own measure.
 * Other windows, or more rows than the query's page holds, stay apart.
 */
function seriesQueries(group: readonly SeriesAsk[]): PlannedQuery[] {
  const [first] = group;
  if (first === undefined) throw new Error("A series group holds no ask");
  const { metric, date, grain } = first.series;
  const windows = new Map<string, { range: Range; asks: SeriesAsk[] }>();
  for (const ask of group) {
    const key = `${ask.series.range.start}/${ask.series.range.end}`;
    const window = windows.get(key) ?? { range: ask.series.range, asks: [] };
    window.asks.push(ask);
    windows.set(key, window);
  }
  const sorted = [...windows.values()].sort(
    (a, b) =>
      a.range.start.localeCompare(b.range.start) ||
      a.range.end.localeCompare(b.range.end),
  );
  const cap = Math.min(first.limit ?? 0, first.page_size ?? 0);
  const valid = (range: Range) =>
    ISO_DAY.test(range.start) &&
    ISO_DAY.test(range.end) &&
    range.start <= range.end;
  const runs: { range: Range; asks: SeriesAsk[] }[][] = [];
  for (const window of sorted) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (
      run !== undefined &&
      last !== undefined &&
      valid(last.range) &&
      valid(window.range) &&
      run.every((each) => windowsMerge(each.range, window.range, grain)) &&
      [...run, window].reduce(
        (rows, each) => rows + bucketsAtMost(each.range, grain),
        0,
      ) <= cap
    )
      run.push(window);
    else runs.push([window]);
  }
  // Apart, each query keeps its place among the block's asks.
  const placeOf = (run: (typeof runs)[number]) =>
    Math.min(
      ...run.flatMap((window) => window.asks.map((ask) => group.indexOf(ask))),
    );
  runs.sort((a, b) => placeOf(a) - placeOf(b));
  return runs.map((run) => {
    const asksOf = run.flatMap((window) => window.asks);
    const priority = Math.min(...asksOf.map((ask) => ask.priority));
    const base = {
      dataset: first.dataset,
      input: first.input,
      ...(first.limit !== undefined && { limit: first.limit }),
      ...(first.page_size !== undefined && { page_size: first.page_size }),
      priority,
    };
    const [only] = run;
    if (run.length === 1 && only !== undefined)
      return {
        ...base,
        aql: only.asks[0]?.aql ?? first.aql,
        parts: only.asks.map((ask) => ({ ...origin(ask), column: null })),
      };
    return {
      ...base,
      aql: `explore { dimensions { bucket: ${date} | ${grain}() } measures { ${run
        .map(
          ({ range }, index) =>
            `m${String(index)}: ${metric} | where(${rangeFilter(date, range)})`,
        )
        .join(", ")} } filters { ${run
        .map(
          ({ range }) =>
            `(${date} >= @${range.start} and ${date} <= @${range.end})`,
        )
        .join(" or ")} } sorts { bucket asc } }`,
      parts: run.flatMap(({ range, asks: windowAsks }, index) =>
        windowAsks.map((ask) => ({
          ...origin(ask),
          column: `m${String(index)}`,
          rows: {
            from: earliestBucketStart(range.start, grain),
            through: range.end,
          },
        })),
      ),
    };
  });
}

function tooManyQueries(planned: readonly PlannedQuery[], max: number) {
  // The top's picture is read last and stands on every tab: it cannot move.
  const movable = planned.filter(
    ({ priority, parts }) =>
      priority === 0 || parts.some(({ block }) => block !== "header"),
  );
  const blocks = [
    ...new Set(
      movable
        .slice(max - (planned.length - movable.length))
        .flatMap((query) => query.parts.map((part) => part.block)),
    ),
  ];
  return new ServiceError(
    400,
    "page.too_many_queries",
    "This page needs more queries than one page read may run.",
    undefined,
    {
      field: "blocks",
      value: planned.length,
      rule: `A page read runs at most ${String(max)} queries.`,
      suggestion: `Move these blocks to a sub page: ${blocks.join(", ")}.`,
    },
  );
}

/** The answer shape a part reads: its fields, rows and column metadata. */
export type PartAnswer = {
  result: { fields: string[]; records: unknown[][] };
  columns: { name: string }[];
  /** The masked columns of the answer, by field. */
  masked_fields?: { field: string }[];
  total_rows?: number;
  next_cursor?: string | null;
};

/**
 * One part's answer from its planned query's answer, in the shape its block's
 * own query answers today: a merged scalar becomes one `value` column.
 */
export function partAnswer<T extends PartAnswer>(
  answer: T,
  part: PlannedPart,
): T {
  if (part.rows !== undefined)
    return seriesPart(answer, part.column, part.rows);
  if (part.column === null || part.column === "value") return answer;
  const index = answer.result.fields.indexOf(part.column);
  const column = answer.columns.find((each) => each.name === part.column);
  if (index < 0 || column === undefined)
    throw new Error(`A planned query lacks its column ${part.column}`);
  // The part keeps its own column's masking, renamed with it, and no other.
  const masked = answer.masked_fields
    ?.filter((each) => each.field === part.column)
    .map((each) => ({ ...each, field: "value" }));
  return {
    ...answer,
    result: {
      fields: ["value"],
      records: answer.result.records.map((row) => [row[index] ?? null]),
    },
    columns: [{ ...column, name: "value" }],
    ...(answer.masked_fields !== undefined && {
      masked_fields: masked?.length ? masked : undefined,
    }),
  };
}

/**
 * A merged series' answer the planner cannot split: the parts it answers are
 * refused, and the page's other blocks still read.
 */
const unsplit = (rule: string) =>
  new ServiceError(
    502,
    "engine_query_failed",
    "The data source answered a merged series the page read cannot split into its windows.",
    undefined,
    { rule, suggestion: "Read the page again; report it if this repeats." },
  );

/**
 * One window's series from its merged query's answer, in the shape its
 * block's own query answers: the window's buckets, in order, with the
 * bucket and its measure as `value`.
 */
function seriesPart<T extends PartAnswer>(
  answer: T,
  column: string | null,
  rows: NonNullable<PlannedPart["rows"]>,
): T {
  const { fields, records } = answer.result;
  const at = fields.indexOf("bucket");
  const index = column === null ? -1 : fields.indexOf(column);
  const bucket = answer.columns.find((each) => each.name === "bucket");
  const value = answer.columns.find((each) => each.name === column);
  if (at < 0 || index < 0 || bucket === undefined || value === undefined)
    throw unsplit(
      "A merged series answers a bucket and each window's measure.",
    );
  // The plan keeps a merged series within one page of rows: all are here.
  if (
    (answer.next_cursor ?? null) !== null ||
    (answer.total_rows !== undefined && answer.total_rows !== records.length)
  )
    throw unsplit("A merged series answers all its rows in one page.");
  const own = records.filter((row) => {
    const day = typeof row[at] === "string" ? row[at].slice(0, 10) : "";
    if (!ISO_DAY.test(day))
      throw unsplit("A merged series answers each bucket as a date.");
    return day >= rows.from && day <= rows.through;
  });
  const masked = answer.masked_fields?.flatMap((each) =>
    each.field === "bucket"
      ? [each]
      : each.field === column
        ? [{ ...each, field: "value" }]
        : [],
  );
  return {
    ...answer,
    result: {
      fields: ["bucket", "value"],
      records: own.map((row) => [row[at] ?? null, row[index] ?? null]),
    },
    columns: [bucket, { ...value, name: "value" }],
    ...(answer.total_rows !== undefined && { total_rows: own.length }),
    ...(answer.masked_fields !== undefined && {
      masked_fields: masked?.length ? masked : undefined,
    }),
  };
}
