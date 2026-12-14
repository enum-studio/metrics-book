import pg, { type Pool } from "pg";

export interface QueryEvidence {
  record(input: { request_id: string; sql: string }): Promise<void>;
}

export class QueryEvidenceUnavailable extends Error {
  constructor(
    readonly code:
      | "query_evidence_unavailable"
      | "query_evidence_too_large" = "query_evidence_unavailable",
  ) {
    super(code);
    this.name = "QueryEvidenceUnavailable";
  }
}

const INSERT =
  "insert into query_execution (request_id, sql, git_sha) values ($1, $2, $3)";
const INSERT_ALL =
  "insert into query_execution (request_id, sql, git_sha) select request_id, sql, $3 from unnest($1::uuid[], $2::text[]) as row(request_id, sql)";

/** Rows in one insert at most, and their SQL's bytes: 32 plans at the 256 KiB bound. */
export const EVIDENCE_BATCH_ROWS = 64;
export const EVIDENCE_BATCH_BYTES = 8 * 1024 * 1024;

type Waiting = {
  request_id: string;
  sql: string;
  bytes: number;
  resolve: () => void;
  reject: (error: unknown) => void;
};

/**
 * Records each query's compiled SQL before its rows are passed on. The rows
 * recorded while an insert is in flight wait and go in the next insert
 * together, so a page of many queries makes a few round trips instead of one
 * per query; a lone row is written at once, with no timer. Each caller's
 * promise settles when the insert holding its row commits. An insert that
 * fails is tried again one row at a time, so each caller is refused for its
 * own row alone, exactly as an insert of that row by itself would be.
 */
export function createQueryEvidence(pool: Pool, gitSha: string): QueryEvidence {
  const insertOne = async (request_id: string, sql: string) => {
    try {
      await pool.query(INSERT, [request_id, sql, gitSha]);
    } catch (error) {
      // Postgres errors can include the failing row, including compiled SQL.
      // Keep only the named constraint's safe code, never the original cause.
      throw new QueryEvidenceUnavailable(
        error instanceof pg.DatabaseError &&
          error.code === "23514" &&
          error.constraint === "query_execution_sql_bytes_check"
          ? "query_evidence_too_large"
          : "query_evidence_unavailable",
      );
    }
  };
  const queued: Waiting[] = [];
  let flying = false;
  // The oldest rows, as many as one insert holds; always at least one.
  const take = () => {
    const batch: Waiting[] = [];
    let bytes = 0;
    for (let next = queued[0]; next !== undefined; next = queued[0]) {
      if (
        batch.length > 0 &&
        (batch.length === EVIDENCE_BATCH_ROWS ||
          bytes + next.bytes > EVIDENCE_BATCH_BYTES)
      )
        break;
      batch.push(next);
      bytes += next.bytes;
      queued.shift();
    }
    return batch;
  };
  const write = async (batch: Waiting[]) => {
    if (batch.length > 1) {
      try {
        await pool.query(INSERT_ALL, [
          batch.map((row) => row.request_id),
          batch.map((row) => row.sql),
          gitSha,
        ]);
        for (const row of batch) row.resolve();
        return;
      } catch {
        // One bad row fails the statement: each goes again alone below,
        // so only that row's caller is refused.
      }
    }
    await Promise.all(
      batch.map((row) =>
        insertOne(row.request_id, row.sql).then(row.resolve, row.reject),
      ),
    );
  };
  const flush = async () => {
    for (let batch = take(); batch.length > 0; batch = take())
      await write(batch);
    flying = false;
  };
  return {
    record({ request_id, sql }) {
      const { promise, resolve, reject } = Promise.withResolvers<undefined>();
      queued.push({
        request_id,
        sql,
        bytes: Buffer.byteLength(sql),
        resolve: () => {
          resolve(undefined);
        },
        reject,
      });
      if (!flying) {
        flying = true;
        // Rows recorded in this turn of the event loop join the first insert.
        queueMicrotask(() => void flush());
      }
      return promise;
    },
  };
}
