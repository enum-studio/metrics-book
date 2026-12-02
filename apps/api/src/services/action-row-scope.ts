import type { Pool } from "pg";
import type { CatalogRecordType } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import {
  rowNarrowAllowed,
  publishedRowPolicies,
  visibleEntityKeys,
} from "./row-scope.js";

export async function actionKeyDimension(
  pool: Pick<Pool, "query">,
  entity: string,
) {
  const { rows } = await pool.query<{ dimension: string }>(
    `select distinct substr(key.id,11) as dimension from catalog_edge entity
      join catalog_node model on model.id=entity.parent_id and model.kind='model'
      join catalog_edge field on field.parent_id=model.id and field.edge_type='contains'
      join catalog_node key on key.id=field.child_id and key.kind='dimension'
       and key.layer='semantic' and key.attrs @> '{"primary_key":true}'::jsonb
      where entity.child_id=$1 and entity.edge_type='contains'`,
    [`dimension:${entity}`],
  );
  return rows.length === 1 ? (rows[0]?.dimension ?? null) : null;
}

export async function actionRowVisible(
  pool: Pick<Pool, "query">,
  catalog: DatasetCatalog,
  queries: Pick<QueryService, "queryDataset"> | undefined,
  principal: Principal,
  datasets: readonly string[],
  keyDimension: string | null,
  type: CatalogRecordType | undefined,
  body: {
    record_id?: string;
    entity_key?: string;
    attach_metric?: string;
    narrow?: Record<string, string>;
  },
  explains: boolean,
) {
  const policies = [
    ...(await publishedRowPolicies(pool, catalog, datasets)).values(),
  ];
  if (policies.some((policy) => !policy.matches)) return false;
  if (policies.every((policy) => !policy.protected)) return true;
  let key = body.entity_key;
  let narrow = body.narrow ?? {};
  if (body.record_id) {
    const { rows } = await pool.query<{
      entity_key: string | null;
      narrow: Record<string, string>;
    }>("select entity_key,narrow from record where type=$1 and id=$2", [
      type?.name,
      body.record_id,
    ]);
    if (!rows[0]) return false;
    key = rows[0].entity_key ?? undefined;
    narrow = rows[0].narrow;
  }
  if (type?.attach) {
    // A follow-up explanation is visible on every trend for the metric.
    return rowNarrowAllowed(
      catalog,
      principal,
      datasets,
      explains ? {} : narrow,
    );
  }
  if (!keyDimension || !key || !queries) return false;
  return (
    await visibleEntityKeys(
      queries,
      catalog,
      principal,
      datasets,
      keyDimension,
      [key],
    )
  ).has(key);
}
