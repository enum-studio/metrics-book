/**
 * What a person's assistant is told of alerts. An alert fires for the person, who
 * may see its value, so an assistant that may not could make one and watch whether
 * it fires. So it makes none about a metric whose value the ceiling takes from it,
 * and reads nothing of one: the alert, its notices and its count are left out whole
 * (docs/decisions/access.md). What the person alone may not see either stays as
 * they are told it themselves, and a person is told what they were told before.
 */
import type { AccessResource, Authorizer } from "../access/authorize.js";
import { decideTags, InvalidPolicyTag } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import {
  maskedAlertFields,
  type AlertFieldDeps,
} from "./alert-field-access.js";
import type { Queryable } from "./freshness.js";
import { catalogTags, invalidPolicyTagRefusal } from "./query-masking.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { notFound, unavailable } from "./service-error.js";

export type AssistantAlertDeps = {
  pool: Queryable;
  authorizer: Authorizer;
  datasets: DatasetCatalog;
  /** The query service's. Without it an assistant is told of no metric a tag may withhold. */
  queries?: Pick<QueryService, "metricReading"> | undefined;
};

/** Whether this caller is asked about a second time, as somebody's assistant. */
export const isAssistant = (authorizer: Authorizer, principal: Principal) =>
  authorizer.forAssistant?.(principal) === true;

/**
 * The same person with no sign-in given away, whom the ceiling is never asked
 * about. It says what an assistant's person may see themselves, and nothing is
 * ever answered to it.
 */
export const alone = (principal: Principal): Principal => {
  const person: Principal = { ...principal, nobody_calls: true };
  delete person.connection;
  return person;
};

/**
 * The tags the ceiling takes from this assistant: masked for it, and not for its
 * person alone. None for a person.
 */
export async function tagsTaken(
  authorizer: Authorizer,
  principal: Principal,
  tags: readonly string[],
): Promise<Set<string>> {
  if (!isAssistant(authorizer, principal) || tags.length === 0)
    return new Set();
  try {
    const [theirs, mine] = await Promise.all([
      decideTags(authorizer, principal, tags),
      decideTags(authorizer, alone(principal), tags),
    ]);
    return new Set([...theirs.masked].filter((tag) => !mine.masked.has(tag)));
  } catch (cause) {
    throw cause instanceof InvalidPolicyTag
      ? invalidPolicyTagRefusal(cause)
      : unavailable(cause);
  }
}

/**
 * The filtered fields the ceiling takes from this assistant, which tell of a value
 * as the metric does. None for a person.
 */
export async function fieldsTaken(
  deps: AlertFieldDeps,
  principal: Principal,
  fields: readonly string[],
): Promise<Set<string>> {
  if (!isAssistant(deps.authorizer, principal)) return new Set();
  const theirs = await maskedAlertFields(deps, principal, fields);
  if (theirs.size === 0) return theirs;
  const mine = await maskedAlertFields(deps, alone(principal), [...theirs]);
  return new Set([...theirs].filter((field) => !mine.has(field)));
}

/**
 * Those of these metrics, as `dataset.metric`, whose value the ceiling takes from
 * this assistant: its person alone may see it in the clear, and it may not. Empty
 * for a person.
 *
 * The ceiling reaches a value by its dataset or by a tag, so both are asked first.
 * Where it takes neither, no metric is compiled and anfra is not asked.
 */
export async function hiddenFromAssistant(
  deps: AssistantAlertDeps,
  principal: Principal,
  metrics: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const hidden = new Set<string>();
  const { authorizer, datasets, queries, pool } = deps;
  if (!isAssistant(authorizer, principal)) return hidden;
  const asked = [
    ...new Set(metrics.filter((metric): metric is string => Boolean(metric))),
  ];
  if (asked.length === 0) return hidden;
  const datasetOf = (metric: string) => metric.split(".")[0] ?? "";
  const resources: AccessResource[] = [];
  for (const id of new Set(asked.map(datasetOf))) {
    const attr = datasets.names().includes(id)
      ? await datasets.attributes(id)
      : null;
    if (attr !== null) resources.push({ kind: "dataset", id, attr });
  }
  const [theirs, mine] = await Promise.all([
    authorizer.authorize(principal, "query", resources),
    authorizer.authorize(alone(principal), "query", resources),
  ]);
  const open = new Set<string>();
  const taken = new Set<string>();
  resources.forEach(({ id }, index) => {
    if (theirs[index] === true) open.add(id);
    else if (mine[index] === true) taken.add(id);
  });
  for (const metric of asked)
    if (taken.has(datasetOf(metric))) hidden.add(metric);
  const rest = asked.filter((metric) => open.has(datasetOf(metric)));
  if (rest.length === 0) return hidden;
  const tags = await tagsTaken(authorizer, principal, await catalogTags(pool));
  if (tags.size === 0) return hidden;
  for (const metric of rest)
    if (await takenByTag(deps, queries, principal, metric)) hidden.add(metric);
  return hidden;
}

/** Whether a tag the ceiling takes keeps this metric's value from the assistant. */
async function takenByTag(
  { pool }: AssistantAlertDeps,
  queries: AssistantAlertDeps["queries"],
  principal: Principal,
  metric: string,
): Promise<boolean> {
  // With nothing that can tell, none is told of.
  if (queries?.metricReading === undefined) return true;
  // A metric the catalog no longer holds has no value anybody is shown.
  const { rows } = await pool.query(
    "select 1 from catalog_node where kind='metric' and id=$1",
    [`metric:${metric}`],
  );
  if (rows.length === 0) return false;
  const [dataset = "", name = ""] = metric.split(".");
  const read = async (who: Principal) =>
    (await queries.metricReading?.(who, dataset, name))?.refusal === null;
  return !(await read(principal)) && (await read(alone(principal)));
}

/**
 * Refuses, as a metric that is not there, an assistant's alert on one whose value
 * the ceiling takes from it. The caller has decided that the alert's source is
 * theirs.
 */
export async function refuseWithheldFromAssistant(
  deps: AssistantAlertDeps,
  principal: Principal,
  metric: string,
): Promise<void> {
  if ((await hiddenFromAssistant(deps, principal, [metric])).size > 0)
    throw notFound("metric_not_found");
}
