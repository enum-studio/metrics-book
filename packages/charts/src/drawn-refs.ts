import { statementLines } from "@metrics-book/charts/profit-and-loss";

/**
 * A metric a block names, as the page file wrote it. `limited` is set where
 * the block narrows that figure itself (a `where` on its entry): the number it
 * shows is then not the metric's own.
 */
export type DrawnRef = { dataset: string; metric: string; limited?: true };

/** A `where` that limits a figure: a list or a map with something in it. */
const limits = (where: unknown) =>
  Array.isArray(where)
    ? where.length > 0
    : isRecord(where) && Object.keys(where).length > 0;

/** The most metrics a custom block may name (the page schema says the same). */
export const CUSTOM_METRICS_MOST = 30;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const refOf = (value: unknown): DrawnRef[] =>
  isRecord(value) &&
  typeof value.dataset === "string" &&
  typeof value.metric === "string"
    ? [
        {
          dataset: value.dataset,
          metric: value.metric,
          ...(limits(value.where) && { limited: true as const }),
        },
      ]
    : [];

const listOf = (value: unknown): DrawnRef[] =>
  Array.isArray(value) ? value.flatMap(refOf) : [];

/**
 * The metrics a built-in block names, in reading order, once each. One place
 * for the page read (what to describe) and the browser (what a drawing is
 * handed), so the two never name different metrics. Tiles, trends, pivots and
 * maps name them in `metrics`; a notice, metric card and equation in `metric`;
 * a table in its metric columns and the `metrics` its page file lists (at most 30);
 * a statement in its lines; a `custom` block in the `metrics` its page file
 * lists (at most 30), and in nothing else: a block that names none is told of none.
 */
export function drawnRefsOf(
  kind: string,
  inputs: Readonly<Record<string, unknown>>,
): DrawnRef[] {
  const found: DrawnRef[] = (() => {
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
        // The metric columns, then the metrics a drawn table lists in its own
        // `metrics` (at most 30), for the rows it draws as figures.
        return [
          ...listOf(inputs.columns),
          ...listOf(inputs.metrics).slice(0, CUSTOM_METRICS_MOST),
        ];
      case "profit_and_loss":
        return statementLines(inputs).flatMap(({ ref }) => ref ?? []);
      default:
        return [];
    }
  })();
  // Once each, and limited if any of its entries is: the first is no proof
  // that the number the drawing shows is the metric's own.
  const once = new Map<string, DrawnRef>();
  for (const { dataset, metric, limited } of found) {
    const key = `${dataset}.${metric}`;
    const had = once.get(key);
    if (had === undefined)
      once.set(key, { dataset, metric, ...(limited === true && { limited }) });
    else if (limited === true) had.limited = true;
  }
  return [...once.values()];
}
