import type { Range } from "@metrics-book/charts/page-filters";
import type { Principal } from "../access/principal.js";
import type { PageAnswer } from "./pages.js";
import { ServiceError } from "./service-error.js";

type DateCatalog = {
  getMetric(
    principal: Principal,
    input: { name: string },
  ): Promise<{ values?: { date?: string | null } | null }>;
  getDataset(
    principal: Principal,
    input: { name: string },
  ): Promise<{ truncated: boolean; metrics: { name: string }[] }>;
};

const metricRefs = (value: unknown): { dataset: string; metric: string }[] => {
  if (Array.isArray(value)) return value.flatMap(metricRefs);
  if (value === null || typeof value !== "object") return [];
  if (
    "dataset" in value &&
    "metric" in value &&
    typeof value.dataset === "string" &&
    typeof value.metric === "string"
  )
    return [{ dataset: value.dataset, metric: value.metric }];
  return Object.values(value).flatMap(metricRefs);
};

/** The ranges a trend reads (trendRanges) and the metrics it reads them for. */
export type TrendPeriods = {
  metrics: readonly { dataset: string }[];
  ranges: readonly Range[];
};

const uniqueRanges = (ranges: readonly Range[]) => [
  ...new Map(
    ranges.map((range) => [`${range.start}/${range.end}`, range]),
  ).values(),
];

/**
 * Pin temporal scope from authorized metadata, including SDK-only custom blocks.
 * Every dataset gets the page's `ranges`; a trend's own ranges widen only the
 * datasets of the metrics it draws. A custom block with `period: false` sets
 * its own days, so its datasets are pinned to no dates: the dataset, the page's
 * other filters, row rules and masks bound the export there as they do a
 * dataset with no date.
 */
export async function pageExportPeriods(
  principal: Principal,
  catalog: DateCatalog,
  sections: PageAnswer["sections"],
  ranges: readonly Range[],
  trends: readonly TrendPeriods[],
) {
  const dates = new Map<string, Set<string>>();
  const details = new Map<string, Promise<string | null>>();
  const dateOf = (dataset: string, metric: string) => {
    const key = `${dataset}.${metric}`;
    let result = details.get(key);
    if (!result) {
      result = catalog
        .getMetric(principal, { name: key })
        .then((detail) => detail.values?.date ?? null);
      details.set(key, result);
    }
    return result;
  };
  const remember = (dataset: string, date: string | null) => {
    if (!date) return;
    const found = dates.get(dataset) ?? new Set<string>();
    found.add(date);
    dates.set(dataset, found);
  };
  for (const ref of metricRefs(sections))
    remember(ref.dataset, await dateOf(ref.dataset, ref.metric));
  const customDatasets = new Set<string>();
  const ownDays = new Set<string>();
  for (const { custom } of sections.flatMap(({ blocks }) => blocks))
    for (const dataset of custom?.datasets ?? [])
      (custom?.period === false ? ownDays : customDatasets).add(dataset);
  for (const dataset of new Set([...customDatasets, ...ownDays])) {
    const definition = await catalog.getDataset(principal, { name: dataset });
    const refuse = (reason: string) =>
      new ServiceError(400, "metric_values.not_offered", reason, undefined, {
        field: "datasets",
        value: dataset,
        rule: "A custom export needs complete metadata and at most one configured date dimension per dataset.",
        suggestion:
          "Use a dataset with complete catalog metadata and one date setting in semantic/metric_values.yml.",
      });
    if (definition.truncated)
      throw refuse("The custom dataset's metadata is truncated.");
    if (!customDatasets.has(dataset)) continue;
    for (const metric of definition.metrics)
      remember(dataset, await dateOf(dataset, metric.name));
    if ((dates.get(dataset)?.size ?? 0) > 1)
      throw refuse("The custom dataset has conflicting date dimensions.");
  }
  return [...dates].flatMap(([dataset, dimensions]) => {
    if (ownDays.has(dataset)) return [];
    const pinned = uniqueRanges([
      ...ranges,
      ...trends.flatMap((trend) =>
        trend.metrics.some((ref) => ref.dataset === dataset)
          ? trend.ranges
          : [],
      ),
    ]);
    return [...dimensions].map((date) => ({
      dataset,
      condition: pinned
        .map(
          (range) =>
            `(${date} >= @${range.start} and ${date} <= @${range.end})`,
        )
        .join(" or "),
    }));
  });
}
