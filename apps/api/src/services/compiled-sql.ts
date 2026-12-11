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
  /** The runs in force (RunsInForce.stamp): a publish or rollback changes it. */
  runs: string;
  /** anfra compiles a relative date to the dates of its UTC day. */
  utcDay: string;
};

/** The key of one request: a SHA-256 over all it is compiled from. */
export function compiledSqlKey(request: CompiledSqlRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        request.dataset,
        request.aql,
        request.input ?? null,
        request.semanticSourceDigest,
        request.runs,
        request.utcDay,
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

export type CompiledSqlCache = ReturnType<typeof compiledSqlCache>;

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
