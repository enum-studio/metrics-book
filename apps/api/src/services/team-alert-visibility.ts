import type { Principal } from "../access/principal.js";
import type { Authorizer, AccessResource } from "../access/authorize.js";
import type { DatasetCatalog } from "./query.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import { readableAlertMetricSource } from "./alert-source.js";
import { resolvedRowRules } from "./row-scope.js";
import { ServiceError } from "./service-error.js";
import type { AlertFilter } from "./alert-fields.js";
import {
  maskedAlertFields,
  type AlertFieldDeps,
} from "./alert-field-access.js";
import {
  alone,
  hiddenFromAssistant,
  isAssistant,
  type AssistantAlertDeps,
} from "./assistant-alerts.js";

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
 * is withheld unless its sources are queryable and its fields still offered.
 * Stored literals on a row-scoped metric must themselves be among the reader's
 * allowed row-rule values. No query over the underlying rows proves a literal.
 */
export async function alertWithholding(
  deps: AlertFieldDeps & {
    datasets: DatasetCatalog;
    gitSha: string;
    catalog: {
      getMetric(
        principal: Principal,
        input: { name: string },
      ): Promise<Pick<MetricAnswer, "id" | "split_by">>;
    };
  },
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
  const visible = new Map<
    string,
    {
      fields: ReadonlySet<string>;
      scope: ReturnType<typeof resolvedRowRules>;
    }
  >();
  for (const metric of new Set(asked.map((rule) => rule.metric))) {
    if (!metric) continue;
    const source = await readableAlertMetricSource(
      deps.pool,
      deps.datasets,
      deps.gitSha,
      metric,
      deps.authorizer,
      principal,
    );
    if (!source) continue;
    try {
      const definition = await deps.catalog.getMetric(principal, {
        name: metric,
      });
      if (definition.id !== `metric:${metric}`) continue;
      // Source admission proves all row rules live on the primary dataset
      // and the published policy matches the API image.
      const scope = resolvedRowRules(
        deps.datasets,
        principal,
        datasetOf({ metric }),
      );
      if (source.rowScoped && scope.length === 0) continue;
      visible.set(metric, { fields: new Set(definition.split_by), scope });
    } catch (error) {
      if (!(error instanceof ServiceError && error.status === 404)) throw error;
    }
  }
  const masked = await maskedAlertFields(
    deps,
    principal,
    asked.flatMap((rule) => (rule.filters ?? []).map(({ field }) => field)),
  );
  return (rule) => {
    if (!rule.metric || !described.has(datasetOf(rule))) return true;
    if (!narrowed(rule)) return false;
    const access = visible.get(rule.metric);
    if (!access || (rule.by && !access.fields.has(rule.by))) return true;
    const filters = rule.filters ?? [];
    if (
      filters.some(
        ({ field }) => !access.fields.has(field) || masked.has(field),
      )
    )
      return true;
    if (!access.scope.length || !filters.length) return false;
    // Each scope constraint must be met and each literal must be covered.
    return (
      access.scope.some(({ field, values }) => {
        const filter = filters.find((entry) => entry.field === field);
        return (
          !filter ||
          filter.values.some((value) => !values.includes(String(value)))
        );
      }) ||
      filters.some(
        ({ field }) => !access.scope.some((entry) => entry.field === field),
      )
    );
  };
}

/**
 * What a list of team rules withholds from its reader, and which it leaves out
 * whole. An assistant is withheld a rule whose metric's value it may not see too,
 * and is not told at all of one the ceiling takes from it: one its person alone
 * is shown. What the person is withheld as well it reads as they do, so an editor
 * can still pause it. A person is left out none.
 */
export async function teamWithholding(
  deps: Parameters<typeof alertWithholding>[0] &
    Pick<AssistantAlertDeps, "queries">,
  principal: Principal,
  rules: readonly WithheldCandidate[],
): Promise<{
  withheld: (rule: WithheldCandidate) => boolean;
  left: (rule: WithheldCandidate) => boolean;
}> {
  const theirs = await alertWithholding(deps, principal, rules);
  if (!isAssistant(deps.authorizer, principal))
    return { withheld: theirs, left: () => false };
  const hidden = await hiddenFromAssistant(
    deps,
    principal,
    rules.map(({ metric }) => metric),
  );
  const withheld = (rule: WithheldCandidate) =>
    theirs(rule) || (rule.metric !== null && hidden.has(rule.metric));
  const asked = rules.filter(withheld);
  if (asked.length === 0) return { withheld, left: () => false };
  const mine = await alertWithholding(deps, alone(principal), asked);
  return { withheld, left: (rule) => withheld(rule) && !mine(rule) };
}
