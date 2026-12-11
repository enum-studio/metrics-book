import { rangeFilter, type Range } from "@metrics-book/charts/page-filters";
import {
  scalarAql as blockScalarAql,
  type TableLayout,
} from "@metrics-book/charts/page-queries";
import type { QueryTransforms } from "../semantic/query-input.js";
import { ServiceError } from "./service-error.js";

// A page's queries, planned on the server
// (docs/specs/2026-12-02-page-query-planner.md): scalars merge across blocks
// and periods into as few explores as anfra can answer exactly, every other
// ask runs as the query its block runs today, and queries run top of the
// page first.

/** Most queries one page read may run. */
export const MAX_PAGE_QUERIES = 40;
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
  metric: string;
  range: Range;
  input: QueryTransforms | undefined;
};

/** A query a block runs as it is: a series, a table, a statement. */
export type OwnAsk = AskOrigin & {
  kind: "own";
  /** The prior weekly points of a built-in KPI, used on focus or hover. */
  onKpiInspection?: boolean;
  /** A drawing script receives the stored result's CSV URL in Anfra.block.data. */
  requiresStoredResult?: true;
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
  tableLayout?: TableLayout;
};

export type PlannedQuery = {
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

/** The exact query a lone scalar's block runs today. */
const scalarAql = (ask: ScalarAsk) =>
  blockScalarAql(ask.metric, ask.date, ask.range);

/**
 * Plans a page's asks: scalars on one dataset, date field and input merge
 * into one explore, each period a measure filtered to its own dates inside
 * the span of them all. On a row-ruled dataset the row-plan proof accepts
 * only a plain filtered select, so scalars merge there only within one
 * period. Asks of the first screen never merge with later ones. Every other
 * ask is its own query. Queries come out top of the page first.
 */
export function planPage(
  asks: readonly PageAsk[],
  options: {
    ruled: (dataset: string) => boolean;
    maxQueries?: number;
    firstScreen?: number;
    deferKpiComparisons?: boolean;
  },
): PlannedQuery[] {
  const firstScreen = options.firstScreen ?? FIRST_SCREEN_BLOCKS;
  const groups = new Map<string, ScalarAsk[]>();
  const planned: PlannedQuery[] = [];
  const deferred = new Set<PlannedQuery>();
  for (const ask of asks) {
    if (ask.kind === "own") {
      const query: PlannedQuery = {
        dataset: ask.dataset,
        aql: ask.aql,
        input: ask.input,
        ...(ask.limit !== undefined && { limit: ask.limit }),
        ...(ask.page_size !== undefined && { page_size: ask.page_size }),
        ...(ask.requiresStoredResult && { requiresStoredResult: true }),
        priority: ask.priority,
        parts: [
          {
            ...origin(ask),
            column: null,
            ...(ask.tableLayout && { tableLayout: ask.tableLayout }),
          },
        ],
      };
      if (options.deferKpiComparisons && ask.onKpiInspection)
        deferred.add(query);
      planned.push(query);
      continue;
    }
    const key = JSON.stringify([
      ask.dataset,
      ask.date,
      ask.input ?? null,
      ask.priority < firstScreen,
      options.ruled(ask.dataset) ? [ask.range.start, ask.range.end] : null,
    ]);
    const group = groups.get(key) ?? [];
    group.push(ask);
    groups.set(key, group);
  }
  for (const group of groups.values())
    planned.push(scalarQuery(group, options.ruled));
  planned.sort((a, b) => a.priority - b.priority);
  const max = options.maxQueries ?? MAX_PAGE_QUERIES;
  if (planned.length > max) throw tooManyQueries(planned, max);
  // The full page still has to fit the budget, even when some answers are read later.
  return planned.filter((query) => !deferred.has(query));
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
      aql: `explore { measures { ${named.map(({ name, ask }) => `${name}: ${ask.metric}`).join(", ")} } filters { ${rangeFilter(first.date, first.range)} } }`,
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

function tooManyQueries(planned: readonly PlannedQuery[], max: number) {
  const blocks = [
    ...new Set(
      planned
        .slice(max)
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
};

/**
 * One part's answer from its planned query's answer, in the shape its block's
 * own query answers today: a merged scalar becomes one `value` column.
 */
export function partAnswer<T extends PartAnswer>(
  answer: T,
  part: PlannedPart,
): T {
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
