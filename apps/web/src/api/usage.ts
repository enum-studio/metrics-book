import { queryOptions } from "@tanstack/react-query";
import type { components } from "./schema";
import { api, read } from "./client";

export type UsageKind =
  components["schemas"]["UsageReport"]["not_read_90d"]["items"][number]["kind"];
export type ResourceUsage = components["schemas"]["ResourceUsage"];
export type UsageReport = components["schemas"]["UsageReport"];
export type UsageReportRange = UsageReport["range"];

/** One resource's usage in the last 30 days. The api answers 404 when the caller cannot see it. */
export const usageQuery = (kind: UsageKind, key: string) =>
  queryOptions({
    queryKey: ["usage", "resource", kind, key],
    queryFn: () =>
      read(
        api.GET("/api/v1/usage/{kind}/{key}", {
          params: { path: { kind, key } },
        }),
      ),
    staleTime: 60_000,
  });

/** Every visible resource of a kind, for the counts on catalog rows. */
export const usageListQuery = (kind: UsageKind) =>
  queryOptions({
    queryKey: ["usage", "list", kind],
    queryFn: () =>
      read(api.GET("/api/v1/usage", { params: { query: { kind } } })),
    staleTime: 60_000,
  });

/** The admin report. The api refuses everyone but an admin person. */
export const usageReportQuery = (range: UsageReportRange) =>
  queryOptions({
    queryKey: ["usage", "report", range],
    queryFn: () =>
      read(api.GET("/api/v1/admin/usage", { params: { query: { range } } })),
  });
