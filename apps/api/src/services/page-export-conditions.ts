import type { Principal } from "../access/principal.js";
import type { QueryTransforms } from "../semantic/query-input.js";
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
): QueryTransforms {
  const transforms = input ?? {
    filters: [],
    conditions: [],
    sorts: [],
    dateDrills: [],
  };
  const carried = new Set(transforms.conditions.map(({ expr }) => expr));
  return {
    ...transforms,
    conditions: [
      ...transforms.conditions,
      ...scope.conditions
        .filter(
          (entry) => entry.dataset === dataset && !carried.has(entry.condition),
        )
        .map((entry) => ({ expr: entry.condition })),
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
): QueryTransforms | undefined {
  const scope = principal.page_export;
  if (scope === undefined) return input;
  return withPinnedPeriods(scope, dataset, input);
}
