import { useQueries, useQuery } from "@tanstack/react-query";
import { queryRetryDelay, rateLimitRetry } from "../../api/query-retry";
import { tileReads } from "../../home/tile-reads";
import {
  readValues,
  resolveView,
  valuesQuery,
  type Values,
} from "../values/queries";
import { isTemplateLibraryId, qualifiedMetricName } from "./identity";
import type { Metric } from "./queries";

/**
 * Each number on the page is a governed read of its own, out of the reader's
 * quota: kept for five minutes, two at a time, the metric's own first.
 */
const CACHE = {
  staleTime: 5 * 60_000,
  refetchOnWindowFocus: false,
  retry: rateLimitRetry,
  retryDelay: queryRetryDelay,
};
type View = Parameters<typeof readValues>[1];
const read = (name: string, view: View, place: number) => ({
  ...valuesQuery(name, view),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    tileReads(place, () => readValues(name, view, signal), signal),
  ...CACHE,
});

/** The metric's own number over its default period, beside last year's. */
export function useOwnNumber(metric: Metric, dataset: string) {
  // Without a date there is no period to read it over.
  const block =
    isTemplateLibraryId(dataset) || metric.values?.date == null
      ? null
      : metric.values;
  const view: View =
    block === null
      ? {}
      : {
          ...resolveView(block, {}),
          compare: "last_year",
          breakdown: "none",
        };
  const query = useQuery({
    ...read(qualifiedMetricName(dataset, metric.name), view, 0),
    enabled: block !== null,
  });
  return { ...query, offered: block !== null };
}

/**
 * Other metrics' numbers over the same period, each undefined until it is read
 * and for good where the reader may not see it or it offers no such period.
 */
export function useOtherNumbers(
  others: readonly { dataset: string; metric: string }[],
  own: Pick<Values, "period" | "grain"> | undefined,
  place: number,
): (Values | undefined)[] {
  const view: View =
    own === undefined
      ? {}
      : {
          period: own.period,
          grain: own.grain,
          compare: "none",
          breakdown: "none",
        };
  return useQueries({
    queries: others.map((other) => ({
      ...read(qualifiedMetricName(other.dataset, other.metric), view, place),
      enabled: own !== undefined,
    })),
  }).map((query) => query.data);
}
