import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Logger } from "../log.js";
import {
  keptRowsKey,
  type AnswerRow,
  type KeptHeader,
} from "./query-answers.js";

// Kept answers in Postgres, so the api after a restart or a deploy, and a
// second api process, replays what one of them read while the same
// generation is served, instead of asking the warehouse again
// (docs/specs/2026-12-02-compile-each-query-once.md, "Kept across a
// restart"). Memory keeps rows unmasked and masks them for each reader; this
// store keeps them already masked for one mask set, and only for a mask set
// that unmasks no tag, so no tagged value is at rest in the clear here. Each
// row carries a MAC under a key derived from the masking key, so a writer of
// the table without AUTH_SECRET cannot plant rows a reader would be sent
// unmasked. A row is never trusted with what runs or who may read: every
// request is still
// decided, audited, proved on the kept SQL and its masking decided before a
// row is found, and rows are found only by the SQL the reader proved and its
// mask set.

/** Rows of one answer larger than this are not kept here. */
export const STORED_ANSWER_BYTES = 4 * 1024 * 1024;
/** All kept answers together; the least recently used go first. */
export const STORED_ANSWERS_BYTES = 256 * 1024 * 1024;
/** A row is never served after this long: its UTC day has passed. */
const STORED_ANSWER_HOURS = 24;
/** used_at is written at most this often for one row. */
const TOUCH_MS = 60 * 60_000;
/** One prune per this many writes. */
const PRUNE_EVERY = 50;
/** A key this process dropped is not read back from Postgres for a while. */
const DROPPED_MS = 60_000;
/** Writes waiting at most; past this an answer is not kept here. */
const PENDING_WRITES = 32;

/**
 * The version of the rules that mask a row. Kept rows are masked once and
 * outlive the process, so add one whenever code that decides or applies a mask
 * (query-masking.ts, masked-plan.ts, filtered-metrics.ts) masks more than
 * before: rows masked by older rules are then never found.
 */
export const MASKING_RULES = 2;

/** What finds one mask set's rows: keptRowsKey's parts. */
export type StoredRowsParts = Parameters<typeof keptRowsKey>[0];

const cell = z.union([z.string(), z.boolean(), z.null()]);
const header = z.object({
  sql: z.string(),
  columns: z.array(
    z.object({
      name: z.string(),
      type: z.enum(["number", "string", "date", "timestamp", "boolean"]),
    }),
  ),
  queryColumns: z.array(z.record(z.string(), z.unknown())),
  fields: z.array(z.string()),
  has_more: z.boolean(),
  timings: z.record(z.string(), z.unknown()),
});

/**
 * The key a row's MAC is made under: expanded from the masking key by HKDF,
 * never an HMAC of it over a value, which a sha256 mask shows readers.
 */
function macKeyOf(key: Buffer): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      key,
      Buffer.alloc(0),
      "metrics-book kept answer mac",
      32,
    ),
  );
}

/** The masking key's fingerprint: rows masked under another key never match. */
export function maskKeyId(key: Buffer | undefined): string {
  return key === undefined
    ? "none"
    : createHash("sha256")
        .update("metrics-book kept answer mask key\0")
        .update(key)
        .digest("hex")
        .slice(0, 32);
}

/**
 * A Postgres error's SQLSTATE, or null for any other error, read by shape.
 * A Postgres error can quote the failing row: only its code is logged.
 */
function sqlState(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("severity" in error))
    return null;
  const code: unknown = "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code) ? code : null;
}

export type KeptAnswerStore = ReturnType<typeof keptAnswerStore>;

export function keptAnswerStore(options: {
  pool: pg.Pool;
  /** The compiler stamp (anfra's version, engine and week start), or null if unread. */
  compiler: () => Promise<string | null>;
  maskingKey: Buffer | undefined;
  logger: Logger;
  now?: () => number;
  /** For tests: the byte bound of all rows together. */
  totalBytes?: number;
  /** For tests: the masking rules of another release. */
  maskingRules?: number;
}) {
  const { pool, compiler, logger } = options;
  const now = options.now ?? Date.now;
  const totalBytes = options.totalBytes ?? STORED_ANSWERS_BYTES;
  const masked = `${maskKeyId(options.maskingKey)}|${String(options.maskingRules ?? MASKING_RULES)}`;
  // Without a masking key nothing is kept or read here: no row could be MACed.
  const macKey =
    options.maskingKey === undefined ? undefined : macKeyOf(options.maskingKey);
  const macOf = (
    kind: "header" | "rows",
    key: string,
    compiler: string,
    runs: string,
    body: string,
  ) =>
    macKey === undefined
      ? ""
      : createHmac("sha256", macKey)
          .update(JSON.stringify([kind, key, compiler, runs, body]))
          .digest("hex");
  const dropped = new Map<string, number>();
  let writes = 0;
  let pending = 0;
  // Writes run one at a time, after the answer is sent: a page's queries
  // never hold more than one connection here between them.
  let queue: Promise<void> = Promise.resolve();
  const failed = (operation: string) => (error: unknown) => {
    logger.warn("kept answer store unavailable", {
      operation,
      code: sqlState(error),
    });
  };
  // A row that does not read as written is a miss, and is deleted.
  const unreadable = (kind: "header" | "rows", key: string) => {
    logger.warn("kept answer store unreadable row", { kind });
    void pool
      .query("delete from kept_answer where kind = $1 and key = $2", [
        kind,
        key,
      ])
      .catch(failed("delete"));
  };
  const rowsKey = (parts: StoredRowsParts) =>
    keptRowsKey({ ...parts, mask: `${parts.mask}|${masked}` });
  const read = async (
    kind: "header" | "rows",
    key: string,
  ): Promise<unknown> => {
    if (macKey === undefined) return undefined;
    const until = dropped.get(key);
    if (until !== undefined) {
      if (until > now()) return undefined;
      dropped.delete(key);
    }
    const stamp = await compiler();
    if (stamp === null) return undefined;
    try {
      const { rows } = await pool.query<{
        body: string;
        mac: string;
        runs: string;
        touch: boolean;
      }>(
        `select body, mac, runs, used_at < clock_timestamp() - make_interval(secs => $4) as touch
           from kept_answer
          where kind = $1 and key = $2 and compiler = $3
            and created_at > clock_timestamp() - make_interval(hours => $5)`,
        [kind, key, stamp, TOUCH_MS / 1000, STORED_ANSWER_HOURS],
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      const expected = Buffer.from(
        macOf(kind, key, stamp, row.runs, row.body),
        "hex",
      );
      const given = Buffer.from(row.mac, "hex");
      if (
        given.length !== expected.length ||
        !timingSafeEqual(given, expected)
      ) {
        unreadable(kind, key);
        return undefined;
      }
      if (row.touch)
        void pool
          .query(
            "update kept_answer set used_at = clock_timestamp() where kind = $1 and key = $2 and compiler = $3",
            [kind, key, stamp],
          )
          .catch(failed("touch"));
      return JSON.parse(row.body) as unknown;
    } catch (error) {
      failed("read")(error);
      return undefined;
    }
  };
  // A row that does not read as what was written is a miss, and is deleted.
  const prune = (runs: string) =>
    pool.query(
      `delete from kept_answer
        where created_at <= clock_timestamp() - make_interval(hours => $1)
           or runs <> $2
           or (kind, key, compiler) in (
                select kind, key, compiler from (
                  select kind, key, compiler,
                         sum(bytes) over (order by used_at desc, kind, key, compiler) as held
                    from kept_answer) ranked
                 where held > $3)`,
      [STORED_ANSWER_HOURS, runs, totalBytes],
    );
  const write = async (
    key: string,
    kept: KeptHeader,
    parts: StoredRowsParts,
    rows: AnswerRow[][],
    compiled: Promise<string | null>,
  ) => {
    const stamp = await compiled;
    if (stamp === null || macKey === undefined) return;
    const body = JSON.stringify(rows);
    const bytes = Buffer.byteLength(body);
    if (bytes > STORED_ANSWER_BYTES) return;
    const head = JSON.stringify(kept);
    const found = rowsKey(parts);
    await pool.query(
      `insert into kept_answer (kind, key, compiler, runs, body, mac, bytes)
       values ('rows', $1, $3, $4, $5, $6, $7), ('header', $2, $3, $4, $8, $9, $10)
       on conflict (kind, key, compiler) do nothing`,
      [
        found,
        key,
        stamp,
        parts.runs,
        body,
        macOf("rows", found, stamp, parts.runs, body),
        bytes,
        head,
        macOf("header", key, stamp, parts.runs, head),
        Buffer.byteLength(head),
      ],
    );
    writes += 1;
    if (writes % PRUNE_EVERY === 0) await prune(parts.runs);
  };
  return {
    /** False without a masking key: nothing is kept or read. */
    enabled: macKey !== undefined,
    /** The header kept for a request's key under the compiler in use. */
    async header(key: string): Promise<KeptHeader | undefined> {
      const body = await read("header", key);
      if (body === undefined) return undefined;
      const parsed = header.safeParse(body);
      if (parsed.success) return parsed.data as KeptHeader;
      unreadable("header", key);
      return undefined;
    },
    /**
     * The rows kept for a proved SQL and a reader's mask set, already masked
     * for that mask set: sent as they are, never masked again.
     */
    async rows(parts: StoredRowsParts): Promise<AnswerRow[][] | undefined> {
      const key = rowsKey(parts);
      const body = await read("rows", key);
      if (body === undefined) return undefined;
      if (
        !Array.isArray(body) ||
        !body.every(
          (batch) =>
            Array.isArray(batch) &&
            batch.every(
              (row) =>
                Array.isArray(row) &&
                row.every((value) => cell.safeParse(value).success),
            ),
        )
      ) {
        unreadable("rows", key);
        return undefined;
      }
      return body as AnswerRow[][];
    },
    /**
     * Keeps an answer for later processes: its header under the request's
     * key, its rows, masked for `parts.mask`, under the proved SQL and that
     * mask set. Written after the answer, never on its way.
     */
    keep(
      key: string,
      kept: KeptHeader,
      parts: StoredRowsParts,
      rows: AnswerRow[][],
    ) {
      // A key deleted here stays unread from Postgres for its minute: its
      // delete may still wait in the queue, and memory holds the new answer.
      if (macKey === undefined || pending >= PENDING_WRITES) return;
      // The stamp the answer was compiled under, read now, not at write time:
      // a stamp that changes while the write waits never labels this SQL.
      const compiled = compiler();
      pending += 1;
      queue = queue
        .then(() => write(key, kept, parts, rows, compiled))
        .catch(failed("write"))
        .finally(() => {
          pending -= 1;
        });
    },
    /** Forgets a request's header: its SQL no longer holds. */
    delete(key: string) {
      if (dropped.size >= 1024)
        for (const [held, until] of dropped)
          if (until <= now()) dropped.delete(held);
      dropped.set(key, now() + DROPPED_MS);
      // After the writes queued before it, so none puts the header back.
      queue = queue
        .then(async () => {
          await pool.query(
            "delete from kept_answer where kind = 'header' and key = $1",
            [key],
          );
        })
        .catch(failed("delete"));
    },
    /**
     * Waits for the writes started so far, or for `atMostMs` when given: a
     * stalled Postgres never holds a shutdown.
     */
    async flush(atMostMs?: number): Promise<void> {
      if (atMostMs === undefined) return queue;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, atMostMs);
      });
      await Promise.race([queue, late]);
      clearTimeout(timer);
    },
  };
}
