import { EXPLAINED, readsGuidePeriod } from "@metrics-book/charts/block-view";
import { guideRanges } from "@metrics-book/charts/page-filters";
import type { Principal } from "../access/principal.js";
import type { MetricEdges } from "./catalog.js";
import { driverTerms, planBridge, sumTerms } from "./metric-explain.js";
import type { TrendPeriods } from "./page-export-periods.js";
import type { PageAnswer } from "./pages.js";
import { ServiceError } from "./service-error.js";

type Ref = { dataset: string; metric: string };
type EdgeCatalog = {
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
 * and the guide's own period.
 *
 * A term is listed only where the person may query its dataset (`allowed`).
 * One they may not is left out of the export's datasets, so the render's
 * credential sees the term as hidden and the block draws as it does for a
 * reader who may not see it.
 */
export async function guideFigureReads(
  principal: Principal,
  catalog: EdgeCatalog,
  sections: PageAnswer["sections"],
  page: { filtered: boolean; today: string; allowed: ReadonlySet<string> },
): Promise<{
  /** The metrics the blocks read as terms. */
  terms: Ref[];
  periods: TrendPeriods[];
  /** The explain routes the blocks call: `dataset.metric/bridge`. */
  explained: string[];
}> {
  const { range, comparison } = guideRanges(page.today);
  const edges = (ref: Ref) =>
    catalog.metricEdges(principal, { name: nameOf(ref) });
  const terms = new Map<string, Ref>();
  const explained = new Set<string>();
  const periods: TrendPeriods[] = [];
  for (const block of sections.flatMap(({ blocks }) => blocks))
    for (const [kind, inputs] of Object.entries(block)) {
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
        periods.push({ metrics: [ref, ...found], ranges: [range, comparison] });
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
