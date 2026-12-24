/**
 * Who may read a send, for its status (actions-status.ts) and for the list of what
 * was sent (action-sent.ts): one rule, so a line never says more than its status.
 */
import type { Pool } from "pg";
import { givenEach, mayRun } from "../access/action-decide.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import { assignedTexts, type Principal } from "../access/principal.js";
import { createActionRests } from "./action-rests.js";
import { actionKeyDimension, visibleActionRows } from "./action-row-scope.js";
import { actionBinding } from "./action-send.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { recordDatasets } from "./records.js";

export type SendScope = {
  action: string;
  connection: string;
  operation: string;
  operation_digest: string;
  action_entity: string | null;
  entity_key: string | null;
  key_dimension: string | null;
  /** Null on a send from before its row could be checked. */
  required_datasets: string[] | null;
  /** What was typed, for whoever typed it alone. */
  fields: Record<string, unknown> | null;
  own: boolean;
};
type Binding = Pick<
  SendScope,
  "action" | "connection" | "operation" | "operation_digest"
>;

/** The action a send was queued for, where it still is that action. */
export function sentAction(
  declared: ReadonlyMap<string, CatalogAction>,
  connections: PageCatalog["connections"],
  send: Binding,
): CatalogAction | undefined {
  const action = declared.get(send.action);
  const binding = action && actionBinding(connections, action);
  return binding !== undefined &&
    binding.connection === send.connection &&
    binding.operation === send.operation &&
    binding.digest === send.operation_digest
    ? action
    : undefined;
}

/** The action of a send is another one now, so nobody can say who may see its row. */
export const CHANGED = "changed";
/** The person may not run the action any more. */
export const REFUSED = "refused";

/** Whether the person is still given every value they typed in a field with `within`. */
export const stillWithin = (
  principal: Principal,
  action: CatalogAction,
  fields: SendScope["fields"],
) =>
  action.fields.every((field) => {
    if (field.within === undefined) return true;
    return givenEach(
      assignedTexts(principal.attributes, field.within),
      fields?.[field.name],
    );
  });

export function createSendAccess({
  actions,
  connections,
  pool,
  authorizer,
  catalog,
  queries,
}: {
  actions: readonly CatalogAction[];
  connections: PageCatalog["connections"];
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  queries: Pick<QueryService, "queryDataset"> | undefined;
}) {
  const declared = new Map(actions.map((action) => [action.name, action]));
  const rests = createActionRests({ pool, authorizer, catalog, actions });

  /** The action of a send the person may still run, its row aside, or why not. */
  async function runnable(
    principal: Principal,
    scope: SendScope,
  ): Promise<CatalogAction | typeof CHANGED | typeof REFUSED> {
    const action = sentAction(declared, connections, scope);
    if (
      action === undefined ||
      scope.required_datasets === null ||
      (action.entity ?? null) !== scope.action_entity
    )
      return CHANGED;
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
      return CHANGED;
    const about: { name: string; attr: AccessResource["attr"] }[] = [];
    for (const name of datasets) {
      const attr = await catalog.attributes(name);
      if (attr === null) return CHANGED;
      about.push({ name, attr });
    }
    // As a press is asked, what its fields pick and read included, though the send's
    // scope holds only its own row's datasets.
    const { all } = await mayRun(
      { principal, action },
      {
        datasets: () => Promise.resolve(about),
        also: () => rests.mayUse(principal, action),
      },
      authorizer,
    );
    return all ? action : REFUSED;
  }

  /**
   * Those of these rows, all of one entity, that the person may see now, or
   * `changed` where the column that names them is another one now.
   */
  async function rows(
    principal: Principal,
    {
      action_entity,
      key_dimension,
      required_datasets,
    }: Pick<SendScope, "action_entity" | "key_dimension" | "required_datasets">,
    keys: readonly string[],
  ): Promise<ReadonlySet<string> | typeof CHANGED> {
    if (
      action_entity === null ||
      required_datasets === null ||
      (await actionKeyDimension(pool, action_entity)) !== key_dimension
    )
      return CHANGED;
    return visibleActionRows(
      pool,
      catalog,
      queries,
      principal,
      required_datasets,
      key_dimension,
      keys,
    );
  }

  return { declared, runnable, rows };
}
