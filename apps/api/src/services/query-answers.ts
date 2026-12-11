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

/**
 * The kept answers' budget when the caller names none: the 32 MiB every api
 * has kept since 2 December. The query service passes engine.ts's
 * ANSWER_CACHE_BYTES, which grows with the api's heap, so with the host.
 */
export const QUERY_ANSWER_BYTES = 32 * 1024 * 1024;
/** At most one entry per 64 KiB of the budget, and never fewer than 512. */
export const answerEntries = (bytes: number) =>
  Math.max(512, Math.floor(bytes / (64 * 1024)));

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

/** What a kept answer's header holds: everything but its rows. */
export type KeptHeader = Omit<KeptAnswer, "batches" | "charge" | "mask">;

type Kept =
  | { kind: "header"; runs: string; header: KeptHeader; charge: number }
  | { kind: "rows"; runs: string; batches: AnswerRow[][]; charge: number };

/**
 * The key of one mask set's rows: the SQL anfra ran (the SQL this reader's own
 * proofs passed on), the runs in force, the limits, and the reader's mask set.
 * A reader finds rows only through the SQL it proved, so its row rules, which
 * anfra compiled into that SQL, select them; its mask set selects among the
 * readers that share the SQL.
 */
export function keptRowsKey(parts: {
  sql: string;
  runs: string;
  limit: number;
  maxBytes: number;
  mask: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        createHash("sha256").update(parts.sql).digest("hex"),
        parts.runs,
        parts.limit,
        parts.maxBytes,
        parts.mask,
      ]),
    )
    .digest("hex");
}

export type QueryAnswerCache = ReturnType<typeof queryAnswerCache>;

/**
 * Kept answers in two parts. A request's key (queryAnswerKey) finds a header:
 * the SQL anfra ran and the columns it sent. The reader proves that SQL and
 * decides its masking on that header; only then does keptRowsKey, over the
 * proved SQL and the reader's mask set, find rows. Readers with different
 * mask sets keep rows side by side instead of replacing each other's.
 * Nothing expires by age: every part of both keys changes with what changes
 * the rows or the SQL (a publish, a rollback, a catalog sync, a new UTC day,
 * a reader's roles or attributes), and the byte budget bounds memory, the
 * least recently used out first. dropOtherRuns frees an old generation's
 * entries at once when a publish lands.
 */
export function queryAnswerCache(
  options: {
    entries?: number;
    bytes?: number;
    now?: () => number;
  } = {},
) {
  const bytes = options.bytes ?? QUERY_ANSWER_BYTES;
  const store = boundedCache<Kept>({
    entries: options.entries ?? answerEntries(bytes),
    ttlMs: Number.POSITIVE_INFINITY,
    bytes,
    charge: (kept) => kept.charge,
    ...(options.now && { now: options.now }),
  });
  // Which keys each runs stamp filled, so a publish frees them at once.
  const byRuns = new Map<string, Set<string>>();
  const put = (key: string, kept: Kept) => {
    store.set(key, kept);
    let keys = byRuns.get(kept.runs);
    if (keys === undefined) byRuns.set(kept.runs, (keys = new Set()));
    keys.add(key);
  };
  return {
    /** The header kept for a request's key. */
    header(key: string): KeptHeader | undefined {
      const kept = store.get(`h:${key}`);
      return kept?.kind === "header" ? kept.header : undefined;
    },
    /** The rows kept for a proved SQL and a reader's mask set. */
    rows(parts: Parameters<typeof keptRowsKey>[0]): AnswerRow[][] | undefined {
      const kept = store.get(`r:${keptRowsKey(parts)}`);
      return kept?.kind === "rows" ? kept.batches : undefined;
    },
    /** Keeps an answer anfra sent, under the request's key and its mask set. */
    keep(
      key: string,
      answer: KeptAnswer,
      parts: { runs: string; limit: number; maxBytes: number },
    ) {
      const { batches, charge, mask, ...header } = answer;
      const headerCharge =
        (answer.sql.length +
          JSON.stringify([
            answer.columns,
            answer.queryColumns,
            answer.fields,
            answer.timings,
          ]).length) *
        2;
      put(`r:${keptRowsKey({ ...parts, sql: answer.sql, mask })}`, {
        kind: "rows",
        runs: parts.runs,
        batches,
        charge,
      });
      put(`h:${key}`, {
        kind: "header",
        runs: parts.runs,
        header,
        charge: headerCharge,
      });
    },
    /** Forgets a request's header: its SQL no longer holds. */
    delete(key: string) {
      store.delete(`h:${key}`);
    },
    /** Frees every entry filled under runs other than these. */
    dropOtherRuns(runs: string) {
      for (const [stamp, keys] of byRuns) {
        if (stamp === runs) continue;
        for (const key of keys) store.delete(key);
        byRuns.delete(stamp);
      }
    },
    get size() {
      return store.size;
    },
    get bytes() {
      return store.bytes;
    },
  };
}
