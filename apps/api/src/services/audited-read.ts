import { randomUUID } from "node:crypto";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { ServiceError, unavailable } from "./service-error.js";

/**
 * Runs a read and records it in audit_event as a view of one resource, allowed
 * or denied. A read the audit cannot record answers 503 and never its result.
 * An allowed read records "ok", or the status its work names, such as the
 * level of detail it answered with. A read made for an app's page names the
 * app in the row's reason, a refused one too; its code is then in status alone.
 */
export async function auditedRead<T>(
  audit: AuditLog,
  kind: string,
  principal: Principal,
  id: string,
  work: (
    /**
     * Keeps a masking decision as it is made, so a read refused after it
     * still records it, as a query's audit row does.
     */
    record: (masking: MaskingAudit) => void,
  ) => Promise<{
    answer: T;
    rows: number;
    status?: string;
    /** The answer is that nothing is given, and why: recorded as a denial. */
    refused?: string | null;
    masking?: MaskingAudit;
    /** Names the read once its input is validated, for example `2026/company`. */
    resourceId?: string;
    metrics?: string[];
  }>,
  requestId: string = randomUUID(),
  app?: string,
): Promise<T> {
  let result:
    | {
        answer: T;
        rows: number;
        status?: string;
        refused?: string | null;
        masking?: MaskingAudit;
        resourceId?: string;
        metrics?: string[];
      }
    | undefined;
  let failure: ServiceError | undefined;
  let recorded: MaskingAudit | undefined;
  try {
    result = await work((masking) => {
      recorded = masking;
    });
  } catch (cause) {
    failure = cause instanceof ServiceError ? cause : unavailable(cause);
  }
  const refused = failure?.code ?? result?.refused ?? null;
  try {
    await audit.record({
      principal,
      requestId,
      action: "view",
      resource: { kind, id: result?.resourceId ?? id },
      ...(result?.metrics && { metrics: result.metrics }),
      decision: refused === null ? "allow" : "deny",
      status: refused ?? result?.status ?? "ok",
      ...(refused === null ? { rows: result?.rows } : { reason: refused }),
      ...(app !== undefined && { reason: JSON.stringify({ app }) }),
      ...((result?.masking ?? recorded) && {
        masking: result?.masking ?? recorded,
      }),
    });
  } catch (cause) {
    throw unavailable(cause);
  }
  if (failure !== undefined) throw failure;
  if (result === undefined) throw unavailable();
  return result.answer;
}
