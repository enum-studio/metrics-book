import pg from "pg";
import { z } from "zod";
import type { DeadlinedPool } from "../services/deadlined-pool.js";
import { createLogger, type Logger } from "../log.js";
import type { Connection, Principal } from "../access/principal.js";
import { setTimeout } from "node:timers/promises";

export type SyncBinding = {
  repository: string;
  branch: string;
  git_sha: string;
  definition_digest: string;
  ownership_digest: string;
};
export type SyncAdmission = {
  request_id: string;
  sync_name: string;
  source_run_id: string;
  invocation_run_id: string;
  definition_digest: string;
  ordinal: number;
  /** A discard selects and sends nothing: every count is 0. */
  operation: "read" | "preview" | "send" | "discard";
  rows: number;
  bytes: number;
  requests: number;
  callback_requests: number;
};
const limitsSchema = z.object({
  max_rows: z.number(),
  max_bytes: z.number(),
  max_requests: z.number(),
  max_attempts_24h: z.number(),
  min_interval_seconds: z.number(),
  max_bytes_24h: z.number(),
  timeout_seconds: z.number(),
});
export type SyncLimits = z.infer<typeof limitsSchema>;
export type SyncDecision = SyncBinding & {
  request_id: string;
  allowed: boolean;
  principal: string;
  fields: string[];
  origin: string;
  manifest_digest: string;
  lease_seconds: number;
  quotas: Partial<SyncLimits>;
  /** Column to the mask the sender applies; a column not named is sent in the clear. */
  masks?: Record<string, SyncColumnMask>;
  /** The policy tag decision, kept on the audit row as {unmasked, masked}. */
  masking?: { unmasked: string[]; masked: string[] };
  /** A refused sync's policy tag refusal, which jobs reads back to report. */
  refusal?: SyncTagRefusal;
};
export type SyncTagRefusal = {
  code:
    | "sync.unmask_refused"
    | "sync.field_denied"
    | "sync.key_masked"
    | "policy_tags.lineage_untagged"
    | "sync.snapshot_unavailable";
  field: string;
  value: string;
};
export type SyncColumnMask = { mask: string; round_step?: number };
export type SyncResult = {
  grant_id: string;
  outcome: "ok" | "failed" | "ambiguous" | "refused";
  acknowledged_rows: number;
  attempted_bytes: number;
  elapsed_ms: number;
};
const requestSchema = z.object({
  id: z.string(),
  sync_name: z.string(),
  source_run_id: z.string(),
  invocation_run_id: z.string(),
  definition_digest: z.string(),
  ordinal: z.number(),
  operation: z.enum(["read", "preview", "send", "discard"]),
  rows: z.number(),
  bytes: z.number(),
  requests: z.number(),
  callback_requests: z.number(),
  admitted_at: z.date(),
  deadline: z.date(),
});
export type SyncRequest = z.infer<typeof requestSchema>;
const grantSchema = z.object({
  id: z.string(),
  request_id: z.string(),
  principal: z.string(),
  fields: z.array(z.string()),
  origin: z.string(),
  manifest_digest: z.string(),
  limits: limitsSchema,
  masks: z.record(
    z.string(),
    z.object({ mask: z.string(), round_step: z.number().optional() }),
  ),
  issued_at: z.date(),
  expires_at: z.date(),
});
export type SyncGrant = z.infer<typeof grantSchema>;

export const SYNC_SQL = {
  admit: "select public.sync_admit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as id",
  decide:
    "select public.sync_decide($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) as id",
  consume: "select public.sync_consume($1) as deadline",
  release: "select public.sync_release_read($1) as done",
  revoke: "select public.sync_revoke($1) as done",
  result: "select public.sync_result($1,$2,$3,$4,$5) as done",
  pending: `select id,sync_name,source_run_id,invocation_run_id,definition_digest,ordinal,
      operation,rows,bytes,requests,callback_requests,admitted_at,deadline
     from public.sync_authorization_request
     where completed_at is null and deadline > clock_timestamp() limit 1`,
  poll: `select id,request_id,principal,fields,origin,manifest_digest,limits,masks,issued_at,expires_at
     from public.sync_poll($1) where id is not null`,
  verify: "select public.sync_verify($1,$2,$3,$4,$5,$6,$7) as id",
  enqueueManual:
    "select public.sync_enqueue_manual($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as id",
  caller: `select job_request_id,mode,selection,principal_kind,principal_id,via,connection,address
     from public.sync_caller_for($1)`,
  decideCaller: "select public.sync_caller_decide($1,$2,$3,$4) as done",
  // The newest non-benchmark publish not undone by a later rollback is live.
  source: `select source.git_sha,invocation.trigger,
      (select step.detail->>'artifact_sha256' from public.run_step as step where step.run_id=source.id
        and step.kind='dbt_build' and step.name='dbt build' order by step.id desc limit 1) as manifest_digest,
      source.id=(select step.run_id from public.run_step as step inner join public.run as published on published.id=step.run_id
        where step.kind='publish' and step.status='passed' and published.trigger!='bench'
        order by step.started_at desc,step.id desc limit 1)
      and not exists(select from public.run_step as undo where undo.kind='rollback' and undo.status='passed'
        and undo.started_at > (select max(started_at) from public.run_step where run_id=source.id and kind='publish')) as live,
      source.trigger!='bench' and exists(select from public.run_step as step where step.run_id=source.id
        and step.kind='publish' and step.status='passed') as published
     from public.run as source,public.run as invocation where source.id=$1 and invocation.id=$2`,
} as const;
export type SyncOptions = {
  logger?: Logger;
  retryDeadlineMs?: number;
  signal?: AbortSignal;
};
const logger = createLogger("error");

const INVALID_CONSTRAINTS = new Set([
  "sync_request_metadata_check",
  "sync_grant_scope_check",
  "sync_grant_limits_check",
  "sync_grant_expiry_check",
  "sync_verification_binding_check",
  "sync_verification_expiry_check",
  "sync_result_bounds_check",
]);
const QUOTA_CONSTRAINTS = new Set([
  "sync_selection_bounds_check",
  "sync_quota_reservation_check",
  "sync_quota_consumption_check",
]);
const REFUSALS = {
  "sync.uncertain": "Sync operation outcome uncertain",
  "sync.unavailable": "Sync operation unavailable",
  "sync.busy": "Sync authorization busy",
  "sync.invalid": "Invalid sync operation parameters",
  "sync.quota_exceeded": "Sync quota exceeded",
} as const;
export class SyncOperationError extends Error {
  constructor(readonly code: keyof typeof REFUSALS) {
    super(REFUSALS[code]);
    this.name = "SyncOperationError";
  }
}
class SyncAdmissionError extends SyncOperationError {}

// Only safe codes cross this boundary. Database detail can contain submitted values.
async function syncAttempt<T>(
  pool: DeadlinedPool,
  statement: (typeof SYNC_SQL)[keyof typeof SYNC_SQL],
  parameters: unknown[],
  schema: z.ZodType<T>,
  options: SyncOptions,
): Promise<T> {
  let client: pg.PoolClient | undefined;
  let uncertain = false;
  try {
    client = await pool.connect();
    uncertain = true;
    const result = await client.query(statement, parameters);
    const parsed = schema.parse(result.rows);
    uncertain = false;
    return parsed;
  } catch (error) {
    let code: keyof typeof REFUSALS = uncertain
      ? "sync.uncertain"
      : "sync.unavailable";
    if (error instanceof pg.DatabaseError) {
      uncertain =
        client !== undefined &&
        (error.code?.startsWith("08") === true || error.severity === "FATAL");
      code = uncertain ? "sync.uncertain" : "sync.unavailable";
      (options.logger ?? logger).error("Sync SQL refused", {
        code: error.code,
        constraint: error.constraint,
        routine: error.routine,
      });
      if (error.code === "55P03") code = "sync.busy";
      else if (
        error.code === "23514" &&
        error.constraint &&
        QUOTA_CONSTRAINTS.has(error.constraint)
      )
        code = "sync.quota_exceeded";
      else if (
        error.code?.startsWith("22") ||
        error.code === "23502" ||
        (error.code === "23514" &&
          error.constraint &&
          INVALID_CONSTRAINTS.has(error.constraint))
      )
        code = "sync.invalid";
    }
    if (!(error instanceof pg.DatabaseError))
      (options.logger ?? logger).error("Sync SQL failed", {
        code:
          error instanceof z.ZodError
            ? "result_parse_failed"
            : "client_failure",
      });
    throw client === undefined
      ? new SyncAdmissionError(code)
      : new SyncOperationError(code);
  } finally {
    client?.release(uncertain);
  }
}

/** Bounds a positive review write's retries; docs/decisions/reverse_etl.md. */
export const CONFIRM_RETRY_MS = 2_000;
export async function syncQuery<T>(
  pool: DeadlinedPool,
  statement: (typeof SYNC_SQL)[keyof typeof SYNC_SQL],
  parameters: unknown[],
  schema: z.ZodType<T>,
  options: SyncOptions = {},
): Promise<T> {
  const invalidating =
    statement === SYNC_SQL.revoke ||
    (statement === SYNC_SQL.verify && parameters[0] === false);
  // A refresh that just proved the review waits out one statement's sync lock or
  // a review read, never long enough to date its evidence much past the proof.
  const confirming = statement === SYNC_SQL.verify && parameters[0] === true;
  const budget = Math.min(
    options.retryDeadlineMs ?? 30_000,
    confirming ? CONFIRM_RETRY_MS : 30_000,
  );
  const deadline = performance.now() + (budget > 0 ? budget : 0);
  let wait = 100;
  for (;;) {
    try {
      return await syncAttempt(pool, statement, parameters, schema, options);
    } catch (error) {
      const remaining = deadline - performance.now();
      if (
        !(error instanceof SyncOperationError) ||
        !(
          error.code === "sync.busy" ||
          (error.code === "sync.unavailable" &&
            error instanceof SyncAdmissionError)
        ) ||
        !(invalidating || confirming) ||
        options.signal?.aborted ||
        remaining <= 0
      )
        throw error;
      try {
        // Node truncates fractional delays; do not retry just before the deadline.
        await setTimeout(Math.ceil(Math.min(wait, remaining)), undefined, {
          signal: options.signal,
        });
      } catch (waitError) {
        if (options.signal?.aborted) throw error;
        throw waitError;
      }
      if (performance.now() >= deadline) throw error;
      wait = Math.min(wait * 2, 1000);
    }
  }
}

const idSchema = z.tuple([z.object({ id: z.string() })]);
const voidSchema = z.tuple([z.object({ done: z.unknown() })]);

/** Each mutation owns one implicit transaction, including the database's audit and commit guard. */
export async function admitSync(
  pool: DeadlinedPool,
  input: SyncAdmission,
): Promise<string> {
  const [row] = await syncQuery(
    pool,
    SYNC_SQL.admit,
    [
      input.sync_name,
      input.source_run_id,
      input.invocation_run_id,
      input.definition_digest,
      input.ordinal,
      input.operation,
      input.rows,
      input.bytes,
      input.requests,
      input.callback_requests,
      input.request_id,
    ],
    idSchema,
  );
  return row.id;
}

export async function pendingSync(
  pool: DeadlinedPool,
  options: SyncOptions = {},
): Promise<SyncRequest | null> {
  const rows = await syncQuery(
    pool,
    SYNC_SQL.pending,
    [],
    z.array(requestSchema).max(1),
    options,
  );
  return rows[0] ?? null;
}

export async function decideSync(
  pool: DeadlinedPool,
  input: SyncDecision,
): Promise<string | null> {
  const [row] = await syncQuery(
    pool,
    SYNC_SQL.decide,
    [
      input.request_id,
      input.allowed,
      input.repository,
      input.branch,
      input.git_sha,
      input.definition_digest,
      input.ownership_digest,
      input.principal,
      input.fields,
      input.origin,
      input.manifest_digest,
      input.lease_seconds,
      input.quotas,
      input.masks ?? {},
      input.masking ?? { unmasked: [], masked: [] },
      input.refusal ?? null,
    ],
    z.tuple([z.object({ id: z.string().nullable() })]),
  );
  return row.id;
}

export async function pollSync(
  pool: DeadlinedPool,
  request_id: string,
): Promise<SyncGrant | null> {
  const rows = await syncQuery(
    pool,
    SYNC_SQL.poll,
    [request_id],
    z.array(grantSchema).max(1),
  );
  return rows[0] ?? null;
}

export async function consumeSync(
  pool: DeadlinedPool,
  grant_id: string,
): Promise<Date> {
  const [row] = await syncQuery(
    pool,
    SYNC_SQL.consume,
    [grant_id],
    z.tuple([z.object({ deadline: z.date() })]),
  );
  return row.deadline;
}

export async function releaseSyncRead(
  pool: DeadlinedPool,
  grant_id: string,
): Promise<void> {
  await syncQuery(pool, SYNC_SQL.release, [grant_id], voidSchema);
}

export async function revokeSync(
  pool: DeadlinedPool,
  grant_id: string,
  options: SyncOptions = {},
): Promise<void> {
  await syncQuery(pool, SYNC_SQL.revoke, [grant_id], voidSchema, options);
}

export async function writeSyncResult(
  pool: DeadlinedPool,
  input: SyncResult,
): Promise<void> {
  await syncQuery(
    pool,
    SYNC_SQL.result,
    [
      input.grant_id,
      input.outcome,
      input.acknowledged_rows,
      input.attempted_bytes,
      input.elapsed_ms,
    ],
    voidSchema,
  );
}

export type SyncCallerMode = "run" | "resume" | "preview" | "discard";
/** Spec section 2: the generation served at decision time, or a live publish the caller named. */
export type SyncSourceSelection = "served" | "named";
export type ManualSync = {
  dry_run?: boolean;
  sync_name: string;
  definition_digest: string;
  source_run_id: string;
  mode: SyncCallerMode;
  selection: SyncSourceSelection;
  failed_run_id: string | null;
  principal: Pick<Principal, "kind" | "id" | "via">;
  connection: Connection;
  address: string | null;
};

/** The only route to a caller: an authenticated API request, never requested_by. */
export async function enqueueManualSync(
  pool: DeadlinedPool,
  input: ManualSync,
): Promise<string> {
  const [row] = await syncQuery(
    pool,
    SYNC_SQL.enqueueManual,
    [
      input.sync_name,
      input.definition_digest,
      input.source_run_id,
      input.mode,
      input.failed_run_id,
      input.principal.kind,
      input.principal.id,
      input.principal.via,
      input.connection,
      input.address,
      input.selection,
      input.dry_run ?? false,
    ],
    idSchema,
  );
  return row.id;
}

const callerSchema = z.object({
  job_request_id: z.string(),
  mode: z.enum(["run", "resume", "preview", "discard"]),
  selection: z.enum(["served", "named"]),
  principal_kind: z.enum(["person", "service_account"]),
  principal_id: z.string(),
  via: z.enum(["browser", "api", "cli"]),
  connection: z.custom<Connection>(
    (value) => typeof value === "object" && value !== null,
  ),
  address: z.string().nullable(),
});
export type SyncCaller = z.infer<typeof callerSchema>;

/** The active request's single bound caller; anything else is sync.unavailable. */
export async function syncCaller(
  pool: DeadlinedPool,
  request_id: string,
  options: SyncOptions = {},
): Promise<SyncCaller> {
  const [row] = await syncQuery(
    pool,
    SYNC_SQL.caller,
    [request_id],
    z.tuple([callerSchema]),
    options,
  );
  return row;
}

export async function decideSyncCaller(
  pool: DeadlinedPool,
  input: {
    request_id: string;
    allowed: boolean;
    roles: string[];
    refusal: string | null;
  },
  options: SyncOptions = {},
): Promise<void> {
  await syncQuery(
    pool,
    SYNC_SQL.decideCaller,
    [input.request_id, input.allowed, input.roles, input.refusal],
    voidSchema,
    options,
  );
}

const sourceSchema = z.object({
  git_sha: z.string(),
  trigger: z.string(),
  manifest_digest: z.string().nullable(),
  live: z.boolean().nullable(),
  published: z.boolean(),
});
export type SyncSource = z.infer<typeof sourceSchema>;

export async function syncSource(
  pool: DeadlinedPool,
  source_run_id: string,
  invocation_run_id: string,
  options: SyncOptions = {},
): Promise<SyncSource | null> {
  const rows = await syncQuery(
    pool,
    SYNC_SQL.source,
    [source_run_id, invocation_run_id],
    z.array(sourceSchema).max(1),
    options,
  );
  return rows[0] ?? null;
}
