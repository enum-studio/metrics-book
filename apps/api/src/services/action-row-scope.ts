import type { Pool } from "pg";
import type { AttributeValue } from "../access/authorize.js";
import type { CatalogRecordType } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { QueryColumn, QueryValue } from "../semantic/types.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { unstoredQuery } from "./query-unstored.js";
import { ServiceError } from "./service-error.js";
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

/**
 * Whether the key could be one of this column's: a column of numbers holds no
 * word and no number past a decimal's 38 digits, so a read for one fails however
 * often it is tried. Yes where that cannot be asked, since only a failed read asks.
 */
async function keyCouldExist(
  pool: Pick<Pool, "query">,
  dimension: string,
  key: string,
): Promise<boolean> {
  if (/^-?\d{1,38}(\.\d+)?$/.test(key)) return true;
  try {
    const { rows } = await pool.query<{ type: string | null }>(
      "select attrs->>'type' as type from catalog_node where id=$1 and kind='dimension' and layer='semantic'",
      [`dimension:${dimension}`],
    );
    return rows[0]?.type !== "number";
  } catch {
    return true;
  }
}

/**
 * A read of the row with this key; null where it failed and no row can have the
 * key. Only the read itself goes in here: whatever else fails says nothing of the
 * key, and a send that waits is asked about again.
 */
export async function readForKey<T>(
  pool: Pick<Pool, "query">,
  dimension: string,
  key: string,
  read: () => Promise<T>,
): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (await keyCouldExist(pool, dimension, key)) throw error;
    return null;
  }
}

/** Null where nobody can say: the published row rules are not this api's own. */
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
): Promise<boolean | null> {
  const policies = [
    ...(await publishedRowPolicies(pool, catalog, datasets)).values(),
  ];
  if (policies.some((policy) => !policy.matches)) return null;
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
  const visible = await readForKey(pool, keyDimension, key, () =>
    visibleEntityKeys(queries, catalog, principal, datasets, keyDimension, [
      key,
    ]),
  );
  return visible?.has(key) ?? false;
}

/**
 * A column of the row as a policy meets it. A number is a number, unless it is
 * a whole one a double cannot hold: rounded, it could equal another. A date is
 * its day, as a typed date is.
 */
function columnValue(
  type: QueryColumn["semantic_type"],
  value: QueryValue | undefined,
): AttributeValue | undefined {
  if (value === null || value === undefined) return undefined;
  if (type === "number") {
    const number = typeof value === "string" ? Number(value) : NaN;
    return Number.isFinite(number) &&
      value !== "" &&
      (!Number.isInteger(number) || Number.isSafeInteger(number))
      ? number
      : undefined;
  }
  return type === "date" && typeof value === "string"
    ? value.slice(0, 10)
    : value;
}

/** A read the reader's policy tags refuse, as a column with the mask `deny` does. */
const refusedByTag = (error: unknown) =>
  error instanceof ServiceError && error.code.startsWith("masked_field_");

/**
 * The named columns of one row, read as the person through the query service:
 * Cerbos decides it, the audit records it, and their row rules and masks hold.
 * Each stands under its name without the model. One that is empty, or that they
 * see only masked, is left out. Null unless exactly one row has the key.
 */
export async function readActionRow(
  queries: Pick<QueryService, "queryDataset" | "queryPageDataset">,
  principal: Principal,
  requestId: string,
  dataset: string,
  keyDimension: string,
  key: string,
  columns: readonly string[],
): Promise<Record<string, AttributeValue> | null> {
  async function one(asked: readonly string[]) {
    // Aliases of our own, so a column may have any name.
    const named = asked.map((column, at) => `c${String(at)}: ${column}`);
    const answer = await unstoredQuery(queries)(
      principal,
      {
        dataset,
        aql: `explore { dimensions { ${[`row_key: ${keyDimension}`, ...named].join(", ")} } }`,
        input: {
          filters: [{ field: keyDimension, operator: "is", values: [key] }],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
        limit: 2,
        page_size: 2,
      },
      { requestId },
    );
    const { fields, records } = answer.result;
    const [record] = records;
    if (answer.has_more || records.length !== 1 || record === undefined)
      return null;
    const masked = new Set(answer.masked_fields?.map(({ field }) => field));
    const cell = (alias: string) =>
      masked.has(alias) ? undefined : record[fields.indexOf(alias)];
    const found = cell("row_key");
    // The key as it is sent on: a filter may match another spelling of it.
    if (typeof found !== "string" || found !== key) return null;
    const row: Record<string, AttributeValue> = {};
    for (const [at, column] of asked.entries()) {
      const alias = `c${String(at)}`;
      const value = columnValue(
        answer.columns.find((each) => each.name === alias)?.semantic_type,
        cell(alias),
      );
      if (value !== undefined)
        row[column.slice(column.indexOf(".") + 1)] = value;
    }
    return row;
  }
  try {
    return await one(columns);
  } catch (error) {
    if (!refusedByTag(error)) throw error;
  }
  // One denied column refuses the whole read. So each is read alone, and the
  // ones refused are left out; a refused key refuses here again.
  const row = await one([]);
  if (row === null) return null;
  for (const column of columns)
    try {
      const alone = await one([column]);
      if (alone === null) return null;
      Object.assign(row, alone);
    } catch (error) {
      if (!refusedByTag(error)) throw error;
    }
  return row;
}
