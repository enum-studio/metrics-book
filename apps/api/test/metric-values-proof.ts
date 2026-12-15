import type { Pool } from "pg";
import type { Authorizer } from "../src/access/authorize.js";
import type { TagPolicies } from "../src/services/query-masking.js";
import { metricReading } from "../src/services/query-masking.js";
import { type QueryService, ServiceError } from "../src/services/query.js";

/**
 * The query service's decision on a metric's value, on the test's own catalog
 * and Cerbos. Only anfra's part is fixed: the SQL it compiles the metric to.
 * query-masking_security_test.ts runs the whole of it.
 */
export function provenValues(deps: {
  pool: Pool;
  authorizer: Authorizer;
  /** The published policies of policy tags; the catalog's by default. */
  policies?: TagPolicies;
  sql?: string;
}): Pick<QueryService, "queryDataset" | "metricReading"> {
  const {
    pool,
    authorizer,
    policies,
    sql = "select sum(t.amount) as value from marts.fct_targets_fixture as t",
  } = deps;
  return {
    queryDataset: () => Promise.reject(new Error("No query runs")),
    metricReading: (principal, dataset, metric) =>
      metricReading(
        {
          db: pool,
          authorizer,
          ...(policies && { policies }),
          principal,
          key: undefined,
          unavailable: () => new ServiceError(503, "unavailable", "Try again."),
          compile: () => Promise.resolve(sql),
        },
        dataset,
        metric,
      ),
  };
}
