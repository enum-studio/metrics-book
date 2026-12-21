import { numberKind } from "@metrics-book/charts/page-queries";
import { ApiError } from "../../../api/client";
import type { MetricFigure } from "../drawn-marks";

/**
 * What a drawing may read of a metric the semantic layer already defines: its
 * name and first sentence, its number format, and what kind of number it is
 * (unit, rollup, direction, whether groups add up). Nothing is declared again
 * in a page file: a block names a metric and this follows. The kind of number
 * is `numberKind`, the one place that decides it.
 *
 * Never handed on: the formula, the AQL, the metric's owners or its policy
 * tags. A frame is untrusted code.
 */
export type MetricSource = {
  name: string;
  label: string | null;
  /** The first sentence of the description. */
  summary?: string | null;
  dataset: string | null;
  format: string | null;
  tags: readonly string[];
};

export function figureOfMetric(
  metric: MetricSource,
  text: string | undefined = metric.summary ?? undefined,
): MetricFigure {
  return {
    name: metric.label ?? metric.name,
    dataset: metric.dataset,
    text: text ?? "",
    format: metric.format,
    ...numberKind(metric.tags),
  };
}

/** The shape of a metric name a script may ask for: `net_sales`, `sales.net_sales`. */
export const METRIC_NAME =
  /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)?$/u;
export const METRIC_NAME_LONGEST = 120;

export const validMetricName = (name: unknown): name is string =>
  typeof name === "string" &&
  name.length <= METRIC_NAME_LONGEST &&
  METRIC_NAME.test(name);

/**
 * The metrics a built-in block names in its inputs, each as the page file
 * wrote it (`dataset` and `metric`), for tiles, trends, pivots, maps, a notice
 * and a table's metric columns.
 */
export function metricRefsOf(inputs: Readonly<Record<string, unknown>>) {
  const refs = new Map<string, { dataset: string; metric: string }>();
  const list = (value: unknown): unknown[] =>
    Array.isArray(value) ? (value as unknown[]) : [];
  const entries = [
    inputs.metric,
    ...list(inputs.metrics),
    ...list(inputs.columns),
  ];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const { metric, dataset } = entry as {
      metric?: unknown;
      dataset?: unknown;
    };
    if (typeof metric !== "string" || typeof dataset !== "string") continue;
    refs.set(`${dataset}.${metric}`, { dataset, metric });
  }
  return [...refs.values()];
}

/**
 * What a drawing of a built-in block reads about the metrics the block names,
 * from what the page's own read already holds (its descriptors and
 * descriptions): no request of its own. A metric the reader may not see has no
 * descriptor, so it is not here.
 */
export function figuresOfBlock(
  refs: readonly { dataset: string; metric: string }[],
  descriptor: (ref: {
    dataset: string;
    metric: string;
  }) =>
    | { label: string | null; format: string | null; tags: readonly string[] }
    | undefined,
  meaning: (ref: {
    dataset: string;
    metric: string;
  }) => { name: string; text: string } | undefined,
) {
  const formats: Record<string, string | null> = {};
  const meanings: Record<string, { name: string; text: string }> = {};
  const metrics: Record<string, MetricFigure> = {};
  for (const ref of refs) {
    const described = descriptor(ref);
    if (described === undefined) continue;
    const said = meaning(ref);
    const figure = figureOfMetric(
      {
        name: ref.metric,
        label: said?.name ?? described.label,
        dataset: ref.dataset,
        format: described.format,
        tags: described.tags,
      },
      said?.text,
    );
    formats[ref.metric] = figure.format;
    metrics[ref.metric] = figure;
    if (said !== undefined) meanings[ref.metric] = said;
  }
  return { formats, meanings, metrics };
}

/**
 * Looks a metric up by name, for a block that queries its own datasets, as
 * the reader: through the catalog's own read, so a name the reader may not see
 * answers nothing, as it would in the catalog. A name is `metric` or
 * `dataset.metric`, and the dataset must be one the block lists, so a script
 * reads nothing of a dataset its block did not declare.
 */
export async function lookupMetric(
  name: string,
  datasets: readonly string[],
  read: (dataset: string, metric: string) => Promise<MetricSource>,
): Promise<MetricFigure | undefined> {
  if (!validMetricName(name)) return undefined;
  const [first, second] = name.split(".");
  const tries: [string, string][] =
    second === undefined
      ? datasets.map((dataset) => [dataset, first ?? ""])
      : datasets.includes(first ?? "")
        ? [[first ?? "", second]]
        : [];
  for (const [dataset, metric] of tries) {
    let answer: MetricSource;
    try {
      answer = await read(dataset, metric);
    } catch (failure) {
      // Not found and not allowed read the same: nothing, never a reason.
      if (
        failure instanceof ApiError &&
        [400, 401, 403, 404, 409].includes(failure.status)
      )
        continue;
      throw failure;
    }
    if (answer.dataset !== dataset) continue;
    return figureOfMetric(answer);
  }
  return undefined;
}
