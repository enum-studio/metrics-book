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
}

// No RETURNING: audit_writer may insert and nothing else, so it cannot read
// back the row it wrote.
const INSERT = `insert into audit_event (principal_kind, principal_id, via, client_id,
  session_id, request_id, action, resource_kind, resource_id, decision, reason,
  dataset, metrics, aql_hash, sql_hash, rows, bytes, duration_ms, status, error, roles, preview_actor_id, after)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
  $17, $18, $19, $20, $21, $22, $23)`;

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
  return {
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
      await auditPool
        .query(
          INSERT,
          [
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
          ].map(auditValue),
        )
        .catch((cause: unknown) => {
          throw new AuditUnavailable({ cause });
        });
    },
  };
}
