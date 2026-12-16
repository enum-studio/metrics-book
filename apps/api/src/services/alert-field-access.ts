import type pg from "pg";
import type { Authorizer } from "../access/authorize.js";
import { decideTags } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { AlertFilter } from "./alert-fields.js";
import { nodeAttrs, type MetricAnswer } from "./catalog-shapes.js";
import { notFound, ServiceError } from "./service-error.js";

/**
 * The fields of `fields` the principal may not read in the clear: one a policy
 * tag masks or denies for them, one whose lineage is untagged, and, with
 * `missing`, one the catalog does not hold. One decision for all their tags.
 */
export async function maskedAlertFields(
  pool: Pick<pg.Pool, "query">,
  authorizer: Authorizer,
  principal: Principal,
  dataset: string,
  fields: readonly string[],
  missing: "masked" | "unknown",
): Promise<Set<string>> {
  const asked = [...new Set(fields)];
  if (asked.length === 0) return new Set();
  const rows = await pool.query<{ id: string; attrs: unknown }>(
    "select id, attrs from catalog_node where kind = 'dimension' and $1 = any(datasets) and id = any($2::text[])",
    [dataset, asked.map((field) => `dimension:${field}`)],
  );
  const found = new Map(
    rows.rows.map((row) => [
      row.id.slice("dimension:".length),
      nodeAttrs.parse(row.attrs ?? {}),
    ]),
  );
  const tags = [...found.values()].flatMap((attrs) => [
    ...attrs.policy_tags,
    ...attrs.policy_tags_unfit,
  ]);
  const decision = await decideTags(authorizer, principal, tags);
  return new Set(
    asked.filter((field) => {
      const attrs = found.get(field);
      if (attrs === undefined) return missing === "masked";
      return (
        attrs.policy_tags_lineage_untagged != null ||
        [...attrs.policy_tags, ...attrs.policy_tags_unfit].some((tag) =>
          decision.masked.has(tag),
        )
      );
    }),
  );
}

/**
 * Refuses a personal or team rule whose filters or breakdown the writer may
 * not use: a field masked for them is hidden as the metric is (rule 2 of the
 * spec), then a field the metric cannot be broken down by is a 400.
 */
export async function checkAlertFields(
  deps: { pool: Pick<pg.Pool, "query">; authorizer: Authorizer },
  principal: Principal,
  dataset: string,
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
    deps.pool,
    deps.authorizer,
    principal,
    dataset,
    asked.map((entry) => entry.field),
    "unknown",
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
}
