import { createHash } from "node:crypto";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { QueryColumn, QueryTimings } from "../semantic/types.js";
import {
  boundedCache,
  compiledSqlKey,
  type CompiledSqlRequest,
} from "./compiled-sql.js";
import type { ResultColumn } from "./query-results-store.js";

// A query's answer as anfra sent it, kept in memory so a repeated query skips
// anfra (docs/specs/2026-12-02-compile-each-query-once.md, "Kept answers").
// The rows are kept before masking: every request is still decided, audited,
// proved on the kept SQL and masked for its own reader before a row leaves.

/** At most this many answers, the least recently used out first. */
export const QUERY_ANSWER_ENTRIES = 500;
/**
 * An answer lives at most an hour from the run that read it. Its key already
 * changes with a publish, a rollback, a deploy and the UTC day; the hour
 * bounds how long rows sit in memory.
 */
export const QUERY_ANSWER_TTL_MS = 60 * 60_000;
/**
 * At most 32 MiB, charged at eight bytes a character of the rows' JSON:
 * parsed rows take about 7.5 times their wire size on the heap (engine.ts).
 */
export const QUERY_ANSWER_BYTES = 32 * 1024 * 1024;

export type AnswerRow = (string | boolean | null)[];

/** One kept answer: the SQL anfra ran, its header, and its rows, unmasked. */
export type KeptAnswer = {
  sql: string;
  /** The mask set of the reader whose run filled it (maskSetOf). */
  mask: string;
  columns: ResultColumn[];
  queryColumns: QueryColumn[];
  fields: string[];
  has_more: boolean;
  /** The run's own timings, returned on every replay, so a body tells no hit. */
  timings: QueryTimings;
  batches: AnswerRow[][];
  charge: number;
};

/** Everything that decides a query's answer, before any reader's masking. */
export type QueryAnswerRequest = CompiledSqlRequest & {
  /** The row limit anfra was given. */
  limit: number;
  /** The byte cap anfra's answer was read under. */
  maxBytes: number;
};

/**
 * The key of one answer: the compiled query's key (dataset, AQL, the input
 * with the row rules' filters joined, the served AML and the UTC day), the
 * runs in force, since a publish changes the rows, and the limits it was
 * read under.
 */
export function queryAnswerKey(request: QueryAnswerRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        compiledSqlKey(request),
        request.utcDay,
        request.runs,
        request.limit,
        request.maxBytes,
      ]),
    )
    .digest("hex");
}

/**
 * A reader's mask set, once the plan and header are decided for it: the tags
 * it sees in the clear and masked, and the tag catalog they were decided on.
 * A kept answer serves only a reader whose mask set is the same.
 */
export function maskSetOf(
  decided: (MaskingAudit & { catalog: string }) | null,
): string {
  return decided === null
    ? "none"
    : JSON.stringify([decided.catalog, decided.unmasked, decided.masked]);
}

/**
 * Whether the runs in force name one served generation and no switch: an
 * answer read while a publish or rollback is pending may come from either.
 * Before the first publish the stamp is empty, and the first publish
 * changes it.
 */
export const servedGeneration = (stamp: string) =>
  stamp.split(",").every((part) => !part.startsWith("pending:"));

/** Records an answer's rows as anfra streams them, until they outgrow `budget`. */
export function answerRecorder(budget = QUERY_ANSWER_BYTES) {
  const batches: AnswerRow[][] = [];
  let charge = 0;
  let over = false;
  return {
    add(rows: readonly AnswerRow[]) {
      if (over) return;
      charge += JSON.stringify(rows).length * 8;
      if (charge * 8 > budget) {
        over = true;
        batches.length = 0;
        return;
      }
      batches.push(rows.map((row) => [...row]));
    },
    /** The answer to keep, or undefined once it outgrew the budget. */
    kept(
      answer: Omit<KeptAnswer, "batches" | "charge">,
    ): KeptAnswer | undefined {
      if (over) return undefined;
      return {
        ...answer,
        batches,
        charge:
          charge +
          (answer.sql.length +
            JSON.stringify([answer.columns, answer.queryColumns]).length) *
            2,
      };
    },
  };
}

export type QueryAnswerCache = ReturnType<typeof queryAnswerCache>;

export function queryAnswerCache(
  options: {
    entries?: number;
    ttlMs?: number;
    bytes?: number;
    now?: () => number;
  } = {},
) {
  return boundedCache<KeptAnswer>({
    entries: options.entries ?? QUERY_ANSWER_ENTRIES,
    ttlMs: options.ttlMs ?? QUERY_ANSWER_TTL_MS,
    bytes: options.bytes ?? QUERY_ANSWER_BYTES,
    charge: (answer) => answer.charge,
    ...(options.now && { now: options.now }),
  });
}
