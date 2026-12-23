import { createHash } from "node:crypto";
import {
  figureAql,
  type FigureFilter,
} from "@metrics-book/charts/page-queries";
import { oneValueCondition } from "../semantic/one-value-filter.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import type { RunnableSql } from "../semantic/runnable-sql.js";

// A governed query's compiled SQL, kept so anfra compiles a repeated query
// once (docs/specs/2026-12-02-compile-each-query-once.md). It holds SQL and
// what its compile said of its columns: no decision, mask or row. Every
// request still proves the SQL before anfra runs it, and requires the SQL
// anfra streams to equal it.

/**
 * One key's compiled SQL. `origin` says where this process has it from: its
 * own compile, or a stored row whose MAC checked. `run` is the same SQL as
 * anfra may run it without compiling again (runnable-sql.ts); absent when
 * anfra described no columns, and then it runs as AQL.
 */
export type KeptSql = {
  sql: string;
  origin: "compiled" | "stored";
  /**
   * performance.now() when this process had it: an anfra restart drops all
   * from before it, a compile still on its way into memory too.
   */
  at: number;
  run?: RunnableSql;
};

/** What engine.compile answered, as this process keeps it. */
export const compiledHere = (answer: {
  sql: string;
  run?: RunnableSql;
}): KeptSql => ({
  sql: answer.sql,
  origin: "compiled",
  at: performance.now(),
  // Only a run that holds this very SQL: never one beside another text.
  ...(answer.run !== undefined &&
    answer.run.sql === answer.sql && { run: answer.run }),
});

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
  /**
   * The served AML, as the catalog publisher recorded it: for compiled SQL,
   * the digest of what the dataset's compile reads (compileDigest); for a
   * kept answer, the whole source's.
   */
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
   * answer's key holds it. Compiled SQL's holds it only for SQL that holds
   * through one UTC day and not every day (a relative period of a day or
   * coarser); SQL that no day changes is keyed without it, and anfra must
   * stream the kept SQL to run it (compile-each-query-once.md, "A new day").
   */
  utcDay: string;
};

/** What the api reads of the catalog to key a dataset's compiled SQL. */
export type CompileDigests = {
  semanticSourceDigest?: string;
  /** The dataset's own compile digest, when the catalog has one for it. */
  datasetDigest?(dataset: string): string | undefined;
};

/**
 * The digest a dataset's compiled SQL is keyed and stored by: the digest of
 * what its compile reads, its Dataset, the Models it lists or joins, the
 * Relationships it names and the warehouse (semantic_source.dataset_digests),
 * so a deploy that changes only other datasets keeps its SQL. The whole
 * source's digest where the catalog has none for it, and nothing without
 * that, so nothing is kept. Kept answers stay keyed by the whole source.
 */
export function compileDigest(
  catalog: CompileDigests,
  dataset: string,
): string | undefined {
  if (catalog.semanticSourceDigest === undefined) return undefined;
  return catalog.datasetDigest?.(dataset) ?? catalog.semanticSourceDigest;
}

/**
 * The key of one request's SQL: a SHA-256 over all it is compiled from, the
 * dataset, the AQL, the input with the row rules' filters joined and the
 * served AML. Not the runs in force or the UTC day: see CompiledSqlRequest.
 */
export function compiledSqlKey(
  request: Omit<CompiledSqlRequest, "runs" | "utcDay">,
  /** The UTC day, for SQL that holds through that day only. */
  day?: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        request.dataset,
        request.aql,
        request.input ?? null,
        request.semanticSourceDigest,
        ...(day === undefined ? [] : [day]),
      ]),
    )
    .digest("hex");
}

/** How close to UTC midnight a day-keyed SQL is neither read nor kept. */
export const DAY_TURN_MS = 30_000;

/**
 * The UTC day a request's SQL is keyed under, for SQL that holds through that
 * day only: a relative period of a day or coarser. None for SQL that holds on
 * every day, for a request that fits neither horizon (only SQL with no date
 * literal is kept for it, as before), and within DAY_TURN_MS of midnight,
 * when anfra could compile the run on the next day.
 */
export function compiledSqlDay(
  horizon: { anyDay: boolean; oneDay: boolean },
  at: number,
): string | undefined {
  if (horizon.anyDay || !horizon.oneDay) return undefined;
  const day = new Date(at);
  const next = Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate() + 1,
  );
  return next - at < DAY_TURN_MS ? undefined : utcDayOf(at);
}

/** The UTC calendar day of `at`, as YYYY-MM-DD. */
export const utcDayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The UTC day after `at`'s, as YYYY-MM-DD. */
export const nextUtcDayOf = (at: number) => {
  const day = new Date(at);
  return utcDayOf(
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1),
  );
};

/** What the api reads of the catalog to tell whether SQL holds across days. */
export type FixedCalendarCatalog = {
  semanticSourceDigest?: string;
  fixedCalendarSource?: boolean;
  /**
   * Whether a field is declared `type: 'text'`. A value filtered on it is
   * data to compare, never a date or a time, so what it says cannot move
   * with the clock. Unknown fields answer false: the value is judged as one
   * on a date field is. Absent on a catalog built before the list existed.
   */
  textField?(field: string): boolean;
};

/**
 * The horizons a request's SQL holds through, read as a run reads them
 * (query.ts): on every day, or through one UTC day. Both false without the
 * served AML's digest or a source with a fixed calendar.
 */
export function compiledSqlHorizon(
  catalog: FixedCalendarCatalog,
  aql: string,
  input: QueryTransforms | undefined,
): { anyDay: boolean; oneDay: boolean } {
  const fixed =
    catalog.semanticSourceDigest !== undefined &&
    catalog.fixedCalendarSource === true;
  if (!fixed) return { anyDay: false, oneDay: false };
  // Read from the AQL, its input and the served source's digest (which says
  // what a text field is), so a page's queries are read once per publish.
  // Kept by digest: a caller's long AQL costs the cache 64 characters.
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        input ?? null,
        aql,
        catalog.semanticSourceDigest ?? null,
      ]),
    )
    .digest("hex");
  const kept = horizons.get(key);
  if (kept) return { ...kept };
  const textField: TextField = (field) => catalog.textField?.(field) === true;
  const anyDay = fixedPageDates(aql, input, "any_day", textField);
  const horizon = {
    anyDay,
    oneDay: anyDay || fixedPageDates(aql, input, "one_day", textField),
  };
  if (horizons.size >= HORIZONS_KEPT)
    horizons.delete(horizons.keys().next().value ?? "");
  horizons.set(key, horizon);
  return { ...horizon };
}

/** How many AQL horizons are kept, oldest out first. */
export const HORIZONS_KEPT = 2048;
const horizons = new Map<string, { anyDay: boolean; oneDay: boolean }>();

/**
 * How long a query's compiled SQL is kept, as a page plan reports it:
 * every_day for fixed page dates, utc_day for a relative period of a day or
 * coarser (until midnight UTC), undated_only when SQL is kept only if it
 * compiles to no date bound at all. Read from the AQL alone, as a run keys
 * it (compiledSqlHorizon); the run still decides on the SQL it gets.
 */
export type SqlKept = "every_day" | "utc_day" | "undated_only";

export function sqlKept(
  catalog: FixedCalendarCatalog,
  aql: string,
  input: QueryTransforms | undefined,
): SqlKept {
  const { anyDay, oneDay } = compiledSqlHorizon(catalog, aql, input);
  return anyDay ? "every_day" : oneDay ? "utc_day" : "undated_only";
}

/** anfra expands rolling hours and minutes into timestamp literals while
 * compiling. The same AQL can therefore produce new bounds within one UTC
 * day, even when the relative period is inside a named metric. A fixed
 * timestamp takes the same path because the SQL cannot distinguish its origin.
 */
export function hasIntradayBound(sql: string): boolean {
  // Each bound holds a colon 13 characters in: try the pattern only there,
  // which is several times faster than scanning every character of long SQL.
  for (
    let at = sql.indexOf(":", INTRADAY_COLON);
    at !== -1;
    at = sql.indexOf(":", at + 1)
  ) {
    INTRADAY_BOUND.lastIndex = at - INTRADAY_COLON;
    if (INTRADAY_BOUND.test(sql)) return true;
  }
  return false;
}
const INTRADAY_BOUND = /\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}/uy;
const INTRADAY_COLON = "0000-00-00T00".length;

/** On a date field anfra rounds a rolling minute or hour window to calendar
 * dates. Those bounds can change during the UTC day. Only a fresh compile can
 * distinguish them from fixed dates once a metric or query input is expanded. */
export const hasCalendarBound = (sql: string): boolean =>
  /\d{4}-\d{2}-\d{2}/u.test(sql);

// A page emits simple field projections, optional date grains, date bounds
// and a few plain filters. Recognize only those shapes. An arbitrary query or
// structured transform can expand calendar periods in other ways, and what is
// not recognized is compiled again.
//
// Two horizons. "any_day": the SQL is the same on every day, so it may be
// kept without the day (compiled SQL). "one_day": the SQL is the same all
// through one UTC day, so it may be replayed under a key that holds the day
// (kept answers). anfra runs in UTC: a relative period of a day or coarser
// ("last month", "last 30 days", "this year", "month to date") expands to the
// same dates until midnight UTC. A window of hours or minutes, or anything not
// classified here, never counts as either.
export type DateHorizon = "any_day" | "one_day";

/** Whether a qualified field is declared `type: 'text'` (FixedCalendarCatalog). */
export type TextField = (field: string) => boolean;

const SORT =
  /^([a-z_]\w*(?:\.[a-z_]\w*)?)\s+(?:asc|desc)(?:\s+nulls\s+(?:first|last))?$/iu;
const PROJECTION =
  /^(?:[a-z_]\w*\s*:\s*)?([a-z_]\w*(?:\.[a-z_]\w*)?)(?:\s*\|\s*(?:day|week|month|quarter|year)\(\))?$/iu;
const CLOCK_FIELD =
  /(?:^|\.)(?:now|today|yesterday|tomorrow|current_(?:date|time|timestamp|user|role)|session_user|localtime|localtimestamp)$/iu;
const FIELD = /^[a-z_]\w*(?:\.[a-z_]\w*)?$/iu;
const GRAIN = /^(?:day|week|month|quarter|year)$/iu;
const ABSOLUTE_DATE = /^@\d{4}-\d{2}-\d{2}$/u;
const DAY_UNIT = String.raw`(?:days?|weeks?|months?|quarters?|years?)`;
// The relative periods of a day or coarser, as AQL writes them.
const DAY_PERIOD = new RegExp(
  String.raw`^@(?:today|yesterday|tomorrow|\(\s*(?:today|yesterday|tomorrow|(?:last|next|this|past)(?:\s+\d{1,4})?\s+${DAY_UNIT}|\d{1,4}\s+${DAY_UNIT}\s+ago|(?:week|month|quarter|year)\s+to\s+date)\s*\))$`,
  "iu",
);
// A date bound, a relative period, or a null check on one plain field.
const FILTER_ITEM =
  /^([a-z_]\w*(?:\.[a-z_]\w*)?)\s*(?:(>=|>|<=|<|==)\s*(@\S+|@\([^()]*\))|(matches)\s*(@\S+|@\([^()]*\))|is\s+(?:not\s+)?null)$/iu;

const plainField = (field: string) =>
  FIELD.test(field) && !CLOCK_FIELD.test(field);

const dateLiteral = (text: string, horizon: DateHorizon) =>
  ABSOLUTE_DATE.test(text) || (horizon === "one_day" && DAY_PERIOD.test(text));

/**
 * Splits a clause's items at commas outside parentheses. Text with a quote,
 * whose parentheses may sit inside a string, or with unbalanced parentheses
 * gives nothing, and nothing is never fixed.
 */
function items(text: string): string[] {
  if (/["'`]/u.test(text)) return [];
  const found: string[] = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "," && depth === 0) {
      found.push(text.slice(from, at).trim());
      from = at + 1;
    }
    if (depth < 0) return [];
  }
  found.push(text.slice(from).trim());
  return depth === 0 ? found : [];
}

// segmentDimension's declaration: an ad hoc dimension that is one plain
// field with its nulls as the empty string. Nothing else ahead of an explore
// is recognized.
const SEGMENT =
  /^\s*dimension\s+([a-z_]\w*(?:\.[a-z_]\w*)?)\s*=\s*coalesce\(\s*([a-z_]\w*(?:\.[a-z_]\w*)?)\s*,\s*''\s*\)\s*;\s*$/iu;

/** Whether a declaration line is a segment of one plain field. */
function fixedSegment(line: string): boolean {
  const found = SEGMENT.exec(line);
  return (
    found !== null &&
    /(?:^|\.)page_segment_\w+$/iu.test(found[1] ?? "") &&
    plainField(found[2] ?? "")
  );
}

/**
 * Whether a filter item is a merged series' windows as page-plan writes
 * them, `(f >= @a and f <= @b) or (f >= @c and f <= @d)`, every bound a date
 * the horizon holds. Anything else, a period word split at an `or` included,
 * is not recognized.
 */
function fixedWindows(item: string, horizon: DateHorizon): boolean {
  const windows = item.split(/\s+or\s+/u);
  return (
    windows.length > 1 &&
    windows.every((window) => {
      const inner = /^\(([^()]*)\)$/u.exec(window.trim())?.[1];
      if (inner === undefined) return false;
      return inner.split(/\s+and\s+/u).every((bound) => {
        const found = FILTER_ITEM.exec(bound.trim());
        return (
          found !== null &&
          plainField(found[1] ?? "") &&
          found[2] !== undefined &&
          dateLiteral(found[3] ?? "", horizon)
        );
      });
    })
  );
}

/** Whether every filter item is a date bound, a day period or a null check. */
function fixedFilters(text: string, horizon: DateHorizon): boolean {
  const all = items(text);
  return (
    all.length > 0 &&
    all.every((item) => {
      if (item.startsWith("(")) return fixedWindows(item, horizon);
      const found = FILTER_ITEM.exec(item);
      if (!found || !plainField(found[1] ?? "")) return false;
      if (found[2] !== undefined) return dateLiteral(found[3] ?? "", horizon);
      // `matches` takes a period, never a bare date: only a day period.
      if (found[4] !== undefined)
        return horizon === "one_day" && DAY_PERIOD.test(found[5] ?? "");
      return true;
    })
  );
}

// page-plan emits one bounded range per grouped KPI, inside where(). Every
// measure must match, however many the group has: what makes the SQL fixed
// is each measure's shape, never their count.
function fixedKpiMeasures(text: string, horizon: DateHorizon): boolean {
  const all = items(text);
  return (
    all.length > 0 &&
    all.every((item) => {
      const measure = /^m\d+: ([a-z_]\w*) \| where\((.*)\)$/u.exec(item);
      return (
        measure !== null &&
        !CLOCK_FIELD.test(measure[1] ?? "") &&
        fixedFilters(measure[2] ?? "", horizon)
      );
    })
  );
}

// A page's own filters and a reader's row rules arrive as `is` filters on
// plain fields with literal values, one value on a text field as a condition
// (one-value-filter.ts). anfra compares those values as data, but
// on a date field it may read text such as "today", "in 2 hrs" or "2hours" as
// a time, so a value that could name one is not recognized: a digit next to a
// letter, `@`, a word of a sub-day time, a digit outside a whole ISO date or
// month ("15", "12/31", "-1" or "12:30" could count from now, by days or by
// hours) and, for "any_day", a word of a calendar period. Absolute dates and
// names are recognized. A value that
// is only refused costs a compile.
const MIXED = /@|\d\s*\p{L}|\p{L}\s*\d/u;
const ISO_DATE = /^\d{4}-\d{2}(?:-\d{2})?$/u;
const SUB_DAY_WORD =
  /\b(?:now|noon|midnight|tonight|tmr|hours?|hrs?|minutes?|mins?|seconds?|secs?|current|clock)\b/iu;
const DAY_WORD =
  /\b(?:today|yesterday|tomorrow|last|next|this|past|ago|previous|days?|weeks?|weekend|months?|quarters?|years?|fortnight|[wmqy]td|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/iu;

// On a text field a value is the text the field is compared with. Two things
// stay refused beside it: `@`, which AQL writes a date literal with, and a
// word Postgres reads as the clock when the warehouse casts the literal to a
// time: 'now', 'today', 'tomorrow' or 'yesterday' not beside a letter, as
// calendar_replay_version refuses them in the source (semantic_source.py).
const CLOCK_WORD = /(?<!\p{L})(?:now|today|tomorrow|yesterday)(?!\p{L})/iu;
const fixedTextValue = (value: string | boolean) =>
  typeof value === "boolean" ||
  (!value.includes("@") && !CLOCK_WORD.test(value));

const fixedValue = (value: string | boolean, horizon: DateHorizon) =>
  typeof value === "boolean" ||
  (!MIXED.test(value) &&
    !SUB_DAY_WORD.test(value) &&
    (!/\d/u.test(value) || ISO_DATE.test(value)) &&
    (horizon === "one_day" || !DAY_WORD.test(value)));

// A limited figure's measure, `name: metric | where(...)`, as figureAql writes
// it: text in single quotes with its escapes, a plain number, true or false.
// No control character and no U+2028 or U+2029: aqlLiteral writes none, and
// figureAql throws on one.
const LITERAL = String.raw`(?:'(?:[^'\\\p{Cc}\u2028\u2029]|\\[^\p{Cc}\u2028\u2029])*'|-?\d+(?:\.\d+)?|true|false)`;
const LIMIT = String.raw`[a-z][a-z0-9_]*\.[a-z][a-z0-9_]* (?:== ${LITERAL}|in \[${LITERAL}(?:, ${LITERAL})+\])`;
const LIMITED = new RegExp(
  String.raw`(?<=: )([a-z][a-z0-9_]*) \| where\((${LIMIT}(?:, ${LIMIT})*)\)`,
  "gu",
);
const LIMITS = new RegExp(LIMIT, "gu");
const LITERALS = new RegExp(LITERAL, "gu");
const UNESCAPED: Record<string, string> = { n: "\n", r: "\r", t: "\t" };

/** A literal's value: what aqlLiteral wrote, which figureAql must write back. */
const literalValue = (text: string): string | number | boolean =>
  text.startsWith("'")
    ? text
        .slice(1, -1)
        .replace(/\\(.)/gu, (_, each: string) => UNESCAPED[each] ?? each)
    : text === "true" || text === "false"
      ? text === "true"
      : Number(text);

/**
 * Measures with each limited figure the horizon holds as its whole metric, so
 * the rest is read as any page's. A figure counts only when figureAql writes
 * exactly its text, its fields are plain and its values pass the rules of a
 * page filter's (`fixedValue`): on a date field 'today' moves, and what a
 * number means there is anfra's to say, so one never counts. Any other
 * keeps its `where`, and its quote or its bound is then refused.
 */
function wholeMeasures(text: string, horizon: DateHorizon): string {
  return text.replace(LIMITED, (figure, metric: string, limits: string) => {
    const where = (limits.match(LIMITS) ?? []).map((limit): FigureFilter => {
      const field = limit.slice(0, limit.indexOf(" "));
      const values = limit.slice(field.length).match(LITERALS) ?? [];
      return { field, label: "", values: values.map(literalValue) };
    });
    return where.every(
      ({ field, values }) =>
        plainField(field) &&
        values.every(
          (value) => typeof value !== "number" && fixedValue(value, horizon),
        ),
    ) && figureAql({ metric, where }) === figure
      ? metric
      : figure;
  });
}

/**
 * Whether a query's structured input adds no period the horizon cannot hold.
 * A value filtered on a field declared `type: 'text'` is held whatever its
 * letters and digits: anfra reads text on a date field as a time, never on a
 * text field, where the value is the one the field is compared with. It
 * stays in the key (compiledSqlKey hashes the whole input), so another value
 * is another request with its own SQL.
 */
function fixedInput(
  input: QueryTransforms,
  horizon: DateHorizon,
  textField?: TextField,
): boolean {
  return (
    // One value on a text field, as withOneValueConditions writes it.
    input.conditions.every(({ expr }) => {
      const read = oneValueCondition(expr);
      return (
        read !== undefined &&
        textField?.(read.field) === true &&
        plainField(read.field) &&
        fixedTextValue(read.value)
      );
    }) &&
    input.filters.every(
      (filter) =>
        !("or" in filter) &&
        filter.operator === "is" &&
        filter.modifier === undefined &&
        filter.aggregation === undefined &&
        plainField(filter.field) &&
        filter.values.every((value) =>
          textField?.(filter.field) === true
            ? fixedTextValue(value)
            : fixedValue(value, horizon),
        ),
    ) &&
    input.sorts.every((sort) => plainField(sort.field)) &&
    input.dateDrills.every(
      (drill) => plainField(drill.field) && GRAIN.test(drill.grain),
    )
  );
}

/**
 * Whether a query compiles to the same SQL throughout the horizon: on every
 * day ("any_day", the default), or through one UTC day ("one_day").
 */
export function fixedPageDates(
  aql: string,
  input: QueryTransforms | undefined,
  horizon: DateHorizon = "any_day",
  textField?: TextField,
): boolean {
  if (input && !fixedInput(input, horizon, textField)) return false;
  const lines = aql.trimStart().split("\n");
  // A table's segment column: a declaration line per segment ahead of the
  // explore, exactly as page-queries.ts segmentDimension writes it.
  while (lines.length > 1 && /^\s*dimension\b/iu.test(lines[0] ?? "")) {
    if (!fixedSegment(lines.shift() ?? "")) return false;
  }
  const body = /^\s*explore\s*\{([^]*)\}\s*$/iu.exec(lines.join("\n"))?.[1];
  if (body === undefined) return false;
  const clauses = /\s*(dimensions|measures|filters|sorts)\s*\{([^{}]*)\}/giuy;
  let end = 0;
  while (end < body.length) {
    const clause = clauses.exec(body);
    if (!clause) return body.slice(end).trim() === "";
    end = clauses.lastIndex;
    const [, name = "", fields = ""] = clause;
    const text =
      name.toLowerCase() === "measures"
        ? wholeMeasures(fields.trim(), horizon)
        : fields.trim();
    if (name.toLowerCase() === "filters") {
      if (!fixedFilters(text, horizon)) return false;
      continue;
    }
    if (name.toLowerCase() === "measures" && text.includes("| where(")) {
      if (!fixedKpiMeasures(text, horizon)) return false;
      continue;
    }
    const fieldPattern = name.toLowerCase() === "sorts" ? SORT : PROJECTION;
    const all = items(text);
    if (all.length === 0) return false;
    for (const item of all) {
      const field = fieldPattern.exec(item)?.[1];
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
  /**
   * When readers last asked for it, for SQL compiled ahead of them: a row
   * compiled ahead is as old as the read it was compiled for, so compiling
   * ahead never keeps a request past the store's 7 days unread.
   */
  usedAt?: Date;
};

/** Where a governed query's compiled SQL is kept: memory, or memory and Postgres. */
export interface CompiledSql {
  /** `stored` false: this process's memory only (a row-scoped request). */
  get(
    key: string,
    stored?: boolean,
  ): KeptSql | undefined | Promise<KeptSql | undefined>;
  /** Keeps the SQL; with `shared`, also for the other processes. */
  set(key: string, sql: KeptSql, shared?: SharedCompile): void;
  /** Drops a key; with `sql`, that SQL is refused from Postgres from now on. */
  delete(key: string, sql?: string): void;
  /**
   * Compiles a key again after the answer, once per process, because the SQL
   * ran without anfra compiling it for this request; SQL that differs is
   * replaced. Absent where nothing can check: held SQL then runs as AQL.
   */
  recheck?(check: CompiledRecheck): void;
  /**
   * Whether SQL compiled here may be another compiler's by now: anfra has
   * restarted since, or has compiled the key otherwise.
   */
  stale?(key: string, kept: KeptSql): boolean;
}

/** SQL that ran without a compile for its request, to compile again after it. */
export type CompiledRecheck = {
  key: string;
  sql: string;
  request: {
    dataset: string;
    aql: string;
    input: QueryTransforms | undefined;
  };
  /** The UTC day its key holds, or none for SQL that no day changes. */
  day?: string;
  /** What its row is stored with; absent for a request a row rule shaped. */
  shared?: SharedCompile;
  /**
   * Called once with whether anfra still compiles the SQL that ran, or false
   * when that could not be checked: only then may this read's answer outlive
   * the process, and without it the answer is dropped.
   */
  settled?: (same: boolean) => void;
};

/** What one kept column is counted as: its names, label and flags. */
const COLUMN_BYTES = 512;

export function compiledSqlCache(
  options: {
    entries?: number;
    ttlMs?: number;
    bytes?: number;
    now?: () => number;
  } = {},
) {
  return boundedCache<KeptSql>({
    entries: options.entries ?? COMPILED_SQL_ENTRIES,
    ttlMs: options.ttlMs ?? COMPILED_SQL_TTL_MS,
    bytes: options.bytes ?? COMPILED_SQL_BYTES,
    // Two bytes a character, and the few short strings of each column.
    charge: ({ sql, run }) =>
      sql.length * 2 + (run?.columns.length ?? 0) * COLUMN_BYTES,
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
    /** Drops every entry. */
    clear() {
      entries.clear();
      held = 0;
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return held;
    },
  };
}
