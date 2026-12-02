import type { Pool } from "pg";
import { z } from "zod";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import {
  actionResource,
  type CatalogAction,
  type PageCatalog,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { actionKeyDimension, actionRowVisible } from "./action-row-scope.js";
import { connectionOperationDigest, sendStatus } from "./action-send.js";
import { invalidName } from "./audit-name.js";
import {
  notFound,
  unavailable,
  type DatasetCatalog,
  type QueryService,
} from "./query.js";
import { recordDatasets } from "./records.js";

type Scope = {
  action: string;
  connection: string;
  operation: string;
  operation_digest: string;
  action_entity: string;
  entity_key: string;
  key_dimension: string | null;
  required_datasets: string[];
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
}: {
  actions: readonly CatalogAction[];
  connections?: PageCatalog["connections"];
  pool: Pick<Pool, "query">;
  logger: Logger;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  audit: AuditLog;
  queries?: Pick<QueryService, "queryDataset">;
}) {
  const declared = new Map(actions.map((action) => [action.name, action]));

  async function visible(principal: Principal, scope: Scope) {
    const action = declared.get(scope.action);
    if (
      action === undefined ||
      action.entity !== scope.action_entity ||
      "records" in action.target ||
      action.target.connection !== scope.connection ||
      action.target.operation !== scope.operation ||
      connectionOperationDigest(connections, action.target) !==
        scope.operation_digest
    )
      return false;

    const datasets = await recordDatasets(pool, {
      name: action.name,
      entity: action.entity,
    });
    const bound = new Set(scope.required_datasets);
    if (
      datasets.length !== bound.size ||
      datasets.some((dataset) => !bound.has(dataset))
    )
      return false;
    const resources: AccessResource[] = [actionResource(action)];
    for (const dataset of datasets) {
      const attr = await catalog.attributes(dataset);
      if (attr === null) return false;
      resources.push({ kind: "dataset", id: dataset, attr });
    }
    const allowed = await authorizer.authorize(
      principal,
      { action: ["run"], dataset: ["query"] },
      resources,
    );
    if (allowed.length !== resources.length || !allowed.every(Boolean))
      return false;
    if ((await actionKeyDimension(pool, action.entity)) !== scope.key_dimension)
      return false;
    return actionRowVisible(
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
  }

  return async (principal: Principal, requestId: string, id: string) => {
    let row: Parameters<typeof sendStatus>[0] | undefined;
    try {
      if (z.uuid().safeParse(id).success) {
        const {
          rows: [scope],
        } = await pool.query<Scope>(
          "select * from public.action_send_scope($1,$2,$3,$4)",
          [id, principal.id, principal.kind, principal.roles.includes("admin")],
        );
        if (scope && (await visible(principal, scope))) {
          const { rows } = await pool.query<Parameters<typeof sendStatus>[0]>(
            "select id,status,reason,requested_at,started_at,finished_at from public.action_send where id=$1",
            [id],
          );
          row = rows[0];
        }
      }
    } catch (cause) {
      logger.error("Action status check failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
    }
    try {
      await audit.record({
        principal,
        requestId,
        resource: { kind: "action", id: invalidName(id) },
        action: "status",
        decision: row === undefined ? "deny" : "allow",
        status: row === undefined ? "action_not_found" : "ok",
      });
    } catch (cause) {
      throw unavailable(cause);
    }
    if (row === undefined) throw notFound("action_not_found");
    return sendStatus(row);
  };
}
