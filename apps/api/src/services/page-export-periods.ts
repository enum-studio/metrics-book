import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import { figureAql } from "@metrics-book/charts/page-queries";
import {
  waterfallOf,
  waterfallRanges,
  waterfallRequests,
} from "@metrics-book/charts/waterfall";
import {
  filtersFor,
  metricKey,
  sparkRanges,
  type PeriodFilters,
  type Range,
} from "@metrics-book/charts/page-filters";
import type { Principal } from "../access/principal.js";
import { isListedForWords } from "./listed-for-words.js";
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
  return Object.entries(value)
    .filter(([key]) => !isListedForWords(value, key))
    .flatMap(([, entry]) => metricRefs(entry));
};

/** The ranges a trend reads (trendRanges) and the metrics it reads them for. */
export type TrendPeriods = {
  metrics: readonly { dataset: string }[];
  ranges: readonly Range[];
};

/**
 * What each tile's sparkline reads: whole weeks and those it compares with,
 * which can reach days the page's own comparison does not (`sparkRanges`).
 */
export function sparkPeriods(
  sections: PageAnswer["sections"],
  filters: PeriodFilters,
): TrendPeriods[] {
  return sections.flatMap(({ blocks }) =>
    blocks.flatMap(({ kpi_tiles }) => {
      if (kpi_tiles?.sparkline !== true || kpi_tiles.period === false)
        return [];
      const block = filtersOfBlock("kpi_tiles", kpi_tiles, filters);
      return (kpi_tiles.metrics ?? []).map((ref) => ({
        metrics: [ref],
        ranges: rangesOf(sparkRanges(filtersFor(block, [metricKey(ref)]))),
      }));
    }),
  );
}

const rangesOf = ({
  range,
  comparison,
}: {
  range: Range;
  comparison: Range | null;
}): Range[] => [range, ...(comparison ? [comparison] : [])];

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
 * dataset with no date. So are the datasets of a table or tiles with
 * `period: false`.
 */
export async function pageExportPeriods(
  principal: Principal,
  catalog: DateCatalog,
  sections: PageAnswer["sections"],
  ranges: readonly Range[],
  trends: readonly TrendPeriods[],
  pagePeriod?: PeriodFilters,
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
  // A table with `period: false` reads its rows of every date, in each dataset
  // it reads as the reader has it. A split they did not pick reads nothing.
  const undated = new Set<string>();
  for (const { table } of sections.flatMap(({ blocks }) => blocks))
    if (table?.period === false)
      for (const { dataset } of [table, ...metricRefs(table)])
        if (typeof dataset === "string") undated.add(dataset);
  // So do tiles with `period: false`: each figure and breakdown of every date.
  for (const { kpi_tiles } of sections.flatMap(({ blocks }) => blocks))
    if (kpi_tiles?.period === false)
      for (const { dataset } of metricRefs(kpi_tiles)) undated.add(dataset);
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
  // The planner needs an exact grant if a waterfall goes outside the page
  // or another date field would also constrain its rows. A grant is scoped
  // to this dataset, query (including figure filters), field and range.
  const waterfallGrants = new Map<
    string,
    { date: string; range: Range; metrics: string[] }[]
  >();
  if (pagePeriod) {
    for (const { blocks } of sections) {
      for (const { waterfall } of blocks) {
        if (!waterfall) continue;
        const spec = waterfallOf(waterfall);
        const periods =
          spec &&
          waterfallRanges(
            spec,
            filtersOfBlock("waterfall", waterfall, pagePeriod),
          );
        if (!spec || !periods) continue;
        const groups = new Map<
          string,
          { dataset: string; date: string; range: Range; metrics: Set<string> }
        >();
        for (const { ref, range } of waterfallRequests(spec, periods)) {
          if (ownDays.has(ref.dataset) || undated.has(ref.dataset)) continue;
          if (
            dates.get(ref.dataset)?.size === 1 &&
            ranges.some(
              (page) => page.start <= range.start && range.end <= page.end,
            )
          )
            continue;
          const date = await dateOf(ref.dataset, ref.metric);
          if (!date) continue;
          const key = JSON.stringify([
            ref.dataset,
            date,
            range.start,
            range.end,
          ]);
          const group = groups.get(key) ?? {
            dataset: ref.dataset,
            date,
            range,
            metrics: new Set<string>(),
          };
          group.metrics.add(figureAql(ref));
          groups.set(key, group);
        }
        for (const { dataset, date, range, metrics } of groups.values()) {
          const key = JSON.stringify([dataset, date]);
          const grants = waterfallGrants.get(key) ?? [];
          grants.push({ date, range, metrics: [...metrics] });
          waterfallGrants.set(key, grants);
        }
      }
    }
  }
  return [...dates].flatMap(([dataset, dimensions]) => {
    if (ownDays.has(dataset) || undated.has(dataset)) return [];
    const pinned = uniqueRanges([
      ...ranges,
      ...trends.flatMap((trend) =>
        trend.metrics.some((ref) => ref.dataset === dataset)
          ? trend.ranges
          : [],
      ),
    ]);
    return [...dimensions].map((date) => {
      const extra = waterfallGrants.get(JSON.stringify([dataset, date]));
      return {
        dataset,
        condition: pinned
          .map(
            (range) =>
              `(${date} >= @${range.start} and ${date} <= @${range.end})`,
          )
          .join(" or "),
        ...(extra && { waterfall: extra }),
      };
    });
  });
}
