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
  /**
   * The number whose rows a query lists: its metric, the part listed and its
   * filters. Kept in the row's `after` column as rows_behind, because a
   * query's hash does not tell an admin whose rows were listed. A filter on a
   * field with a policy tag keeps its name and leaves its values out.
   */
  rowsBehind?: {
    metric: string;
    part: string;
    filters: readonly {
      field: string;
      operator: string;
      /** Absent for a tagged field. */
      values?: readonly string[];
      /** How many values it had, when some are left out. */
      count?: number;
    }[];
  };
  /**
   * The secrets an answer held, by their positions in catalog/secrets.json at
   * this commit, never a name. Kept in the row's `after` column as {commit,
   * secrets}, and taken with the two SECRET_ACTIONS alone.
   */
  secrets?: { commit: string; positions: readonly number[] };
  /**
   * What a person confirmed when they asked for a run: the planned time it takes
   * the place of, the rolled back run it publishes over, or both. Kept in the
   * row's `after` column as confirmed.
   */
  confirmed?: { replaces?: string; rollback_run?: string };
  /**
   * What an action's own policy was asked about: its name, the typed fields and
   * the row's columns. Kept in the row's `after` column as submitted. Names
   * alone, since a value or an address does not belong in the log.
   */
  submitted?: {
    policy: string;
    fields: readonly string[];
    row: readonly string[];
    /** The running totals, only where the action has one. */
    totals?: readonly string[];
  };
  /**
   * The columns of the row that were read to leave with an action's send. Kept in the
   * row's `after` column as from_row. Names alone: a value is in no audit row.
   */
  fromRow?: readonly string[];
  /**
   * Whoever pressed was shown that the row is not in the data yet, so no name was known.
   * Kept in the row's `after` column as row_not_in_data.
   */
  rowNotInData?: true;
  /**
   * The send this press goes on from, and the first one of that chain. Kept in the
   * row's `after` column as continues.
   */
  continues?: { send: string; first: string };
  /**
   * What a person lets one connected assistant do, by app, before and after they
   * changed it; an app that is not there is Off. Kept in the row's `after` column as
   * assistant_choices.
   */
  assistantChoices?: {
    client: string;
    before: Readonly<Record<string, string>>;
    after: Readonly<Record<string, string>>;
  };
  /**
   * The project's tool an assistant called, the level its file gives and, where it was
   * refused, which of the four answers said no. Kept in the row's `after` column as
   * assistant_tool.
   */
  assistantTool?: { level: string | null; refused_by?: string };
  /**
   * What a person's assistant asked them for: the action, the client that asked and the
   * door it came through, the level its file gave, which of the four answers said no and
   * the send it became. Kept in the row's `after` column as assistant_request. No value
   * that was typed is in it.
   */
  assistantRequest?: {
    action: string;
    client: string;
    door: string;
    level: string | null;
    refused_by?: string;
    send?: string;
  };
};
const SECRET_ACTIONS = ["list_secrets", "read_secret_hints"];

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

/** Rows in one batched insert at most: 24 parameters each, under Postgres's 65,535. */
export const BATCHED_AUDIT_ROWS = 1000;

/**
 * One page read's audit log. The rows its queries record in one turn of the
 * event loop go to Postgres in one insert, so a page whose queries finish
 * together makes one round trip for them instead of one per row. Each turn's
 * insert starts at once: none waits behind an insert already in flight, so
 * inserts run side by side as single rows would. There is no timer: a lone
 * row is written at once. Each caller's rows stay together and in order, and
 * each caller's promise settles when the insert holding its rows commits.
 * Once an insert fails, every caller in it is refused, and so is every row
 * recorded after it: the read answers nothing more.
 */
export function batchedAuditLog(audit: AuditLog): AuditLog & {
  /** Why an insert of this log failed, once one has; the read is then refused. */
  failure(): AuditUnavailable | undefined;
} {
  type Batch = {
    events: AuditEvent[];
    done: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  };
  let gathering: Batch | undefined;
  let failed: AuditUnavailable | undefined;
  const flush = async (batch: Batch) => {
    if (failed !== undefined) {
      batch.reject(failed);
      return;
    }
    try {
      await recordEach(audit, batch.events);
      batch.resolve();
    } catch (error) {
      failed ??=
        error instanceof AuditUnavailable
          ? error
          : new AuditUnavailable({ cause: error });
      batch.reject(failed);
    }
  };
  const open = (): Batch => {
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    // Seen by whoever waits on it; never an unhandled rejection.
    promise.catch(() => undefined);
    const batch: Batch = {
      events: [],
      done: promise,
      resolve: () => {
        resolve(undefined);
      },
      reject,
    };
    // The rows recorded in this turn of the event loop join it.
    queueMicrotask(() => {
      if (gathering === batch) gathering = undefined;
      void flush(batch);
    });
    return batch;
  };
  const enqueue = (events: readonly AuditEvent[]): Promise<void> => {
    if (failed !== undefined) return Promise.reject(failed);
    if (events.length === 0) return Promise.resolve();
    const batch =
      gathering !== undefined &&
      gathering.events.length + events.length <= BATCHED_AUDIT_ROWS
        ? gathering
        : (gathering = open());
    batch.events.push(...events);
    return batch.done;
  };
  return {
    record: (event) => enqueue([event]),
    recordAll: (events) => enqueue(events),
    failure: () => failed,
  };
}

// No RETURNING: audit_writer may insert and nothing else, so it cannot read
// back the row it wrote.
const COLUMNS = `insert into audit_event (principal_kind, principal_id, via, client_id,
  session_id, request_id, action, resource_kind, resource_id, decision, reason,
  dataset, metrics, aql_hash, sql_hash, rows, bytes, duration_ms, status, error, roles, preview_actor_id, after, prefetch_id)
  values `;
const WIDTH = 24;
/** One insert of `count` rows, each row's 24 values in column order. */
const insertOf = (count: number) =>
  COLUMNS +
  Array.from(
    { length: count },
    (_, row) =>
      `(${Array.from({ length: WIDTH }, (_, column) => `$${String(row * WIDTH + column + 1)}`).join(", ")})`,
  ).join(", ");
const INSERT = insertOf(1);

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
  const log: AuditLog = {
    async recordAll(events) {
      if (events.length === 0) return;
      // The access path records an impersonated read one row at a time.
      if (events.some(({ principal }) => principal.impersonation)) {
        for (const event of events) await log.record(event);
        return;
      }
      await auditPool
        .query(insertOf(events.length), events.flatMap(valuesOf))
        .catch((cause: unknown) => {
          throw new AuditUnavailable({ cause });
        });
    },
    async record(event) {
      const { principal } = event;
      if (principal.impersonation) {
        // No such answer reaches someone viewing as another person, and this
        // path has no place for the positions.
        if (event.secrets !== undefined)
          throw new Error("An impersonated read cannot hold secrets");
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
      await auditPool.query(INSERT, valuesOf(event)).catch((cause: unknown) => {
        throw new AuditUnavailable({ cause });
      });
    },
  };
  return log;
}

/**
 * What a row keeps in `after`: the tags a query read and the number whose rows
 * it lists, the positions of the secrets an answer held, or what a start of a
 * run confirmed, what an action's own policy was asked about, the columns of the
 * row that leave with its send, that its row was not in the data yet, the send it
 * goes on from, what a person lets an assistant do, the tool an assistant called, or
 * what it asked its person for.
 */
function after({
  action,
  masking,
  rowsBehind,
  secrets,
  confirmed,
  submitted,
  fromRow,
  rowNotInData,
  continues,
  assistantChoices,
  assistantTool,
  assistantRequest,
}: AuditEvent): string | null {
  if (secrets !== undefined) {
    if (!SECRET_ACTIONS.includes(action))
      throw new Error("Only a read of secrets records their positions");
    return JSON.stringify({
      commit: secrets.commit,
      secrets: secrets.positions,
    });
  }
  if (confirmed !== undefined) return JSON.stringify({ confirmed });
  return masking === undefined &&
    rowsBehind === undefined &&
    submitted === undefined &&
    fromRow === undefined &&
    rowNotInData === undefined &&
    continues === undefined &&
    assistantChoices === undefined &&
    assistantTool === undefined &&
    assistantRequest === undefined
    ? null
    : JSON.stringify(
        {
          ...(submitted && {
            submitted: {
              policy: submitted.policy,
              fields: submitted.fields,
              row: submitted.row,
              ...(submitted.totals && { totals: submitted.totals }),
            },
          }),
          ...(masking && {
            unmasked: masking.unmasked,
            masked: masking.masked,
          }),
          ...(rowsBehind && { rows_behind: rowsBehind }),
          ...(fromRow && { from_row: fromRow }),
          ...(rowNotInData && { row_not_in_data: true }),
          ...(continues && {
            continues: { send: continues.send, first: continues.first },
          }),
          ...(assistantChoices && {
            assistant_choices: {
              client: assistantChoices.client,
              before: assistantChoices.before,
              after: assistantChoices.after,
            },
          }),
          ...(assistantTool && {
            assistant_tool: {
              level: assistantTool.level,
              ...(assistantTool.refused_by && {
                refused_by: assistantTool.refused_by,
              }),
            },
          }),
          ...(assistantRequest && { assistant_request: assistantRequest }),
        },
        // One value that holds a credential is hashed, not the whole object.
        (_key, value: unknown) =>
          typeof value === "string" ? auditValue(value) : value,
      );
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
    event.reason ?? (principal.prefetch ? "prefetch" : null),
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
    after(event),
    principal.prefetch?.id ?? null,
  ].map(auditValue);
}
