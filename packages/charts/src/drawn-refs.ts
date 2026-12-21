import { statementLines } from "@metrics-book/charts/profit-and-loss";
import { waterfallOf, waterfallRefs } from "@metrics-book/charts/waterfall";

/** A metric a block names, as the page file wrote it. */
export type DrawnRef = { dataset: string; metric: string };

/** The most metrics a custom block may name (the page schema says the same). */
export const CUSTOM_METRICS_MOST = 30;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const refOf = (value: unknown): DrawnRef[] =>
  isRecord(value) &&
  typeof value.dataset === "string" &&
  typeof value.metric === "string"
    ? [{ dataset: value.dataset, metric: value.metric }]
    : [];

const listOf = (value: unknown): DrawnRef[] =>
  Array.isArray(value) ? value.flatMap(refOf) : [];

/**
 * The metrics a built-in block names, in reading order, once each. One place
 * for the page read (what to describe) and the browser (what a drawing is
 * handed), so the two never name different metrics. Tiles, trends, pivots and
 * maps name them in `metrics`; a notice, metric card and equation in `metric`;
 * a table in its metric columns; a statement in its lines; a waterfall in its
 * count, start and step terms; a `custom` block in the `metrics` its page file
 * lists (at most 30), and in nothing else: a block that names none is told of none.
 */
export function drawnRefsOf(
  kind: string,
  inputs: Readonly<Record<string, unknown>>,
): DrawnRef[] {
  const found = (() => {
    switch (kind) {
      case "kpi_tiles":
      case "trend":
      case "pivot":
      case "map":
        return listOf(inputs.metrics);
      case "custom":
        return listOf(inputs.metrics).slice(0, CUSTOM_METRICS_MOST);
      case "notice":
      case "metric_card":
      case "equation":
        return refOf(inputs.metric);
      case "table":
        return listOf(inputs.columns);
      case "profit_and_loss":
        return statementLines(inputs).flatMap(({ ref }) => ref ?? []);
      case "waterfall": {
        const spec = waterfallOf(inputs);
        return spec === null ? [] : waterfallRefs(spec);
      }
      default:
        return [];
    }
  })();
  const seen = new Set<string>();
  return found.flatMap(({ dataset, metric }) => {
    const key = `${dataset}.${metric}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ dataset, metric }];
  });
}
