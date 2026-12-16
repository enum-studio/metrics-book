import type { Authorizer } from "../access/authorize.js";
import { decideTags, InvalidPolicyTag } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import {
  AlertFilterValueError,
  filterClauses,
  type AlertFilter,
} from "./alert-fields.js";
import type { ReadPool } from "./catalog.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import type { Queryable } from "./freshness.js";
import { dimensionTags, invalidPolicyTagRefusal } from "./query-masking.js";
import { readSnapshot } from "./read-snapshot.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

export type AlertFieldDeps = {
  pool: ReadPool & Queryable;
  authorizer: Authorizer;
};

/**
 * The fields of `fields` the principal may not read in the clear, by the one
 * definition of "masked" a query and a page's figures use: the tags
 * dimensionTags reads in one snapshot, decided in one Cerbos call. A field
 * carrying a masked or unfit tag is masked, and so is one whose lineage the
 * served run flags. A field the catalog does not list takes its model's tags,
 * so a name it cannot place fails closed. No tag in the catalog: none is.
 */
export async function maskedAlertFields(
  deps: AlertFieldDeps,
  principal: Principal,
  fields: readonly string[],
): Promise<Set<string>> {
  const asked = [...new Set(fields)];
  if (asked.length === 0) return new Set();
  const tags = await readSnapshot(deps.pool, (db) => dimensionTags(db, asked));
  if (tags === null) return new Set();
  const found = asked.map((field) => ({ field, carried: tags.get(field) }));
  const decision = await decideTags(
    deps.authorizer,
    principal,
    found.flatMap(({ carried }) =>
      carried === undefined || carried.lineage
        ? []
        : [...carried.tags, ...carried.unfit],
    ),
  ).catch((error: unknown) => {
    throw error instanceof InvalidPolicyTag
      ? invalidPolicyTagRefusal(error)
      : unavailable(error);
  });
  return new Set(
    found.flatMap(({ field, carried }) =>
      carried === undefined ||
      carried.lineage ||
      [...carried.tags, ...carried.unfit].some((tag) =>
        decision.masked.has(tag),
      )
        ? [field]
        : [],
    ),
  );
}

/** Each field's catalog type, null for one the catalog does not hold. */
export async function alertFieldTypes(
  db: Queryable,
  fields: readonly string[],
): Promise<Map<string, string | null>> {
  if (fields.length === 0) return new Map();
  const { rows } = await db.query<{ id: string; type: string | null }>(
    "select id, attrs->>'type' as type from catalog_node where kind = 'dimension' and id = any($1::text[])",
    [fields.map((field) => `dimension:${field}`)],
  );
  return new Map(
    fields.map((field) => [
      field,
      rows.find((row) => row.id === `dimension:${field}`)?.type ?? null,
    ]),
  );
}

/**
 * Refuses a personal or team rule whose filters or breakdown the writer may
 * not use: a field masked for them is hidden as the metric is (rule 2 of the
 * spec), then a field the metric cannot be broken down by is a 400, then a
 * value its field's type cannot take is a 400.
 */
export async function checkAlertFields(
  deps: AlertFieldDeps,
  principal: Principal,
  metric: Pick<MetricAnswer, "split_by">,
  filters: readonly AlertFilter[],
  by: string | null | undefined,
) {
  const asked = [
    ...filters.map((filter) => ({ field: filter.field, at: "filters" })),
    ...(by ? [{ field: by, at: "by" }] : []),
  ];
  if (asked.length === 0) return;
  const masked = await maskedAlertFields(
    deps,
    principal,
    asked.map((entry) => entry.field),
  );
  if (masked.size > 0) throw notFound("metric_not_found");
  const offered = metric.split_by ?? [];
  const unknown = asked.find((entry) => !offered.includes(entry.field));
  if (unknown)
    throw new ServiceError(
      400,
      "invalid_body",
      "Filter and break down by a dimension the metric can be broken down by.",
      undefined,
      {
        field: unknown.at,
        value: unknown.field,
        rule: "a breakdown of the metric's Values block",
        suggestion: offered.length
          ? `Use one of ${offered.slice(0, 20).join(", ")}.`
          : "This metric has no breakdowns; leave out filters and by.",
      },
    );
  try {
    filterClauses(
      filters,
      await alertFieldTypes(
        deps.pool,
        filters.map((filter) => filter.field),
      ),
    );
  } catch (error) {
    if (!(error instanceof AlertFilterValueError)) throw error;
    throw new ServiceError(
      400,
      "invalid_body",
      `A value of ${error.field} is not of its type, ${error.type ?? "text"}.`,
      undefined,
      {
        field: "filters",
        value: String(error.value),
        rule: `${error.field} is of type ${error.type ?? "text"}`,
        suggestion:
          error.type === "date"
            ? "Send a day as YYYY-MM-DD."
            : error.type === "number"
              ? "Send a number, such as 3 or -2.5."
              : error.type === "truefalse"
                ? "Send true or false."
                : error.type === "datetime"
                  ? "Filter on this field's day instead: a moment cannot be matched exactly."
                  : "Send the value as its text.",
      },
    );
  }
}
