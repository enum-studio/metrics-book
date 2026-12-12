import { sha256 } from "../services/audit-name.js";
import type { Pool } from "pg";
import type { Principal } from "../access/principal.js";

/** The audit row could not be written. Nothing is answered that is not on record. */
export class AuditUnavailable extends Error {
  constructor(options: { cause: unknown }) {
    super("the audit log could not be written", options);
    this.name = "AuditUnavailable";
  }
}

/**
 * One decision, or what an allowed request did. A request writes its decision
 * before anfra is called and its result after, both under one requestId.
 */
export type AuditEvent = {
  principal: Principal;
  requestId: string;
  action: string;
  resource: { kind: string; id: string };
  decision: "allow" | "deny";
  reason?: string;
  dataset?: string;
  metrics?: string[];
  aqlHash?: string;
  sqlHash?: string;
  rows?: number;
  bytes?: number;
  durationMs?: number;
  status?: string;
  error?: string;
  /**
   * The policy tags this data request saw in the clear and the ones it saw
   * masked. Kept in the row's `after` column as {unmasked, masked}.
   */
  masking?: { unmasked: readonly string[]; masked: readonly string[] };
};

export interface AuditLog {
  record(event: AuditEvent): Promise<void>;
  /**
   * Writes several rows of one request in one statement: all of them or none,
   * in the order given. A log without it writes them one by one.
   */
  recordAll?(events: readonly AuditEvent[]): Promise<void>;
}

/** Writes events with one statement where the log can, else one at a time. */
export async function recordEach(
  audit: AuditLog,
  events: readonly AuditEvent[],
): Promise<void> {
  if (audit.recordAll) return audit.recordAll(events);
  for (const event of events) await audit.record(event);
}

/**
 * One query's audit log. Its first row is written together with `leading`,
 * in one statement, so a query that records two rows before anfra makes one
 * round trip. `begin` starts a row's write without waiting for it, so the
 * reads that come next run while it is written; every later row, and
 * `written`, wait for it, so rows keep their order and a caller that needs
 * the row committed (before anfra) waits on `written`. A write that fails
 * fails every later row and `written`. `flush` writes `leading` alone when
 * the query ends before any other row.
 */
export type QueryLog = AuditLog & {
  begin(event: AuditEvent): void;
  written(): Promise<void>;
  flush(): Promise<void>;
};
export function withLeading(
  audit: AuditLog,
  leading: AuditEvent | undefined,
): QueryLog {
  let pending = leading;
  let begun = Promise.resolve();
  const write = (event: AuditEvent) => {
    if (pending === undefined) return audit.record(event);
    const first = pending;
    pending = undefined;
    return recordEach(audit, [first, event]);
  };
  return {
    async record(event) {
      await begun;
      await write(event);
    },
    begin(event) {
      begun = begun.then(() => write(event));
      // Seen by whoever waits on it; never an unhandled rejection.
      begun.catch(() => undefined);
    },
    written: () => begun,
    async flush() {
      await begun;
      if (pending === undefined) return;
      const first = pending;
      pending = undefined;
      await audit.record(first);
    },
  };
}

// No RETURNING: audit_writer may insert and nothing else, so it cannot read
// back the row it wrote.
const COLUMNS = `insert into audit_event (principal_kind, principal_id, via, client_id,
  session_id, request_id, action, resource_kind, resource_id, decision, reason,
  dataset, metrics, aql_hash, sql_hash, rows, bytes, duration_ms, status, error, roles, preview_actor_id, after, at)
  values `;
/** Each row's values; the last is how long, in microseconds, it waited to be written. */
const WIDTH = 24;
/**
 * One insert of `count` rows, each row's values in column order. A row's
 * `at` is Postgres's clock less the time the row waited in the batch, so it
 * is when the row was recorded, on the same clock as every other row. An
 * insert that first opens a connection is stamped once it has signed in;
 * the api opens its audit connections at start.
 */
const insertOf = (count: number) =>
  COLUMNS +
  Array.from({ length: count }, (_, row) => {
    const at = (column: number) => `$${String(row * WIDTH + column + 1)}`;
    return `(${Array.from({ length: WIDTH - 1 }, (_, column) => at(column)).join(", ")}, now() - ${at(WIDTH - 1)}::bigint * interval '1 microsecond')`;
  }).join(", ");
/**
 * The most rows one insert carries: Postgres takes at most 65,535 values
 * in a statement.
 */
const BATCH_ROWS = 2000;

/** One caller's rows, written together, in order, or not at all. */
type Waiting = {
  rows: unknown[][];
  recorded: number;
  done: (error?: AuditUnavailable) => void;
};

/**
 * True when Postgres answered the statement with an error, so it rolled back
 * and wrote nothing; false for a lost connection, a timeout or a failed
 * commit, which may have committed. Only the server's error message carries
 * a severity and a five-character SQLSTATE: a socket error (EPIPE,
 * ECONNRESET) or the driver's own timeout has no severity.
 */
function refusedByPostgres(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const { code, severity } = cause as { code?: unknown; severity?: unknown };
  return (
    typeof severity === "string" &&
    typeof code === "string" &&
    /^[0-9A-Z]{5}$/.test(code) &&
    !["08", "40", "53", "57", "58", "XX"].includes(code.slice(0, 2))
  );
}

/**
 * The most inserts a refused insert's rows get written again in: halves of
 * it, so one bad caller among k costs about 2·log2(k) inserts. Callers not
 * written by then are refused.
 */
const RETRY_INSERTS = 32;

/**
 * The most a row's `at` goes back for the time it waited: past it, the row
 * keeps the time it was written. Usage rollups settle rows two minutes old.
 */
const MAX_WAIT_US = 60_000_000;

/**
 * Writes rows through `pool` as they are recorded, one insert per connection
 * the pool may open: a row is written as soon as a connection is free, and
 * the rows recorded while every connection is writing go together in the
 * next insert, so under load one commit carries many readers' rows and a
 * lone row never waits. A slow insert holds only its own connection. Every
 * caller waits for the commit that holds its own rows. Rows keep the order they were recorded in. When Postgres refuses an
 * insert of several callers' rows, they are written again in halves, in
 * order, so one caller's bad row refuses only that caller; when the
 * connection or the commit fails, every caller in the insert is refused.
 */
function batchedInsert(pool: Pool): (rows: unknown[][]) => Promise<void> {
  const waiting: Waiting[] = [];
  // pg's own default when a pool names no size.
  const { max } = (pool as { options?: { max?: number } }).options ?? {};
  const lanes = Math.max(1, max ?? 10);
  let writing = 0;
  let scheduled = false;
  const insert = async (batch: readonly Waiting[]) => {
    const now = performance.now();
    const rows = batch.flatMap(({ rows: each, recorded }) =>
      each.map((values) => [
        ...values,
        String(
          Math.min(
            MAX_WAIT_US,
            Math.max(0, Math.round((now - recorded) * 1000)),
          ),
        ),
      ]),
    );
    await pool.query(insertOf(rows.length), rows.flat());
  };
  // Writes a refused insert's callers again, in order, in halves: a half
  // Postgres takes is done, a refused half is split again, down to the one
  // caller whose rows Postgres refuses.
  const halves = async (
    batch: readonly Waiting[],
    budget: { left: number },
  ): Promise<void> => {
    const middle = Math.ceil(batch.length / 2);
    for (const half of [batch.slice(0, middle), batch.slice(middle)]) {
      if (half.length === 0) continue;
      if (budget.left <= 0) {
        for (const each of half)
          each.done(
            new AuditUnavailable({
              cause: new Error("an earlier row in its insert was refused"),
            }),
          );
        continue;
      }
      budget.left -= 1;
      try {
        await insert(half);
        for (const each of half) each.done();
      } catch (cause) {
        if (half.length === 1 || !refusedByPostgres(cause))
          for (const each of half) each.done(new AuditUnavailable({ cause }));
        else await halves(half, budget);
      }
    }
  };
  const write = async () => {
    scheduled = false;
    if (writing >= lanes || waiting.length === 0) return;
    writing += 1;
    const batch: Waiting[] = [];
    let count = 0;
    for (
      let next = waiting[0];
      next !== undefined &&
      (batch.length === 0 || count + next.rows.length <= BATCH_ROWS);
      next = waiting[0]
    ) {
      batch.push(next);
      count += next.rows.length;
      waiting.shift();
    }
    // More rows than one insert takes start on the next free connection.
    if (waiting.length > 0 && writing < lanes) void write();
    try {
      await insert(batch);
      for (const each of batch) each.done();
    } catch (cause) {
      if (batch.length === 1 || !refusedByPostgres(cause))
        for (const each of batch) each.done(new AuditUnavailable({ cause }));
      else await halves(batch, { left: RETRY_INSERTS });
    } finally {
      writing -= 1;
      if (waiting.length > 0) void write();
    }
  };
  return (rows) =>
    new Promise<void>((resolve, reject) => {
      waiting.push({
        rows,
        recorded: performance.now(),
        done: (error) => {
          if (error === undefined) resolve();
          else reject(error);
        },
      });
      // The rows recorded before the current code yields go together; when
      // every connection is writing, the first to end takes the next ones.
      // A microtask, not a timer: nothing waits on a clock, fake or real.
      if (writing < lanes && !scheduled) {
        scheduled = true;
        queueMicrotask(() => void write());
      }
    });
}

// Any adapter can receive a repeated download credential, including inside a resource name.
function auditValue(value: unknown): unknown {
  if (typeof value === "string" && value.includes("mb_dl_"))
    return sha256(value);
  return Array.isArray(value) ? value.map(auditValue) : value;
}

/**
 * Writes audit_event through a pool connected as audit_writer, which may
 * insert and do nothing else. No other pool in the api inserts here.
 */
export function createAuditLog(auditPool: Pool, accessPool: Pool): AuditLog {
  const write = batchedInsert(auditPool);
  const log: AuditLog = {
    async recordAll(events) {
      if (events.length === 0) return;
      // The access path records an impersonated read one row at a time.
      if (events.some(({ principal }) => principal.impersonation)) {
        for (const event of events) await log.record(event);
        return;
      }
      await write(events.map(valuesOf));
    },
    async record(event) {
      const { principal } = event;
      if (principal.impersonation) {
        if (principal.connection?.kind !== "session")
          throw new AuditUnavailable({
            cause: new Error("Impersonation requires the access audit path"),
          });
        await accessPool
          .query("select impersonation_record($1,$2,$3)", [
            principal.connection.id,
            event.requestId,
            JSON.stringify(
              {
                action: event.action,
                resource_kind: event.resource.kind,
                resource_id: event.resource.id,
                decision: event.decision,
                status: event.status,
                reason: event.reason,
                dataset: event.dataset,
                metrics: event.metrics,
                aql_hash: event.aqlHash,
                sql_hash: event.sqlHash,
                rows: event.rows,
                bytes: event.bytes,
                duration_ms: event.durationMs,
                error: event.error,
                masking: event.masking && {
                  unmasked: event.masking.unmasked,
                  masked: event.masking.masked,
                },
              },
              (_key, value: unknown) => auditValue(value),
            ),
          ])
          .catch((cause: unknown) => {
            throw new AuditUnavailable({ cause });
          });
        return;
      }
      await write([valuesOf(event)]);
    },
  };
  return log;
}

/** One row's values, in the insert's column order. */
function valuesOf(event: AuditEvent): unknown[] {
  const { principal } = event;
  return [
    principal.kind,
    principal.id,
    principal.via,
    principal.client_id,
    principal.sid ?? null,
    principal.alert_test?.request_id ?? event.requestId,
    event.action,
    event.resource.kind,
    event.resource.id,
    event.decision,
    event.reason ?? null,
    event.dataset ?? null,
    event.metrics ?? null,
    event.aqlHash ?? null,
    event.sqlHash ?? null,
    event.rows ?? null,
    event.bytes ?? null,
    event.durationMs ?? null,
    event.status ?? null,
    event.error ?? null,
    principal.roles,
    principal.alert_test?.actor.id ?? null,
    event.masking
      ? JSON.stringify({
          unmasked: event.masking.unmasked,
          masked: event.masking.masked,
        })
      : null,
  ].map(auditValue);
}
