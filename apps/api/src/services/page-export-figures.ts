import { EXPLAINED, readsGuidePeriod } from "@metrics-book/charts/block-view";
import {
  type DataDays,
  guideRanges,
  metricKey,
} from "@metrics-book/charts/page-filters";
import type { Principal } from "../access/principal.js";
import type { MetricEdges } from "./catalog.js";
import type { CatalogTreeWithDates } from "./catalog-tree.js";
import { driverTerms, planBridge, sumTerms } from "./metric-explain.js";
import { listedFigures, listedMetricsOf } from "./page-asks.js";
import type { TrendPeriods } from "./page-export-periods.js";
import type { PageAnswer } from "./pages.js";
import { ServiceError } from "./service-error.js";

type Ref = { dataset: string; metric: string };
type FigureCatalog = {
  catalogTree(
    principal: Principal,
    options: { value_dates: true },
  ): Promise<Pick<CatalogTreeWithDates, "domains" | "value_dates">>;
  metricEdges(
    principal: Principal,
    input: { name: string },
  ): Promise<MetricEdges>;
};

const isRef = (value: unknown): value is Ref =>
  typeof value === "object" &&
  value !== null &&
  "dataset" in value &&
  "metric" in value &&
  typeof value.dataset === "string" &&
  typeof value.metric === "string";
const nameOf = ({ dataset, metric }: Ref) => `${dataset}.${metric}`;

/**
 * What a page's guide figures read that its blocks do not name: the terms of
 * an equation, a bridge and a drivers block, which may sit in other datasets,
 * the metrics an `areas` or `metrics` block lists, and the guide's own period.
 *
 * A term is listed only where the person may query its dataset (`allowed`).
 * One they may not is left out of the export's datasets, so the render's
 * credential sees the term as hidden and the block draws as it does for a
 * reader who may not see it.
 */
export async function guideFigureReads(
  principal: Principal,
  catalog: FigureCatalog,
  sections: PageAnswer["sections"],
  page: { filtered: boolean; days: DataDays; allowed: ReadonlySet<string> },
): Promise<{
  /** The metrics the blocks read as terms. */
  terms: Ref[];
  periods: TrendPeriods[];
  /** The explain routes the blocks call: `dataset.metric/bridge`. */
  explained: string[];
}> {
  // A block of one metric and its terms has that metric's day for all of them.
  const guidePeriod = (metrics: readonly Ref[], root: Ref) => {
    const { range, comparison } = guideRanges(page.days, [metricKey(root)]);
    return { metrics, ranges: [range, comparison] };
  };
  const edges = (ref: Ref) =>
    catalog.metricEdges(principal, { name: nameOf(ref) });
  let tree: ReturnType<FigureCatalog["catalogTree"]> | undefined;
  /**
   * An export holds every date field of a dataset to its days at once, so two
   * of them would drop rows from both. A list whose metrics of one dataset
   * differ in date field refuses the export, as a custom block does: no file
   * is better than one with wrong numbers.
   */
  const listed = async (
    kind: "areas" | "metrics",
    inputs: Record<string, unknown>,
  ): Promise<Ref[]> => {
    const { domains, value_dates } = await (tree ??= catalog.catalogTree(
      principal,
      { value_dates: true },
    ));
    const refs = listedFigures(kind, inputs, listedMetricsOf(domains))
      .filter(({ dataset }) => page.allowed.has(dataset))
      .map(({ dataset, metric }) => ({ dataset, metric }));
    const dates = new Map<string, Set<string>>();
    for (const ref of refs) {
      const date = value_dates?.[nameOf(ref)];
      if (date)
        dates.set(ref.dataset, (dates.get(ref.dataset) ?? new Set()).add(date));
    }
    for (const [dataset, fields] of dates)
      if (fields.size > 1)
        throw new ServiceError(
          400,
          "metric_values.not_offered",
          `The ${kind} block lists metrics of ${dataset} with different date dimensions.`,
          undefined,
          {
            field: kind,
            value: dataset,
            rule: "An export of an areas or a metrics block needs one configured date dimension per dataset.",
            suggestion:
              "Give the dataset one date setting in semantic/metric_values.yml, or leave the block out of the export with exports.",
          },
        );
    return refs;
  };
  const terms = new Map<string, Ref>();
  const explained = new Set<string>();
  const periods: TrendPeriods[] = [];
  for (const block of sections.flatMap(({ blocks }) => blocks))
    for (const [kind, inputs] of Object.entries(block)) {
      if (kind === "areas" || kind === "metrics") {
        const metrics = await listed(kind, inputs);
        for (const ref of metrics) terms.set(nameOf(ref), ref);
        if (metrics.length > 0 && readsGuidePeriod(kind, page.filtered))
          periods.push(...metrics.map((each) => guidePeriod([each], each)));
        continue;
      }
      const ref = (inputs as { metric?: unknown } | undefined)?.metric;
      if (!isRef(ref)) continue;
      const found = (await termsOf(kind, ref, edges)).filter((term) =>
        page.allowed.has(term.dataset),
      );
      for (const { dataset, metric } of found)
        terms.set(nameOf({ dataset, metric }), { dataset, metric });
      if (EXPLAINED.some((name) => name === kind))
        explained.add(`${nameOf(ref)}/${kind}`);
      if (readsGuidePeriod(kind, page.filtered))
        periods.push(guidePeriod([ref, ...found], ref));
    }
  return { terms: [...terms.values()], periods, explained: [...explained] };
}

async function termsOf(
  kind: string,
  ref: Ref,
  edges: (ref: Ref) => Promise<MetricEdges>,
): Promise<Ref[]> {
  if (kind !== "equation" && kind !== "bridge" && kind !== "drivers") return [];
  try {
    const root = await edges(ref);
    if (kind === "equation") return sumTerms(root);
    if (kind === "drivers") {
      const { visible, influences } = driverTerms(root);
      return [
        ...(visible ?? []),
        ...influences.flatMap((term) => (term.visible ? [term] : [])),
      ];
    }
    const { lines } = await planBridge(root, edges);
    return lines.flatMap((line) => ("hidden" in line ? [] : [line.term]));
  } catch (cause) {
    // A metric the reader may not see, or one without the edge: the block says
    // so itself and reads no term. Anything else stops the export.
    if (cause instanceof ServiceError && [400, 403, 404].includes(cause.status))
      return [];
    throw cause;
  }
}
