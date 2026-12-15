import type { Pool } from "pg";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogRecordType } from "../access/page-catalog.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { ReadPool } from "./catalog.js";
import type { QueryService } from "./query.js";
import {
  metricReading,
  type MetricReading,
  type TagPolicies,
} from "./query-masking.js";
import { readSnapshot } from "./read-snapshot.js";
import { ServiceError, unavailable } from "./service-error.js";

/**
 * Who may read and set a metric's targets: those who may see the metric's own
 * value. A target says about as much as the value it is set for, and no plan
 * of a query stands behind it, so every read and write of one asks here
 * (docs/decisions/budgets.md, "A target follows its metric's value").
 */
export type TargetAccess = (
  principal: Principal,
  /** The bare name a target holds. */
  metric: string,
) => Promise<MetricReading>;

/** The record types whose records are targets: one value for a metric and a period. */
export const holdsTargets = (
  type: Pick<CatalogRecordType, "attach"> | undefined,
) => type?.attach?.date === "period";

/** Both lists of every decision one read made. */
export const joinedMasking = (
  ...audits: (MaskingAudit | undefined)[]
): MaskingAudit | undefined => {
  const made = audits.filter((audit) => audit !== undefined);
  if (made.length === 0) return undefined;
  const all = (key: keyof MaskingAudit) =>
    [...new Set(made.flatMap((audit) => audit[key]))].sort();
  return { unmasked: all("unmasked"), masked: all("masked") };
};

/**
 * Decides a metric's value for its targets. A target holds the metric's bare
 * name, which is one dataset's alone. The caller has already decided that the
 * reader may query that dataset. It throws when the catalog, Cerbos or anfra
 * cannot answer, and never allows.
 */
export function createTargetAccess(deps: {
  pool: Pick<Pool, "query"> & ReadPool;
  authorizer: Authorizer;
  tagPolicies?: TagPolicies;
  /** Decides with the query service's kept catalog and proof; without it a project with policy tags has no answer. */
  queries?: Pick<QueryService, "metricReading">;
}): TargetAccess {
  const { pool, authorizer, tagPolicies, queries } = deps;
  return async (principal, metric) => {
    const { rows } = await pool.query<{ dataset: string | null }>(
      "select dataset from catalog_node where kind='metric' and id='metric:' || dataset || '.' || name and name=$1",
      [metric],
    );
    const dataset = rows[0]?.dataset;
    if (dataset === undefined || dataset === null) throw unavailable();
    if (queries?.metricReading)
      return queries.metricReading(principal, dataset, metric);
    return readSnapshot(pool, (db) =>
      metricReading(
        {
          db,
          authorizer,
          ...(tagPolicies !== undefined && { policies: tagPolicies }),
          principal,
          key: undefined,
          unavailable,
        },
        dataset,
        metric,
      ),
    );
  };
}

/** The refusal to read a metric's targets, with the code and the tag its value is refused by. */
export const targetReadRefusal = (refused: ServiceError, metric: string) =>
  withheld(
    refused,
    metric,
    `You cannot see the targets of ${metric}, because its value is withheld from you.`,
  );

/** The refusal to set a target, with the code and the tag its metric's value is refused by. */
export const targetWriteRefusal = (refused: ServiceError, metric: string) =>
  withheld(
    refused,
    metric,
    `You cannot set a target for ${metric}, because its value is withheld from you.`,
  );

const withheld = (refused: ServiceError, metric: string, message: string) =>
  new ServiceError(403, refused.code, message, undefined, {
    field: "metric",
    ...(refused.value !== null && { value: refused.value }),
    ...(refused.rule !== null && { rule: refused.rule }),
    suggestion: `Ask an admin for access to the value of ${metric}.`,
  });
