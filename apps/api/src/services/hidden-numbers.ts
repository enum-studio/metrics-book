import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { visibleDatasets } from "./visibility.js";

export type NumberRef = { dataset: string; metric: string };

/** A `dataset.metric` target, as pins and team homes name a metric. */
export function numberRef(target: string): NumberRef {
  const dot = target.indexOf(".");
  return { dataset: target.slice(0, dot), metric: target.slice(dot + 1) };
}

/**
 * Which of these metrics a home draws no number of for this reader, as
 * `dataset.metric`: the ones a page would leave out (`withheldMetric`), and
 * the ones in a dataset they may not query. A withheld one is audited as a
 * page read's is.
 */
export type HiddenNumbers = (
  principal: Principal,
  metrics: readonly NumberRef[],
  requestId: string,
) => Promise<ReadonlySet<string>>;

export function createHiddenNumbers(deps: {
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  /** Asked for on each read: the query service is built after the page service. */
  queries: () => Pick<QueryService, "metricWithholding">;
}): HiddenNumbers {
  return async (principal, metrics, requestId) => {
    const hidden = new Set<string>();
    if (metrics.length === 0) return hidden;
    const queryable = new Set(
      await visibleDatasets(deps.authorizer, deps.catalog, principal, "query"),
    );
    const withholding = deps.queries().metricWithholding?.(principal);
    for (const { dataset, metric } of metrics)
      if (
        !queryable.has(dataset) ||
        (await withholding?.withheld(dataset, metric))
      )
        hidden.add(`${dataset}.${metric}`);
    await withholding?.record(requestId);
    return hidden;
  };
}
