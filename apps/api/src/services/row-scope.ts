import { createHash } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "./freshness.js";
import { assignedTexts, type Principal } from "../access/principal.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { unstoredQuery } from "./query-unstored.js";
import { notFound, ServiceError } from "./service-error.js";

const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/u);
const qualified = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}$/u);
export const rowRule = z.strictObject({
  field: qualified,
  attribute: identifier,
  table: qualified,
  column: identifier,
});
export type RowRule = Pick<z.infer<typeof rowRule>, "field" | "attribute"> &
  Partial<Pick<z.infer<typeof rowRule>, "table" | "column">>;
export const rowJoin = z.strictObject({
  from_table: qualified,
  from_column: identifier,
  to_table: qualified,
  to_column: identifier,
});
export type RowJoin = z.infer<typeof rowJoin>;
export function resolvedRowRules(
  catalog: DatasetCatalog,
  principal: Principal,
  dataset: string,
) {
  return (catalog.rowRules?.(dataset) ?? []).map((rule) => ({
    ...rule,
    values: [
      ...new Set(assignedTexts(principal.attributes, rule.attribute)),
    ].sort(),
  }));
}
export function rowScopeFingerprint(
  catalog: DatasetCatalog,
  principal: Principal,
  dataset: string,
): string | null {
  const rules = resolvedRowRules(catalog, principal, dataset);
  if (!rules.length) return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        dataset,
        catalog.semanticSourceDigest ?? null,
        rules.map(({ field, attribute, table, column, values }) => [
          field,
          attribute,
          table,
          column,
          values,
        ]),
        catalog.rowJoins?.(dataset) ?? [],
      ]),
    )
    .digest("hex");
}
/** The published semantic catalog and the API image must agree before protected data is used. */
export async function publishedRowPolicies(
  pool: Queryable,
  catalog: DatasetCatalog,
  datasets: readonly string[],
) {
  const { rows } = await pool.query<{
    name: string;
    scoped: unknown;
    digest: string | null;
  }>(
    "select name,attrs->'row_scoped' as scoped,attrs->>'semantic_source_digest' as digest from catalog_node where kind='dataset' and layer='semantic' and id=any($1::text[])",
    [datasets.map((name) => `dataset:${name}`)],
  );
  const result = new Map<
    string,
    {
      protected: boolean;
      matches: boolean;
      /** Both say that no rule is on it. False also where one of them does not say. */
      open: boolean;
    }
  >();
  for (const name of datasets) {
    const live = rows.find((row) => row.name === name);
    const baked = Boolean(catalog.rowRules?.(name).length);
    const protectedSource =
      baked ||
      (live?.scoped !== undefined &&
        live.scoped !== null &&
        live.scoped !== false);
    result.set(name, {
      protected: protectedSource,
      open:
        !protectedSource &&
        catalog.rowRules !== undefined &&
        live?.scoped === false,
      matches:
        !protectedSource ||
        (baked &&
          live?.scoped === true &&
          typeof catalog.semanticSourceDigest === "string" &&
          live.digest === catalog.semanticSourceDigest),
    });
  }
  return result;
}

export function rowNarrowAllowed(
  catalog: DatasetCatalog,
  principal: Principal,
  datasets: readonly string[],
  narrow: Readonly<Record<string, string>>,
): boolean {
  return datasets.every((dataset) =>
    resolvedRowRules(catalog, principal, dataset).every(
      ({ field, values }) =>
        Object.hasOwn(narrow, field) &&
        values.some((value) => value === narrow[field]),
    ),
  );
}
/** A reader's row rule as record narrows meet it: one of `keys` must hold an allowed value. */
export type NarrowRowRule = {
  keys: readonly string[];
  values: readonly string[];
};

/**
 * The fields the published catalog binds each breakdown name of a metric to,
 * across every catalog node of the metric: a period record's split keys.
 */
export async function splitBindings(
  pool: Queryable,
  metric: string | null | undefined,
): Promise<Map<string, Set<string>>> {
  const bound = new Map<string, Set<string>>();
  if (metric === null || metric === undefined) return bound;
  const { rows } = await pool.query<{ key: string; field: string }>(
    `select b.key,b.value as field from catalog_node n
      cross join lateral jsonb_each_text(case when jsonb_typeof(n.attrs->'values'->'breakdowns')='object'
        then n.attrs->'values'->'breakdowns' else '{}'::jsonb end) b
      where n.kind='metric' and n.layer='semantic' and n.name=$1 and n.dataset is not null`,
    [metric],
  );
  for (const { key, field } of rows)
    bound.set(key, (bound.get(key) ?? new Set()).add(field));
  return bound;
}

/**
 * The reader's row rules on these datasets, each with the narrow keys it
 * constrains. An annotation narrows by qualified fields, so a rule constrains
 * the key named like its field. A period record splits by the metric's
 * breakdown names, so a rule constrains the breakdown the published catalog
 * binds to its field. The catalog decides that, never the record or the
 * request. A breakdown bound to a field without its model maps to no rule: a
 * dataset name can equal a model name, so qualifying it could match a
 * different field. A rule with no key hides every narrow. A split key the
 * metric's nodes bind to different fields refuses the read, since no one
 * mapping holds.
 */
export async function recordNarrowRules(
  pool: Queryable,
  catalog: DatasetCatalog,
  principal: Principal,
  datasets: readonly string[],
  split: {
    metric: string | null | undefined;
    keys: readonly string[];
  } | null,
): Promise<NarrowRowRule[]> {
  const rules = datasets.flatMap((dataset) =>
    resolvedRowRules(catalog, principal, dataset),
  );
  if (!rules.length) return [];
  if (split === null)
    return rules.map(({ field, values }) => ({ keys: [field], values }));
  const bound = await splitBindings(pool, split.metric);
  if (split.metric !== null && split.metric !== undefined) {
    const conflicted = split.keys.find(
      (key) => (bound.get(key)?.size ?? 0) > 1,
    );
    const rule =
      "a split key binds to one field in every catalog node of the metric";
    if (conflicted !== undefined)
      throw new ServiceError(
        409,
        "records.split_binding_conflict",
        `narrow: ${rule}`,
        undefined,
        {
          field: "narrow",
          value: conflicted,
          rule,
          suggestion: `Bind the breakdown ${conflicted} of ${split.metric} to the same model field in every dataset that holds the metric, deploy, then read again.`,
        },
      );
  }
  return rules.map(({ field, values }) => ({
    keys: [...bound]
      .filter(([, fields]) => fields.size === 1 && fields.has(field))
      .map(([key]) => key),
    values,
  }));
}

/** Whether a record's narrow meets every rule: a total meets none. */
export function narrowMeetsRules(
  rules: readonly NarrowRowRule[],
  narrow: Readonly<Record<string, string>>,
): boolean {
  return rules.every(({ keys, values }) =>
    keys.some(
      (key) =>
        Object.hasOwn(narrow, key) &&
        values.some((value) => value === narrow[key]),
    ),
  );
}

/**
 * A row-scope check's receipt: which entity keys the row rules let a
 * principal see, in any period. Only visibleEntityKeys mints one, for one
 * principal, dataset and entity-key query, and the query service honours it
 * once, so no other caller can lift a page export's pinned periods.
 */
export type RowScopeCheck = { readonly kind: "row_scope_check" };
const rowScopeChecks = new WeakMap<
  object,
  { principal: Principal; dataset: string; aql: string }
>();

/** Whether the receipt is one visibleEntityKeys minted for exactly this query; spends it. */
export function spendRowScopeCheck(
  receipt: RowScopeCheck | undefined,
  principal: Principal,
  dataset: string,
  aql: string,
): boolean {
  if (receipt === undefined) return false;
  const minted = rowScopeChecks.get(receipt);
  rowScopeChecks.delete(receipt);
  return (
    minted?.principal === principal &&
    minted.dataset === dataset &&
    minted.aql === aql
  );
}

export async function visibleEntityKeys(
  queries: Pick<QueryService, "queryDataset" | "queryPageDataset">,
  catalog: DatasetCatalog,
  principal: Principal,
  datasets: readonly string[],
  dimension: string,
  keys: readonly string[],
): Promise<Set<string>> {
  let visible = new Set(keys);
  if (!qualified.safeParse(dimension).success || !datasets.length)
    return new Set();
  for (const dataset of new Set(datasets)) {
    if (!visible.size) break;
    const rules = resolvedRowRules(catalog, principal, dataset);
    if (!rules.length) continue;
    if (rules.some(({ values }) => !values.length)) return new Set();
    if (visible.size > 200) throw notFound("not_found");
    // Which keys the row rules let this principal see, in any period: a page
    // export's pinned periods would hide a record whose entity has no rows in them.
    const aql = `explore { dimensions { entity_key: ${dimension} } }`;
    const rowScopeCheck = Object.freeze({ kind: "row_scope_check" as const });
    rowScopeChecks.set(rowScopeCheck, { principal, dataset, aql });
    const response = await unstoredQuery(queries)(
      principal,
      {
        dataset,
        aql,
        input: {
          filters: [{ field: dimension, operator: "is", values: [...visible] }],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
        limit: 201,
        page_size: 201,
      },
      { rowScopeCheck },
    );
    if (
      response.has_more ||
      response.next_cursor !== null ||
      response.result.fields.length !== 1 ||
      response.result.fields[0] !== "entity_key"
    )
      throw notFound("not_found");
    const permitted = new Set(
      response.result.records.flatMap(([key]) =>
        typeof key === "string"
          ? [key]
          : typeof key === "number" && Number.isSafeInteger(key)
            ? [String(key)]
            : [],
      ),
    );
    visible = new Set([...visible].filter((key) => permitted.has(key)));
  }
  return visible;
}
