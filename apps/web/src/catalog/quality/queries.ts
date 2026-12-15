import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { linkOptions } from "@tanstack/react-router";
import { api, ApiError, read } from "../../api/client";
import type { operations } from "../../api/schema";
import type { QualityWho } from "../../url-state";
import { metricParams } from "../metric/identity";

export type ProjectQuality =
  operations["get_quality"]["responses"][200]["content"]["application/json"];
export type ResourceQuality =
  operations["get_resource_quality"]["responses"][200]["content"]["application/json"];
export type QualityKind = ResourceQuality["resource"]["kind"];
export type Band = ResourceQuality["band"];
export type Week = ResourceQuality["history"][number];
export type Check = ResourceQuality["checks"][number];
export type Gap = ProjectQuality["gaps"][number];

/** The types in the order the spec weighs them: metrics first. */
export const KINDS = ["metric", "model", "dataset", "source", "page"] as const;

export const KIND_WORDS: Record<QualityKind, { one: string; many: string }> = {
  metric: { one: "Metric", many: "Metrics" },
  model: { one: "dbt model", many: "dbt models" },
  dataset: { one: "Dataset", many: "Datasets" },
  source: { one: "Source", many: "Sources" },
  // A page of the project; the app calls it a report.
  page: { one: "Report", many: "Reports" },
};

export const BAND_WORDS: Record<Band, string> = {
  good: "Good",
  fair: "Fair",
  poor: "Poor",
};

/** Who fixes a check, as Q3 says it: a short name and the sentence behind it. */
export const WHO_WORDS: Record<QualityWho, { name: string; how: string }> = {
  git: {
    name: "In git",
    how: "An agent or a person fixes it in a pull request.",
  },
  app: { name: "In the app", how: "A person sets it in the app." },
  measured: {
    name: "Measured",
    how: "Fix the data or the pipeline, and the score follows.",
  },
};

/** Gaps a page of "Fix first" asks for. */
export const GAP_PAGE = 20;

export const qualityQuery = (who: QualityWho | undefined) =>
  infiniteQueryOptions({
    queryKey: ["catalog", "quality", { who: who ?? null }],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: ProjectQuality) => page.next_cursor ?? undefined,
    queryFn: ({ pageParam, signal }) =>
      read(
        api.GET("/api/v1/quality", {
          params: {
            query: {
              limit: String(GAP_PAGE),
              ...(who === undefined ? {} : { who }),
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
            },
          },
          signal,
        }),
      ),
  });

/** One resource's score, or null when the reader has none for it: not scored yet, or not theirs to see. */
export const resourceQualityQuery = (kind: QualityKind, key: string) =>
  queryOptions({
    queryKey: ["catalog", "quality", kind, key],
    queryFn: async ({ signal }): Promise<ResourceQuality | null> => {
      try {
        return await read(
          api.GET("/api/v1/quality/{kind}/{key}", {
            params: { path: { kind, key } },
            signal,
          }),
        );
      } catch (error) {
        if (error instanceof ApiError && error.kind === "node_not_found")
          return null;
        throw error;
      }
    },
  });

/** The page a scored resource lives on, opened on its Quality tab where it has one. */
export function resourceLink(kind: QualityKind, key: string) {
  switch (kind) {
    case "metric":
      return linkOptions({
        to: "/catalog/metrics/$dataset/$metric",
        params: metricParams(`metric:${key}`),
        search: { tab: "quality" },
      });
    case "dataset":
      return linkOptions({
        to: "/catalog/datasets/$name",
        params: { name: key },
        search: { tab: "quality" },
      });
    case "model":
      return linkOptions({
        to: "/catalog/lineage/$node",
        params: { node: `dbt_model:${key}` },
        search: { tab: "quality" },
      });
    case "source":
      return linkOptions({
        to: "/catalog/lineage/$node",
        params: { node: `raw_table:${key}` },
        search: { tab: "quality" },
      });
    case "page":
      return linkOptions({ to: "/pages/$", params: { _splat: key } });
  }
}

const POINTS = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });
const GAIN = new Intl.NumberFormat("en-GB", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 2,
});
export const points = (value: number) => POINTS.format(value);
export const gain = (value: number) => `+${GAIN.format(value)}`;

/** A Monday as "1 Sep", the way the chart's axis reads it. */
export const weekLabel = (week: string) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${week}T00:00:00Z`));

/** The score's move from the first week shown to the last, or nothing with one week or none. */
export function change(
  history: readonly Week[],
  pick = (week: Week) => week.score,
) {
  const first = history[0];
  const last = history.at(-1);
  if (history.length < 2 || first === undefined || last === undefined)
    return null;
  const moved = Math.round(pick(last) - pick(first));
  const since = weekLabel(first.week);
  return moved === 0
    ? `No change since ${since}.`
    : `${moved > 0 ? "Up" : "Down"} ${String(Math.abs(moved))} since ${since}.`;
}

/** The points a check still lacks: its whole worth times what it has not earned. */
export const missingPoints = (check: Check) =>
  check.points * (1 - check.earned);

/** A rank as English says it: 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st, 101st, 111th. */
export function ordinal(value: number) {
  const teen = value % 100 >= 11 && value % 100 <= 13;
  const suffix = teen
    ? "th"
    : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[value % 10];
  return `${String(value)}${suffix ?? "th"}`;
}
