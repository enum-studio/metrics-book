import { createHash } from "node:crypto";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { QueryColumn, QueryTimings } from "../semantic/types.js";
import { compiledSqlKey, type CompiledSqlRequest } from "./compiled-sql.js";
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
    /** Whether the rows outgrew the budget, so nothing will be kept. */
    get over() {
      return over;
    },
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
 * proofs passed on), the runs in force, the UTC day, the limits, and the
 * reader's mask set. A reader finds rows only through the SQL it proved, so
 * its row rules, which anfra compiled into that SQL, select them; its mask set
 * selects among the readers that share the SQL. The day is here as in the
 * request's key, for SQL whose dates move with the clock but not its text
 * (current_date). Equal SQL reads equal rows because every dataset is read
 * through the one warehouse connection anfra serves (rule 11).
 */
export function keptRowsKey(parts: {
  sql: string;
  runs: string;
  utcDay: string;
  limit: number;
  maxBytes: number;
  mask: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        createHash("sha256").update(parts.sql).digest("hex"),
        parts.runs,
        parts.utcDay,
        parts.limit,
        parts.maxBytes,
        parts.mask,
      ]),
    )
    .digest("hex");
}

/**
 * An entry lives at most a day. The keys already change with everything that
 * changes rows or SQL; the day bounds how long unmasked rows of a generation
 * nobody reads again sit in memory.
 */
export const QUERY_ANSWER_TTL_MS = 24 * 60 * 60_000;

export type QueryAnswerCache = ReturnType<typeof queryAnswerCache>;

/**
 * Kept answers in two parts. A request's key (queryAnswerKey) finds a header:
 * the SQL anfra ran and the columns it sent. The reader proves that SQL and
 * decides its masking on that header; only then does keptRowsKey, over the
 * proved SQL and the reader's mask set, find rows. Readers with different
 * mask sets keep rows side by side instead of replacing each other's.
 * The byte budget bounds memory, the least recently used out first, and every
 * entry, with its key, is counted in it: nothing is held outside the budget.
 * dropOtherRuns frees an old generation's entries at once.
 */
export function queryAnswerCache(
  options: {
    entries?: number;
    bytes?: number;
    ttlMs?: number;
    now?: () => number;
  } = {},
) {
  const budget = options.bytes ?? QUERY_ANSWER_BYTES;
  const limit = options.entries ?? answerEntries(budget);
  const ttlMs = options.ttlMs ?? QUERY_ANSWER_TTL_MS;
  const now = options.now ?? Date.now;
  // A Map iterates in insertion order: a read moves its entry to the end.
  const entries = new Map<string, Kept & { at: number; charged: number }>();
  let held = 0;
  let latestRuns: string | undefined;
  const drop = (key: string) => {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    held -= entry.charged;
  };
  const get = (key: string): Kept | undefined => {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    if (now() - entry.at >= ttlMs) {
      drop(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  };
  // Keeps the entry, unless it alone takes more than an eighth of the budget;
  // its key's characters are charged with it.
  const put = (key: string, kept: Kept) => {
    drop(key);
    const charged = kept.charge + key.length * 2;
    if (charged * 8 > budget) return;
    entries.set(key, { ...kept, at: now(), charged });
    held += charged;
    for (const oldest of entries.keys()) {
      if (entries.size <= limit && held <= budget) break;
      drop(oldest);
    }
  };
  return {
    /** The header kept for a request's key. */
    header(key: string): KeptHeader | undefined {
      const kept = get(`h:${key}`);
      return kept?.kind === "header" ? kept.header : undefined;
    },
    /** The rows kept for a proved SQL and a reader's mask set. */
    rows(parts: Parameters<typeof keptRowsKey>[0]): AnswerRow[][] | undefined {
      const kept = get(`r:${keptRowsKey(parts)}`);
      return kept?.kind === "rows" ? kept.batches : undefined;
    },
    /**
     * Keeps an answer anfra sent, under the request's key and its mask set;
     * whether both its header and its rows were kept, so a reader can replay it.
     */
    keep(
      key: string,
      answer: KeptAnswer,
      parts: { runs: string; utcDay: string; limit: number; maxBytes: number },
    ): boolean {
      const { batches, charge, mask, ...header } = answer;
      latestRuns = parts.runs;
      const headerCharge =
        (answer.sql.length +
          JSON.stringify([
            answer.columns,
            answer.queryColumns,
            answer.fields,
            answer.timings,
          ]).length) *
        2;
      const rowsKey = `r:${keptRowsKey({ ...parts, sql: answer.sql, mask })}`;
      put(rowsKey, { kind: "rows", runs: parts.runs, batches, charge });
      put(`h:${key}`, {
        kind: "header",
        runs: parts.runs,
        header,
        charge: headerCharge,
      });
      // The header's put can evict the rows: both are needed to replay.
      return entries.has(rowsKey) && entries.has(`h:${key}`);
    },
    /** Forgets a request's header: its SQL no longer holds. */
    delete(key: string) {
      drop(`h:${key}`);
    },
    /** Frees every entry filled under runs other than these. */
    dropOtherRuns(runs: string) {
      latestRuns = runs;
      for (const [key, entry] of [...entries])
        if (entry.runs !== runs) drop(key);
    },
    /** The runs of the newest answer kept, or of the last publish seen. */
    get runs() {
      return latestRuns;
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return held;
    },
  };
}

type AnswerStore = {
  keep(
    key: string,
    kept: KeptHeader,
    parts: Parameters<typeof keptRowsKey>[0],
    rows: AnswerRow[][],
  ): void;
  delete(key: string): void;
};
type Masks = { mask(rows: AnswerRow[]): AnswerRow[] };

/** Keeps an answer across a restart, its rows masked for its mask set. */
export function persistAnswer(
  store: AnswerStore,
  key: string,
  header: KeptHeader,
  batches: AnswerRow[][],
  parts: Parameters<typeof keptRowsKey>[0],
  masking: Masks | null,
): void {
  const { sql, columns, queryColumns, fields, has_more, timings } = header;
  store.keep(
    key,
    { sql, columns, queryColumns, fields, has_more, timings },
    parts,
    masking === null ? batches : batches.map((rows) => masking.mask(rows)),
  );
}

/**
 * What a check of held SQL does with the answer that ran it: persists it when
 * anfra still compiles that SQL, and drops it otherwise. Made here, not in the
 * query, so a waiting check holds these values alone and none of the query's
 * rows: they are read from memory once the check ends.
 */
export function settleAnswer(options: {
  answers: QueryAnswerCache;
  store: AnswerStore | undefined;
  key: string | null;
  /** Absent when the answer may not outlive the process. */
  parts: Parameters<typeof keptRowsKey>[0] | undefined;
  masking: Masks | null;
}): (same: boolean) => void {
  const { answers, store, key, parts, masking } = options;
  return (same) => {
    if (key === null) return;
    if (!same) {
      answers.delete(key);
      store?.delete(key);
      return;
    }
    // An older generation's answer serves nobody, and its write could prune
    // the answers of the one in force.
    if (store === undefined || parts === undefined) return;
    if (answers.runs !== parts.runs) return;
    const header = answers.header(key);
    const batches = answers.rows(parts);
    if (header?.sql === parts.sql && batches !== undefined)
      persistAnswer(store, key, header, batches, parts, masking);
  };
}
