import type { Pool } from "pg";
import { z } from "zod";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import {
  actionResource,
  type CatalogAction,
  type PageCatalog,
} from "../access/page-catalog.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import { assignedTexts, type Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { actionKeyDimension, actionRowVisible } from "./action-row-scope.js";
import { actionBinding, sendRun, sendStatus, withKept } from "./action-send.js";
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
import { recordDatasets } from "./records.js";

type Scope = {
  action: string;
  connection: string;
  operation: string;
  operation_digest: string;
  action_entity: string | null;
  entity_key: string | null;
  key_dimension: string | null;
  required_datasets: string[];
  /** What was typed, for whoever typed it alone. */
  fields: Record<string, unknown> | null;
  own: boolean;
};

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
  const declared = new Map(actions.map((action) => [action.name, action]));

  /** The action of a send the person may still run on that row, if it is one. */
  async function visible(principal: Principal, scope: Scope) {
    const action = declared.get(scope.action);
    if (action === undefined || (action.entity ?? null) !== scope.action_entity)
      return null;
    const binding = actionBinding(connections, action);
    if (
      binding === undefined ||
      binding.connection !== scope.connection ||
      binding.operation !== scope.operation ||
      binding.digest !== scope.operation_digest
    )
      return null;

    const datasets =
      action.entity === undefined
        ? []
        : await recordDatasets(pool, {
            name: action.name,
            entity: action.entity,
          });
    const bound = new Set(scope.required_datasets);
    if (
      datasets.length !== bound.size ||
      datasets.some((dataset) => !bound.has(dataset))
    )
      return null;
    const resources: AccessResource[] = [actionResource(action)];
    for (const dataset of datasets) {
      const attr = await catalog.attributes(dataset);
      if (attr === null) return null;
      resources.push({ kind: "dataset", id: dataset, attr });
    }
    const allowed = await authorizer.authorize(
      principal,
      { action: ["run"], dataset: ["query"] },
      resources,
    );
    if (allowed.length !== resources.length || !allowed.every(Boolean))
      return null;
    // A create, or an action about nothing, started from no row.
    if (scope.entity_key === null || action.entity === undefined) return action;
    if ((await actionKeyDimension(pool, action.entity)) !== scope.key_dimension)
      return null;
    const row = await actionRowVisible(
      pool,
      catalog,
      queries,
      principal,
      datasets,
      scope.key_dimension,
      undefined,
      { entity_key: scope.entity_key },
      false,
    );
    return row ? action : null;
  }

  /**
   * What the send gave back and how a handler's run went, for whoever asked and
   * only while they were still given what they typed.
   */
  async function kept(
    principal: Principal,
    id: string,
    action: CatalogAction,
    scope: Scope,
    decided: (masking: MaskingAudit) => void,
  ) {
    if (!scope.own) return {};
    const narrowed = action.fields.every((field) => {
      if (field.within === undefined) return true;
      const value = scope.fields?.[field.name];
      return (
        typeof value === "string" &&
        assignedTexts(principal.attributes, field.within).includes(value)
      );
    });
    if (!narrowed) return {};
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
        } = await pool.query<Scope>(
          "select * from public.action_send_scope($1,$2,$3,$4)",
          [id, principal.id, principal.kind, principal.roles.includes("admin")],
        );
        const action = scope && (await visible(principal, scope));
        if (scope && action) {
          const { rows } = await pool.query<Row>(
            "select id,status,reason,requested_at,started_at,finished_at,requested_by,requested_by_kind from public.action_send where id=$1",
            [id],
          );
          row = rows[0];
          if (row !== undefined)
            did = {
              single: "operation" in action.target,
              connection:
                "operation" in action.target
                  ? action.target.connection
                  : undefined,
              reads: action.does === "read",
              run: await recorded(requestId, row),
              connections,
            };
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
