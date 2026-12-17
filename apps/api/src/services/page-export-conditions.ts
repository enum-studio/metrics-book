import type { Principal } from "../access/principal.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import { periodScalarAql } from "./page-plan.js";
import { ServiceError } from "./service-error.js";

type ExportScope = NonNullable<Principal["page_export"]>;

/**
 * The datasets a page export may query: its blocks' query datasets, its
 * records' sources, its alerts' sources and its records' attachment sources.
 * The query service refuses any other dataset for a page export principal.
 */
export function exportDatasets(scope: ExportScope): Set<string> {
  return new Set([
    ...scope.query_datasets,
    ...Object.values(scope.record_sources).flat(),
    ...Object.values(scope.alert_sources),
    ...Object.values(scope.attachment_sources ?? {}).flatMap((metrics) =>
      Object.values(metrics).flat(),
    ),
  ]);
}

/** The refusal of a query outside a page export, the same from the page read and the query service. */
export function outsideExport(dataset: string, rule: string): ServiceError {
  return new ServiceError(
    403,
    "forbidden",
    "This export may read only its own datasets, with its own filters.",
    undefined,
    {
      field: "dataset",
      value: dataset,
      rule,
      suggestion: "Export the page again from the page itself.",
    },
  );
}

type WaterfallQuery = { aql: string; metrics: readonly string[] };

/** Rebuild the whole query from a single grant's approved measure expressions,
 * date field and range. A withheld measure can be omitted from the query. */
export function waterfallCondition(
  scope: ExportScope,
  dataset: string,
  { aql, metrics }: WaterfallQuery,
): string | undefined {
  if (!metrics.length || new Set(metrics).size !== metrics.length)
    return undefined;
  for (const entry of scope.conditions) {
    if (entry.dataset !== dataset) continue;
    for (const grant of entry.waterfall ?? []) {
      if (!metrics.every((metric) => grant.metrics.includes(metric))) continue;
      const { date, range } = grant;
      if (periodScalarAql(metrics, date, range) === aql)
        return `(${date} >= @${range.start} and ${date} <= @${range.end})`;
    }
  }
  return undefined;
}

/**
 * The export's pinned conditions for a dataset added to a query's input: a
 * page export principal reads only the periods its page shows, where the export
 * pins any for that dataset. The page read
 * and the query service both add them with this, so no caller can leave them
 * out (docs/security/threat_model.md, page exports). A pinned condition the
 * input already carries is not added twice; it applies either way.
 */
export function withPinnedPeriods(
  scope: ExportScope,
  dataset: string,
  input: QueryTransforms | undefined,
  waterfall?: WaterfallQuery,
): QueryTransforms {
  const transforms = input ?? {
    filters: [],
    conditions: [],
    sorts: [],
    dateDrills: [],
  };
  const carried = new Set(transforms.conditions.map(({ expr }) => expr));
  const exact =
    waterfall === undefined
      ? undefined
      : waterfallCondition(scope, dataset, waterfall);
  const periods =
    exact === undefined
      ? scope.conditions
          .filter((entry) => entry.dataset === dataset)
          .map((entry) => entry.condition)
      : [exact];
  return {
    ...transforms,
    conditions: [
      ...transforms.conditions,
      ...periods.filter((expr) => !carried.has(expr)).map((expr) => ({ expr })),
    ],
  };
}

/**
 * A query's input as the query service runs it for a principal: a page
 * export principal's with the export's pinned periods added, any other
 * principal's as it came.
 */
export function exportScopedInput(
  principal: Principal,
  dataset: string,
  input: QueryTransforms | undefined,
  waterfall?: WaterfallQuery,
): QueryTransforms | undefined {
  const scope = principal.page_export;
  if (scope === undefined) return input;
  return withPinnedPeriods(scope, dataset, input, waterfall);
}
