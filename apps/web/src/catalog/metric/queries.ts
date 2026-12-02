import { queryOptions } from "@tanstack/react-query";
import { linkOptions } from "@tanstack/react-router";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";
import type { Tree } from "../../api/catalog";
import { metricId } from "./identity";
import { words } from "../formula/formula";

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
export function operands(tree: Tree, dataset: string) {
  const scope = (name: string) =>
    name.startsWith("template:") ? name.split("/")[0] : "project";
  const metrics = tree.domains
    .flatMap((domain) => domain.metrics)
    .filter((metric) => scope(metric.dataset) === scope(dataset));
  return (key: string) => {
    const metric =
      metrics.find(
        (metric) => metric.dataset === dataset && metric.name === key,
      ) ?? metrics.find((metric) => metric.name === key);
    return metric
      ? {
          label: metric.label ?? words(metric.name),
          target: { dataset: metric.dataset, metric: metric.name },
          link: linkOptions({
            to: "/catalog/metrics/$dataset/$metric",
            params: { dataset: metric.dataset, metric: metric.name },
          }),
        }
      : undefined;
  };
}

/** What Markdown needs to link an operand: its page, and which metric the sheet opens. */
export function linked(
  entry: ReturnType<ReturnType<typeof operands>> | undefined,
) {
  return entry && { ...entry.link, opens: entry.target };
}
