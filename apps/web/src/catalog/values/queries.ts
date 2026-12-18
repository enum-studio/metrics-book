import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";
import type { ValuesState } from "../../url-state";

export type Metric = Pick<
  operations["get_metric"]["responses"][200]["content"]["application/json"],
  | "name"
  | "label"
  | "dataset"
  | "format"
  | "tags"
  | "values"
  | "from_template"
  | "split_by"
>;
export type Values =
  operations["get_metric_values"]["responses"][200]["content"]["application/json"];
type Block = NonNullable<Metric["values"]>;
export const GRAINS = ["auto", "day", "week", "month"] as const;
export function resolveView(block: Block, search: ValuesState) {
  return {
    period:
      block.periods.find((value) => value === search.period) ?? block.period,
    grain: GRAINS.find((value) => value === search.grain) ?? block.grain,
    breakdown:
      ["none", ...Object.keys(block.breakdowns)].find(
        (value) => value === search.breakdown,
      ) ?? block.breakdown,
    compare:
      search.compare === false
        ? "none"
        : search.compare === true
          ? block.compare === "none"
            ? "last_year"
            : block.compare
          : block.compare,
  };
}
export function readMetric(name: string, signal: AbortSignal): Promise<Metric> {
  return read(
    api.GET("/api/v1/metrics/{name}", { params: { path: { name } }, signal }),
  );
}

export const metricQuery = (name: string) =>
  queryOptions({
    queryKey: ["catalog", "metric", name],
    queryFn: ({ signal }) => readMetric(name, signal),
    retry: false,
  });
export const readValues = async (
  name: string,
  view: Partial<ReturnType<typeof resolveView>> & { member?: string },
  signal?: AbortSignal,
) => {
  const answer = await read(
    api.GET("/api/v1/metrics/{name}/values", {
      params: { path: { name }, query: view },
      parseAs: "json",
      signal,
    }),
  );
  if (typeof answer === "string")
    throw new Error("Values answered text instead of JSON");
  return answer;
};
export const valuesQuery = (
  name: string,
  view: Parameters<typeof readValues>[1],
) =>
  queryOptions({
    queryKey: ["catalog", "values", name, view],
    queryFn: () => readValues(name, view),
    retry: false,
  });

export const queryCommand = (dataset: string, aql: string) =>
  `mb query --dataset ${dataset} --aql '${aql.replaceAll("'", "'\\''")}'`;
