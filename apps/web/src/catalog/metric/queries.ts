import { queryOptions } from "@tanstack/react-query";
import { linkOptions } from "@tanstack/react-router";
import { metricOfAddress } from "@metrics-book/charts";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";
import type { Tree } from "../../api/catalog";
import { metricId } from "./identity";
import { shownName } from "../../shell/text";
import { words, type Operand } from "../formula/formula";
import type { SheetMetric } from "./sheet-link";

export type Metric = Omit<
  operations["get_metric"]["responses"][200]["content"]["application/json"],
  "owner"
>;
export const metricQuery = (dataset: string, metric: string) =>
  queryOptions({
    queryKey: ["catalog", "metric", dataset, metric],
    queryFn: () =>
      read(
        api.GET("/api/v1/metrics/{name}", {
          params: {
            path: {
              name: metricId(dataset, metric),
            },
          },
        }),
      ),
  });
/** The names of the metrics a metric's own answer links or is built from. */
type Named = Partial<Pick<Metric, "built_from" | "mentions">>;

/**
 * What a key, or the address of a metric's page, names in a metric's text, a
 * key preferring its own dataset. The tree
 * lists what has a page. A metric AML hides has none, so only the answer that
 * names it says what it is called, to a reader who may see it: a label and no
 * link.
 */
export function operands(tree: Tree, dataset: string, named?: Named) {
  const scope = (name: string) =>
    name.startsWith("template:") ? name.split("/")[0] : "project";
  const metrics = tree.domains
    .flatMap((domain) => domain.metrics)
    .filter((metric) => scope(metric.dataset) === scope(dataset));
  const anchors = [
    ...(named?.built_from?.anchors ?? []),
    ...(named?.mentions?.anchors ?? []),
  ];
  return (
    key: string,
  ): (Operand & { short: string; target?: SheetMetric }) | undefined => {
    const opened = metricOfAddress(key);
    // A template's address names its dataset without the template's own path.
    const own = metrics.find((metric) =>
      opened === undefined
        ? metric.dataset === dataset && metric.name === key
        : metric.name === opened.metric &&
          metric.dataset.replace(/^template:.*\//u, "") === opened.dataset,
    );
    const unlisted = (id?: string) =>
      anchors.find(
        (anchor) =>
          anchor.name === key && (id === undefined || anchor.id === id),
      );
    const hidden =
      own === undefined ? unlisted(`metric:${dataset}.${key}`) : undefined;
    const metric =
      own ??
      (hidden === undefined
        ? metrics.find((metric) => metric.name === key)
        : undefined);
    if (metric === undefined) {
      const anchor = hidden ?? unlisted();
      const label = anchor && (anchor.label ?? words(anchor.name));
      return label === undefined ? undefined : { label, short: label };
    }
    return {
      label: metric.label ?? words(metric.name),
      /** What tiles and tables call it: its short name, else its full one. */
      short: shownName(metric, metric.name),
      target: { dataset: metric.dataset, metric: metric.name },
      link: linkOptions({
        to: "/catalog/metrics/$dataset/$metric",
        params: { dataset: metric.dataset, metric: metric.name },
      }),
    };
  };
}

/** What Markdown needs to link an operand: its page, and which metric the sheet opens. */
export function linked(
  entry: ReturnType<ReturnType<typeof operands>> | undefined,
) {
  return entry?.link && { ...entry.link, opens: entry.target };
}

/** What people call a metric: its short name, else its label. */
export const metricName = (
  metric: Pick<Metric, "name" | "label" | "documentation">,
) =>
  shownName(
    {
      label: metric.label,
      ...(metric.documentation?.["Short name"]?.trim() && {
        short_name: metric.documentation["Short name"].trim(),
      }),
    },
    metric.name,
  );

/** `operands` in short names, for a formula drawn where people read. */
export const shortly =
  (resolve: ReturnType<typeof operands>) =>
  (key: string): Operand | undefined => {
    const operand = resolve(key);
    return operand && { ...operand, label: operand.short };
  };

/** How to name another metric by what `operands` knows of it. */
export const nameFrom =
  (resolve: ReturnType<typeof operands>) =>
  (other: { metric: string; label: string | null }) =>
    resolve(other.metric)?.short ?? shownName(other, other.metric);
