import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import {
  CHANGED,
  createSendAccess,
  type SendScope,
  stillWithin,
} from "./action-send-access.js";
import { sendDid, sendRun, sendStatus, withKept } from "./action-send.js";
import { labelOf } from "./action-words.js";
import { maskResult } from "./action-result-mask.js";
import { invalidName } from "./audit-name.js";
import {
  notFound,
  ServiceError,
  unavailable,
  type DatasetCatalog,
  type QueryService,
} from "./query.js";
import { catalogTagPolicies, type TagPolicies } from "./query-masking.js";

type Row = Parameters<typeof sendStatus>[0] & {
  requested_by: string;
  requested_by_kind: string;
};

export function createActionStatus({
  actions,
  connections = [],
  pool,
  logger,
  authorizer,
  catalog,
  audit,
  queries,
  tagPolicies = catalogTagPolicies(pool),
  maskingKey,
}: {
  actions: readonly CatalogAction[];
  connections?: PageCatalog["connections"];
  pool: Pick<Pool, "query">;
  logger: Logger;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  audit: AuditLog;
  queries?: Pick<QueryService, "queryDataset">;
  tagPolicies?: TagPolicies;
  maskingKey?: Buffer;
}) {
  const access = createSendAccess({
    actions,
    connections,
    pool,
    authorizer,
    catalog,
    queries,
  });

  /** The action of a send the person may still run on that row, if it is one. */
  async function visible(principal: Principal, scope: SendScope) {
    const action = await access.runnable(principal, scope);
    // A create, or an action about nothing, started from no row.
    if (typeof action === "string") return null;
    if (scope.entity_key === null || !action.entity) return action;
    const seen = await access.rows(principal, scope, [scope.entity_key]);
    return seen !== CHANGED && seen.has(scope.entity_key) ? action : null;
  }

  /**
   * What the send gave back and how a handler's run went, for whoever asked and
   * only while they were still given what they typed.
   */
  async function kept(
    principal: Principal,
    id: string,
    action: CatalogAction,
    scope: SendScope,
    decided: (masking: MaskingAudit) => void,
  ) {
    if (!scope.own) return {};
    if (!stillWithin(principal, action, scope.fields)) return {};
    const {
      rows: [row],
    } = await pool.query<{
      result: Record<string, unknown> | null;
      run: unknown;
    }>("select result,run from public.action_send_result_read($1,$2,$3)", [
      id,
      principal.id,
      principal.kind,
    ]);
    if (row === undefined) return {};
    const shown =
      row.result === null || action.result === undefined
        ? undefined
        : await maskResult(
            { authorizer, policies: tagPolicies, key: maskingKey },
            principal,
            action.result,
            row.result,
          );
    if (shown?.audit) decided(shown.audit);
    const run = sendRun.safeParse(row.run);
    // Named where the file has a label; else the reader writes the name out.
    const named = run.data?.calls.map((call) => {
      const [name = ""] = call.operation.split(".");
      const service = labelOf(connections, name);
      return service === undefined ? call : { ...call, service };
    });
    return {
      ...(shown && { result: shown.result }),
      ...(shown && shown.masked.length > 0 && { masked: shown.masked }),
      ...(run.success && { run: { ...run.data, calls: named ?? [] } }),
    };
  }

  /**
   * The record of the run, only to decide the send's effect. It is read as whoever
   * asked for the send, so an administrator is told the same effect, and it never
   * goes into the answer from here.
   */
  async function recorded(requestId: string, row: Row): Promise<unknown> {
    try {
      const { rows } = await pool.query<{ run: unknown }>(
        "select run from public.action_send_result_read($1,$2,$3)",
        [row.id, row.requested_by, row.requested_by_kind],
      );
      return rows[0]?.run ?? undefined;
    } catch (cause) {
      logger.error("Action run record check failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      return undefined;
    }
  }

  return async (principal: Principal, requestId: string, id: string) => {
    let row: Row | undefined;
    let did: Parameters<typeof sendStatus>[1] | undefined;
    let answered: Awaited<ReturnType<typeof kept>> = {};
    let masking: MaskingAudit | undefined;
    // A check that could not be made is no answer, and the caller may ask again.
    let failed: unknown;
    try {
      if (z.uuid().safeParse(id).success) {
        const {
          rows: [scope],
        } = await pool.query<SendScope>(
          "select * from public.action_send_scope($1,$2,$3,$4)",
          [id, principal.id, principal.kind, principal.roles.includes("admin")],
        );
        const action = scope && (await visible(principal, scope));
        if (scope && action) {
          const { rows } = await pool.query<Row>(
            "select id,status,reason,effect,requested_at,started_at,finished_at,requested_by,requested_by_kind from public.action_send where id=$1",
            [id],
          );
          row = rows[0];
          if (row !== undefined)
            did = sendDid(action, await recorded(requestId, row), connections);
          // A result that cannot be decided is left out; the outcome is not.
          if (row !== undefined)
            answered = await kept(principal, id, action, scope, (decided) => {
              masking = decided;
            }).catch((cause: unknown) => {
              logger.error("Action result check failed", {
                request_id: requestId,
                error: cause instanceof Error ? cause.name : typeof cause,
              });
              return {};
            });
        }
      }
    } catch (cause) {
      logger.error("Action status check failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      // What refuses this caller stays hidden as a send that is not there.
      if (
        !(cause instanceof ServiceError) ||
        cause.status >= 500 ||
        cause.status === 429
      )
        failed = cause;
    }
    try {
      await audit.record({
        principal,
        requestId,
        resource: { kind: "action", id: invalidName(id) },
        action: "status",
        decision: row === undefined ? "deny" : "allow",
        status:
          row !== undefined
            ? "ok"
            : failed === undefined
              ? "action_not_found"
              : "unavailable",
        ...(masking && { masking }),
      });
    } catch (cause) {
      throw unavailable(cause);
    }
    if (row === undefined && failed !== undefined) throw unavailable(failed);
    if (row === undefined || did === undefined)
      throw notFound("action_not_found");
    return withKept(sendStatus(row, did), answered);
  };
}
