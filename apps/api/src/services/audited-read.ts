import { randomUUID } from "node:crypto";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { ServiceError, unavailable } from "./service-error.js";

/**
 * Runs a read and records it in audit_event as a view of one resource, allowed
 * or denied. A read the audit cannot record answers 503 and never its result.
 * An allowed read records "ok", or the status its work names, such as the
 * level of detail it answered with.
 */
export async function auditedRead<T>(
  audit: AuditLog,
  kind: string,
  principal: Principal,
  id: string,
  work: () => Promise<{
    answer: T;
    rows: number;
    status?: string;
    masking?: MaskingAudit;
    /** Names the read once its input is validated, for example `2026/company`. */
    resourceId?: string;
    metrics?: string[];
  }>,
  requestId: string = randomUUID(),
): Promise<T> {
  let result:
    | {
        answer: T;
        rows: number;
        status?: string;
        masking?: MaskingAudit;
        resourceId?: string;
        metrics?: string[];
      }
    | undefined;
  let failure: ServiceError | undefined;
  try {
    result = await work();
  } catch (cause) {
    failure = cause instanceof ServiceError ? cause : unavailable(cause);
  }
  try {
    await audit.record({
      principal,
      requestId,
      action: "view",
      resource: { kind, id: result?.resourceId ?? id },
      ...(result?.metrics && { metrics: result.metrics }),
      decision: failure === undefined ? "allow" : "deny",
      status: failure?.code ?? result?.status ?? "ok",
      ...(failure === undefined
        ? { rows: result?.rows }
        : { reason: failure.code }),
      ...(result?.masking && { masking: result.masking }),
    });
  } catch (cause) {
    throw unavailable(cause);
  }
  if (failure !== undefined) throw failure;
  if (result === undefined) throw unavailable();
  return result.answer;
}
