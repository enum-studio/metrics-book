import type { Pool } from "pg";
import type { AttributeValue, Authorizer } from "../access/authorize.js";
import type { CatalogRecordType } from "../access/page-catalog.js";
import { decideTags } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { QueryColumn, QueryValue } from "../semantic/types.js";
import type { ReadPool } from "./catalog.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { dimensionTags } from "./query-masking.js";
import { unstoredQuery } from "./query-unstored.js";
import { readSnapshot } from "./read-snapshot.js";
import type { ShownColumn, ShownName } from "./action-row-shown.js";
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

const NUMBER = /^-?\d{1,38}(\.\d+)?$/;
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
  if (NUMBER.test(key)) return true;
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

/**
 * Whether these datasets have no row rule, so that saying "no such row" tells nobody of
 * a row that is not theirs. A rule holds for everyone, so there is no person to ask
 * about. No also where it cannot be told of one of them, and null where the published
 * rules are not this api's own.
 */
export async function withoutRowRules(
  pool: Pick<Pool, "query">,
  catalog: DatasetCatalog,
  datasets: readonly string[],
): Promise<boolean | null> {
  const policies = [
    ...(await publishedRowPolicies(pool, catalog, datasets)).values(),
  ];
  if (policies.some(({ matches }) => !matches)) return null;
  return policies.length > 0 && policies.every(({ open }) => open);
}

/**
 * Whether the published row rules of these datasets are this api's own. Until they are,
 * a read that finds no row says nothing of whether there is one.
 */
export async function rowRulesPublished(
  pool: Pick<Pool, "query">,
  catalog: DatasetCatalog,
  datasets: readonly string[],
): Promise<boolean> {
  const policies = await publishedRowPolicies(pool, catalog, datasets);
  return [...policies.values()].every(({ matches }) => matches);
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

/** Those a row can have: a word asked of a column of numbers fails the read for all. */
async function possibleKeys(
  pool: Pick<Pool, "query">,
  keyDimension: string,
  keys: readonly string[],
): Promise<string[]> {
  const word = keys.find((key) => !NUMBER.test(key));
  const words =
    word === undefined || (await keyCouldExist(pool, keyDimension, word));
  return keys.filter((key) => key && (words || NUMBER.test(key)));
}

/**
 * Those of these keys whose rows the person may see now, by the rules that
 * `actionRowVisible` asks for one, in one read for all of them.
 */
export async function visibleActionRows(
  pool: Pick<Pool, "query">,
  catalog: DatasetCatalog,
  queries: Pick<QueryService, "queryDataset"> | undefined,
  principal: Principal,
  datasets: readonly string[],
  keyDimension: string | null,
  keys: readonly string[],
): Promise<ReadonlySet<string>> {
  const policies = [
    ...(await publishedRowPolicies(pool, catalog, datasets)).values(),
  ];
  if (policies.some((policy) => !policy.matches)) return new Set();
  if (policies.every((policy) => !policy.protected)) return new Set(keys);
  if (!keyDimension || !queries) return new Set();
  const possible = await possibleKeys(pool, keyDimension, keys);
  if (possible.length === 0) return new Set();
  return visibleEntityKeys(
    queries,
    catalog,
    principal,
    datasets,
    keyDimension,
    possible,
  );
}

/**
 * Whether the person sees the values of all these columns in the clear, as a read
 * would decide it: a tag masked for them, or a column the lineage step flags, says no.
 */
export async function inTheClear(
  pool: ReadPool,
  authorizer: Authorizer,
  principal: Principal,
  dimensions: readonly string[],
): Promise<boolean> {
  const tags = await readSnapshot(pool, (db) => dimensionTags(db, dimensions));
  if (tags === null) return true;
  const carried = new Set<string>();
  for (const dimension of dimensions) {
    const found = tags.get(dimension);
    if (found === undefined || found.lineage !== undefined) return false;
    for (const tag of [...found.tags, ...found.unfit]) carried.add(tag);
  }
  return (
    (await decideTags(authorizer, principal, [...carried])).masked.size === 0
  );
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

/** The read was answered, and no row that they may see has the key. */
export const NO_ROW = "no_row";

/** One row, by its key, in the dataset that holds it. */
export type RowAt = { dataset: string; keyDimension: string; key: string };
type RowQueries = Pick<QueryService, "queryDataset" | "queryPageDataset">;
/** A cell of the row: nothing is read of one that the reader sees only masked. */
type Cell = {
  column: string;
  type: QueryColumn["semantic_type"];
} & ({ masked: true } | { masked: false; value: QueryValue | undefined });

/**
 * These columns of one row, read as the person through the query service: Cerbos
 * decides it, the audit records it, and their row rules and masks hold. Null unless
 * exactly one row has the key, and where the key itself is masked. `NO_ROW` where the
 * read was answered and holds no row at all.
 */
async function cellsOf(
  queries: RowQueries,
  principal: Principal,
  requestId: string,
  { dataset, keyDimension, key }: RowAt,
  asked: readonly string[],
): Promise<Cell[] | typeof NO_ROW | null> {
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
  const masked = new Set(answer.masked_fields?.map(({ field }) => field));
  if (answer.has_more || records.length !== 1 || record === undefined)
    return records.length === 0 && !answer.has_more && !masked.has("row_key")
      ? NO_ROW
      : null;
  const found = masked.has("row_key")
    ? undefined
    : record[fields.indexOf("row_key")];
  // The key as it is sent on: a filter may match another spelling of it.
  if (typeof found !== "string" || found !== key) return null;
  return asked.map((column, at) => {
    const alias = `c${String(at)}`;
    const type = answer.columns.find(
      (each) => each.name === alias,
    )?.semantic_type;
    return masked.has(alias)
      ? { column, type, masked: true }
      : { column, type, masked: false, value: record[fields.indexOf(alias)] };
  });
}

/** What is refused of a row that would leave: these columns, for this person. */
export type HeldColumns = { held: readonly string[] };

/** The row as a person is shown it before a press: its name, and what leaves of it. */
export type ReadRow = { columns: ShownColumn[]; name?: ShownName };

/**
 * The columns of a row that leave with a send, as this person sees them in the clear,
 * and what `label` calls the row, in one read. A column that is masked for them is
 * named and nothing is given: it is never empty in its place, nor a hash. A masked
 * name is said to be hidden, and holds nothing up. Null unless exactly one row has
 * the key, and `NO_ROW` where none has it.
 */
export async function readShownRow(
  queries: RowQueries,
  principal: Principal,
  requestId: string,
  at: RowAt,
  columns: readonly string[],
  label?: string,
): Promise<ReadRow | HeldColumns | typeof NO_ROW | null> {
  const read = (asked: readonly string[]) =>
    cellsOf(queries, principal, requestId, at, asked);
  const named = label !== undefined && !columns.includes(label);
  let cells: Awaited<ReturnType<typeof read>>;
  try {
    cells = await read(named ? [...columns, label] : columns);
  } catch (error) {
    if (!refusedByTag(error)) throw error;
    // One denied column refuses the whole read, so each is asked alone for its name.
    const held = [];
    for (const column of columns)
      try {
        await read([column]);
      } catch (alone) {
        if (!refusedByTag(alone)) throw alone;
        held.push(column);
      }
    if (held.length > 0 || !named)
      return { held: held.length === 0 ? columns : held };
    // Only the name is withheld. A denied key refuses here again.
    cells = await read(columns);
  }
  // A name in another model is joined to the row, and a join can leave the row out.
  if (cells === NO_ROW && named && modelOf(label) !== modelOf(at.keyDimension))
    return (await read([])) === NO_ROW ? NO_ROW : null;
  if (cells === null || cells === NO_ROW) return cells;
  const leaving = cells.filter(({ column }) => columns.includes(column));
  const held = leaving.flatMap((cell) => (cell.masked ? [cell.column] : []));
  if (held.length > 0) return { held };
  const cell = cells.find(({ column }) => column === label);
  return {
    columns: leaving.map((each) => ({
      name: each.column,
      value: clearValue(each),
      type: each.type ?? null,
    })),
    ...(label !== undefined && {
      name: nameOf(
        label,
        cell === undefined || cell.masked ? undefined : clearValue(cell),
      ),
    }),
  };
}

const modelOf = (column: string) => column.slice(0, column.indexOf("."));

/** What a cell in the clear holds. An answer without the column is no empty value. */
function clearValue(cell: Cell): ShownColumn["value"] {
  if (cell.masked || cell.value === undefined)
    throw new Error("the read of the row left a column out");
  return leavingValue(cell.type, cell.value);
}

/** The name of a row from what its column holds; undefined where that is masked. */
function nameOf(
  dimension: string,
  value: ShownColumn["value"] | undefined,
): ShownName {
  const text = value == null ? "" : String(value);
  return {
    dimension,
    text: text.trim() === "" ? null : text,
    hidden: value === undefined,
  };
}

/** Where a row is read for its name: one of these datasets that holds the column. */
export const namedIn = (
  datasets: readonly string[],
  label: { dimension: string; datasets: readonly string[] } | undefined,
): { dataset: string; label: string } | undefined => {
  const dataset = datasets.find((each) => label?.datasets.includes(each));
  return dataset === undefined || label === undefined
    ? undefined
    : { dataset, label: label.dimension };
};

/**
 * What `label` calls each of these rows, as this person sees it, in one read through
 * the query service. A key without exactly one row has no name in it.
 */
export async function readRowNames(
  pool: Pick<Pool, "query">,
  queries: RowQueries,
  principal: Principal,
  requestId: string,
  { dataset, keyDimension }: Omit<RowAt, "key">,
  keys: readonly string[],
  label: string,
): Promise<ReadonlyMap<string, ShownName>> {
  const names = new Map<string, ShownName>();
  const possible = await possibleKeys(pool, keyDimension, [...new Set(keys)]);
  if (possible.length === 0) return names;
  const asked = new Set(possible);
  // Room to see that a key has more than one row.
  const limit = 2 * possible.length;
  let answer;
  try {
    answer = await unstoredQuery(queries)(
      principal,
      {
        dataset,
        aql: `explore { dimensions { row_key: ${keyDimension}, c0: ${label} } }`,
        input: {
          filters: [{ field: keyDimension, operator: "is", values: possible }],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
        limit,
        page_size: limit,
      },
      { requestId },
    );
  } catch (error) {
    if (!refusedByTag(error)) throw error;
    // The rows were checked before, so a name that is withheld is said to be hidden.
    return new Map(possible.map((key) => [key, nameOf(label, undefined)]));
  }
  // Cut off, so nobody can say which of the keys has a second row.
  if (answer.has_more) return names;
  const masked = new Set(answer.masked_fields?.map(({ field }) => field));
  if (masked.has("row_key")) return names;
  const { fields, records } = answer.result;
  const type = answer.columns.find(({ name }) => name === "c0")?.semantic_type;
  const twice = new Set<string>();
  for (const record of records) {
    const key = record[fields.indexOf("row_key")];
    const value = record[fields.indexOf("c0")];
    if (typeof key !== "string" || !asked.has(key) || value === undefined)
      continue;
    if (names.has(key)) twice.add(key);
    names.set(
      key,
      nameOf(label, masked.has("c0") ? undefined : leavingValue(type, value)),
    );
  }
  for (const key of twice) names.delete(key);
  return names;
}

/** A value as the person is shown it and the handler is given it. */
function leavingValue(
  type: QueryColumn["semantic_type"],
  value: QueryValue,
): ShownColumn["value"] {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value !== "string") return JSON.stringify(value);
  return type === "date" ? value.slice(0, 10) : value;
}

/**
 * The named columns of one row as a policy meets them, read as `cellsOf` reads them.
 * Each stands under its name without the model. One that is empty, or that they
 * see only masked, is left out. Null unless exactly one row has the key.
 */
export async function readActionRow(
  queries: RowQueries,
  principal: Principal,
  requestId: string,
  dataset: string,
  keyDimension: string,
  key: string,
  columns: readonly string[],
): Promise<Record<string, AttributeValue> | null> {
  async function one(asked: readonly string[]) {
    const cells = await cellsOf(
      queries,
      principal,
      requestId,
      { dataset, keyDimension, key },
      asked,
    );
    if (cells === null || cells === NO_ROW) return null;
    const row: Record<string, AttributeValue> = {};
    for (const cell of cells) {
      const value = cell.masked
        ? undefined
        : columnValue(cell.type, cell.value);
      if (value !== undefined)
        row[cell.column.slice(cell.column.indexOf(".") + 1)] = value;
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
