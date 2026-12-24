/**
 * What a person's assistant is told of alerts. An alert fires for the person, who
 * may see its value, so an assistant that may not could make one and watch whether
 * it fires. So it makes none about a metric whose value is withheld from it, and
 * reads nothing of one: the alert, its notices and its count are left out whole
 * (docs/decisions/access.md). A person is told what they were told before.
 */
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { Queryable } from "./freshness.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { notFound, unavailable } from "./service-error.js";

export type AssistantAlertDeps = {
  pool: Queryable;
  authorizer: Authorizer;
  datasets: DatasetCatalog;
  /** The query service's. Without it an assistant is told of no metric. */
  queries?: Pick<QueryService, "metricReading"> | undefined;
};

/** Whether this caller is asked about a second time, as somebody's assistant. */
export const isAssistant = (authorizer: Authorizer, principal: Principal) =>
  authorizer.forAssistant?.(principal) === true;

/**
 * Those of these metrics, as `dataset.metric`, that this assistant may not see in
 * the clear: its dataset is not theirs to query, or its own value is masked.
 * Empty for a person.
 */
export async function hiddenFromAssistant(
  deps: AssistantAlertDeps,
  principal: Principal,
  metrics: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (!isAssistant(deps.authorizer, principal)) return hidden;
  for (const metric of new Set(metrics)) {
    if (!metric) continue;
    if (!(await readable(deps, principal, metric))) hidden.add(metric);
  }
  return hidden;
}

async function readable(
  { pool, authorizer, datasets, queries }: AssistantAlertDeps,
  principal: Principal,
  metric: string,
): Promise<boolean> {
  const [dataset = "", name = ""] = metric.split(".");
  const attr = datasets.names().includes(dataset)
    ? await datasets.attributes(dataset)
    : null;
  if (attr === null) return false;
  const resource: AccessResource = { kind: "dataset", id: dataset, attr };
  const [mayQuery] = await authorizer.authorize(principal, "query", [resource]);
  if (mayQuery !== true || queries?.metricReading === undefined) return false;
  // A metric the catalog no longer holds cannot be compiled, so it is not asked.
  const { rows } = await pool.query(
    "select 1 from catalog_node where kind='metric' and id=$1",
    [`metric:${metric}`],
  );
  if (rows.length === 0) return false;
  const reading = await queries.metricReading(principal, dataset, name);
  return reading.refusal === null;
}

/**
 * Refuses, as a metric that is not there, an assistant's alert on one it may not
 * see in the clear. The caller has decided that the alert's source is theirs.
 */
export async function refuseWithheldFromAssistant(
  deps: AssistantAlertDeps,
  principal: Principal,
  metric: string,
): Promise<void> {
  if (!isAssistant(deps.authorizer, principal)) return;
  if (deps.queries?.metricReading === undefined) throw unavailable();
  if (!(await readable(deps, principal, metric)))
    throw notFound("metric_not_found");
}
