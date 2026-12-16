import type { Principal } from "../access/principal.js";
import type { Authorizer, AccessResource } from "../access/authorize.js";
import type { DatasetCatalog } from "./query.js";
import type { AlertFilter } from "./alert-fields.js";
import {
  maskedAlertFields,
  type AlertFieldDeps,
} from "./alert-field-access.js";

/** Team membership exposes the rule's existence, never hidden metric metadata. */
export async function describedAlertDatasets(
  principal: Principal,
  metrics: string[],
  datasets: DatasetCatalog,
  authorizer: Authorizer,
) {
  const resources: AccessResource[] = [];
  for (const id of new Set(metrics.map((metric) => metric.split(".")[0]))) {
    if (!id || !datasets.names().includes(id)) continue;
    const attr = await datasets.attributes(id);
    if (attr) resources.push({ kind: "dataset", id, attr });
  }
  const allowed = await authorizer.authorize(principal, "describe", resources);
  return new Set(
    resources
      .filter((_, index) => allowed[index])
      .map((resource) => resource.id),
  );
}

/** What a reader's view of a team rule, or of one of its snapshots, depends on. */
export type WithheldCandidate = {
  metric: string | null;
  filters?: readonly AlertFilter[] | null;
  by?: string | null;
};

/**
 * Whether a team rule, or a snapshot of one, is withheld from this reader: one
 * metric, condition, filters and breakdown, all or nothing. A reader who may
 * not describe its dataset never sees it. A rule with filters or a breakdown
 * is about the dataset's rows, and a filter value can be personal data, so it
 * is withheld from a reader who may not query the dataset, and from one who
 * sees any of its filter fields masked (maskedAlertFields). One describe call,
 * one query call and one tag decision cover every rule given. Team list,
 * readOne, latest_change, history and notification settings all ask this.
 */
export async function alertWithholding(
  deps: AlertFieldDeps & { datasets: DatasetCatalog },
  principal: Principal,
  rules: readonly WithheldCandidate[],
): Promise<(rule: WithheldCandidate) => boolean> {
  const datasetOf = (rule: WithheldCandidate) =>
    rule.metric?.split(".")[0] ?? "";
  const narrowed = (rule: WithheldCandidate) =>
    (rule.filters?.length ?? 0) > 0 || Boolean(rule.by);
  const metrics = rules.flatMap((rule) => (rule.metric ? [rule.metric] : []));
  const described = await describedAlertDatasets(
    principal,
    metrics,
    deps.datasets,
    deps.authorizer,
  );
  const asked = rules.filter(
    (rule) => narrowed(rule) && described.has(datasetOf(rule)),
  );
  const resources: AccessResource[] = [];
  for (const id of new Set(asked.map(datasetOf))) {
    const attr = await deps.datasets.attributes(id);
    if (attr) resources.push({ kind: "dataset", id, attr });
  }
  const allowed =
    resources.length === 0
      ? []
      : await deps.authorizer.authorize(principal, "query", resources);
  const queried = new Set(
    resources.filter((_, index) => allowed[index]).map(({ id }) => id),
  );
  const masked = await maskedAlertFields(
    deps,
    principal,
    asked.flatMap((rule) => (rule.filters ?? []).map(({ field }) => field)),
  );
  return (rule) =>
    !rule.metric ||
    !described.has(datasetOf(rule)) ||
    (narrowed(rule) &&
      (!queried.has(datasetOf(rule)) ||
        (rule.filters ?? []).some(({ field }) => masked.has(field))));
}
