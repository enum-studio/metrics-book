import { createHash } from "node:crypto";
import type { QueryTransforms } from "../semantic/query-input.js";

// A governed query's compiled SQL, kept so anfra compiles a repeated query
// once (docs/specs/2026-12-02-compile-each-query-once.md). It holds SQL and
// nothing else: no decision, mask or row. Every request still proves the SQL
// before anfra runs it, and requires the SQL anfra streams to equal it.

/** At most this many queries' SQL, the least recently used out first. */
export const COMPILED_SQL_ENTRIES = 1000;
/** An entry lives at most 10 minutes. */
export const COMPILED_SQL_TTL_MS = 10 * 60_000;
/** At most 16 MiB of SQL, counted as two bytes a character. */
export const COMPILED_SQL_BYTES = 16 * 1024 * 1024;

/** Everything that decides the SQL anfra compiles for a governed query. */
export type CompiledSqlRequest = {
  dataset: string;
  aql: string;
  /** The input sent to anfra, with the row rules' filters joined. */
  input: QueryTransforms | undefined;
  /** The served AML, as the catalog publisher recorded it. */
  semanticSourceDigest: string | null;
  /**
   * The runs in force (RunsInForce.stamp): a publish or rollback changes it.
   * A kept answer's key holds it; compiled SQL's does not, because a publish
   * changes which generation the marts views read, never the SQL anfra
   * compiles over them (compile-each-query-once.md, "A publish").
   */
  runs: string;
  /**
   * anfra compiles a relative date to the dates of its UTC day. A kept
   * answer's key holds it. Compiled SQL's does not: only SQL that no day
   * changes is kept, with fixed page dates or no date literal at all, and
   * anfra must stream the kept SQL to run it (compile-each-query-once.md,
   * "A new day").
   */
  utcDay: string;
};

/**
 * The key of one request's SQL: a SHA-256 over all it is compiled from, the
 * dataset, the AQL, the input with the row rules' filters joined and the
 * served AML. Not the runs in force or the UTC day: see CompiledSqlRequest.
 */
export function compiledSqlKey(
  request: Omit<CompiledSqlRequest, "runs" | "utcDay">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        request.dataset,
        request.aql,
        request.input ?? null,
        request.semanticSourceDigest,
      ]),
    )
    .digest("hex");
}

/** The UTC calendar day of `at`, as YYYY-MM-DD. */
export const utcDayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** anfra expands rolling hours and minutes into timestamp literals while
 * compiling. The same AQL can therefore produce new bounds within one UTC
 * day, even when the relative period is inside a named metric. A fixed
 * timestamp takes the same path because the SQL cannot distinguish its origin.
 */
export const hasIntradayBound = (sql: string): boolean =>
  /\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}/u.test(sql);

/** On a date field anfra rounds a rolling minute or hour window to calendar
 * dates. Those bounds can change during the UTC day. Only a fresh compile can
 * distinguish them from fixed dates once a metric or query input is expanded. */
export const hasCalendarBound = (sql: string): boolean =>
  /\d{4}-\d{2}-\d{2}/u.test(sql);

// A page emits simple field projections, optional date grains and a pair of
// inclusive absolute dates. Recognize only those shapes. An arbitrary query
// or structured transform can expand calendar periods in other ways.
const SORT = /^([a-z_]\w*(?:\.[a-z_]\w*)?)\s+(?:asc|desc)$/iu;
const PROJECTION =
  /^(?:[a-z_]\w*\s*:\s*)?([a-z_]\w*(?:\.[a-z_]\w*)?)(?:\s*\|\s*(?:day|week|month|quarter|year)\(\))?$/iu;
const DATES =
  /^([a-z_]\w*\.[a-z_]\w*)\s*>=\s*@\d{4}-\d{2}-\d{2}\s*,\s*\1\s*<=\s*@\d{4}-\d{2}-\d{2}$/iu;
const CLOCK_FIELD =
  /(?:^|\.)(?:now|today|yesterday|tomorrow|current_(?:date|time|timestamp)|localtime|localtimestamp)$/iu;

// page-plan emits one qualified absolute range per grouped KPI. The comma
// inside where belongs to that range; only a closing parenthesis separates
// it from the next measure. Every character of every measure must match,
// however many measures the group has: what makes the SQL fixed is each
// measure's shape, never their count.
function fixedKpiMeasures(items: string): boolean {
  const measures = items.split(/(?<=\))\s*,\s*/u);
  return measures.every((item) => {
    const measure = /^m\d+: ([a-z_]\w*) \| where\(([^()]*)\)$/u.exec(item);
    const field = measure?.[1];
    const date = DATES.exec(measure?.[2] ?? "")?.[1];
    return (
      !!field && !!date && !CLOCK_FIELD.test(field) && !CLOCK_FIELD.test(date)
    );
  });
}

// A page's own filters and a reader's row rules arrive as `is` filters on
// plain fields with literal values. anfra compares those values as data, but
// on a date field it may read a word such as "today" or "last 7 days" as a
// period, so a value that could name one is not recognized. Absolute dates,
// names and codes are.
const FIELD = /^[a-z_]\w*(?:\.[a-z_]\w*)?$/iu;
const GRAIN = /^(?:day|week|month|quarter|year)$/iu;
const CLOCK_VALUE =
  /@|\b(?:now|today|yesterday|tomorrow|last|next|this|past|ago|current|previous|second|minute|hour|day|week|month|quarter|year)s?\b/iu;

const plainField = (field: string) =>
  FIELD.test(field) && !CLOCK_FIELD.test(field);

/** Whether a query's structured input adds no period anfra resolves against the clock. */
function fixedInput(input: QueryTransforms): boolean {
  return (
    input.conditions.length === 0 &&
    input.filters.every(
      (filter) =>
        filter.operator === "is" &&
        filter.modifier === undefined &&
        filter.aggregation === undefined &&
        plainField(filter.field) &&
        filter.values.every(
          (value) => typeof value === "boolean" || !CLOCK_VALUE.test(value),
        ),
    ) &&
    input.sorts.every((sort) => plainField(sort.field)) &&
    input.dateDrills.every(
      (drill) => plainField(drill.field) && GRAIN.test(drill.grain),
    )
  );
}

export function fixedPageDates(
  aql: string,
  input: QueryTransforms | undefined,
): boolean {
  if (input && !fixedInput(input)) return false;
  const body = /^\s*explore\s*\{([^]*)\}\s*$/iu.exec(aql)?.[1];
  if (body === undefined) return false;
  const clauses = /\s*(dimensions|measures|filters|sorts)\s*\{([^{}]*)\}/giuy;
  let end = 0;
  while (end < body.length) {
    const clause = clauses.exec(body);
    if (!clause) return body.slice(end).trim() === "";
    end = clauses.lastIndex;
    const [, name = "", fields = ""] = clause;
    const items = fields.trim();
    if (name.toLowerCase() === "filters") {
      if (!DATES.test(items)) return false;
      continue;
    }
    if (name.toLowerCase() === "measures" && items.includes("| where(")) {
      if (!fixedKpiMeasures(items)) return false;
      continue;
    }
    const fieldPattern = name.toLowerCase() === "sorts" ? SORT : PROJECTION;
    for (const item of items.split(",")) {
      const field = fieldPattern.exec(item.trim())?.[1];
      if (!field || CLOCK_FIELD.test(field)) return false;
    }
  }
  return true;
}

export type CompiledSqlCache = ReturnType<typeof compiledSqlCache>;

/**
 * What a shared store keeps beside a request's SQL, so a later process can
 * compile the same request again under a new definition or compiler. Only a
 * request without row rules is shared: its input holds no rule value.
 */
export type SharedCompile = {
  dataset: string;
  aql: string;
  input: QueryTransforms | undefined;
  semanticSourceDigest: string;
  utcDay: string;
};

/** Where a governed query's compiled SQL is kept: memory, or memory and Postgres. */
export interface CompiledSql {
  /** `stored` false: this process's memory only (a row-scoped request). */
  get(
    key: string,
    stored?: boolean,
  ): string | undefined | Promise<string | undefined>;
  /** Keeps the SQL; with `shared`, also for the other processes. */
  set(key: string, sql: string, shared?: SharedCompile): void;
  delete(key: string): void;
}

export function compiledSqlCache(
  options: {
    entries?: number;
    ttlMs?: number;
    bytes?: number;
    now?: () => number;
  } = {},
) {
  return boundedCache<string>({
    entries: options.entries ?? COMPILED_SQL_ENTRIES,
    ttlMs: options.ttlMs ?? COMPILED_SQL_TTL_MS,
    bytes: options.bytes ?? COMPILED_SQL_BYTES,
    charge: (sql) => sql.length * 2,
    ...(options.now && { now: options.now }),
  });
}

/**
 * An in-memory map, bounded by entries and by charged bytes, the least
 * recently used out first, whose entries live at most `ttlMs` from when they
 * were set. A value charged over an eighth of the bytes is never kept.
 */
export function boundedCache<T>(options: {
  entries: number;
  ttlMs: number;
  bytes: number;
  charge: (value: T) => number;
  now?: () => number;
}) {
  const { entries: limit, ttlMs, bytes: budget, charge } = options;
  const now = options.now ?? Date.now;
  // A Map iterates in insertion order: a read moves its entry to the end.
  const entries = new Map<string, { value: T; at: number; charged: number }>();
  let held = 0;
  const drop = (key: string) => {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    held -= entry.charged;
  };
  return {
    /** The value kept for a key, while it is younger than the TTL. */
    get(key: string): T | undefined {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (now() - entry.at >= ttlMs) {
        drop(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    /** Keeps the value, unless it alone takes more than an eighth of the budget. */
    set(key: string, value: T) {
      drop(key);
      const charged = charge(value);
      if (charged * 8 > budget) return;
      entries.set(key, { value, at: now(), charged });
      held += charged;
      for (const oldest of entries.keys()) {
        if (entries.size <= limit && held <= budget) break;
        drop(oldest);
      }
    },
    delete: drop,
    get size() {
      return entries.size;
    },
    get bytes() {
      return held;
    },
  };
}
