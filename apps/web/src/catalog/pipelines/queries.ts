import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { paths } from "../../api/schema";
import type { SourcesState } from "../../url-state";
import { periodRequest, readerZone, type SourcesRequest } from "./period";

const readSources = (
  signal?: AbortSignal,
  query: SourcesRequest = { tz: readerZone() },
) => read(api.GET("/api/v1/catalog/sources", { signal, params: { query } }));

const readSyncs = (signal?: AbortSignal) =>
  read(api.GET("/api/v1/catalog/syncs", { signal }));

export type Sources = Awaited<ReturnType<typeof readSources>>;
export type Syncs = Awaited<ReturnType<typeof readSyncs>>;

/** Today, in the reader's zone: what the navigation and the detail pages read. */
export const sourcesQuery = queryOptions({
  queryKey: ["catalog", "data-sources"],
  queryFn: ({ signal }) => readSources(signal),
});

/** The sources over the period the address names; today shares sourcesQuery's. */
export function sourcesFor(state: SourcesState, now = Date.now()) {
  if (!state.period || (state.period === "day" && !state.day))
    return sourcesQuery;
  const request = periodRequest(state, now, readerZone());
  return queryOptions({
    queryKey: [...sourcesQuery.queryKey, JSON.stringify(request)],
    queryFn: ({ signal }) => readSources(signal, request),
  });
}

/**
 * What a node feeds or what a model holds, from the catalog's lineage: the
 * models and datasets downstream of a pipeline, or a mart's columns and
 * their policy tags.
 */
export const lineageQuery = (node: string, level: "table" | "column") =>
  queryOptions({
    queryKey: ["catalog", "pipelines", "lineage", node, level],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/lineage/{node}", {
          signal,
          params: {
            path: { node },
            query: {
              direction: "down",
              level,
              depth: level === "table" ? 4 : 1,
              expanded: "true",
            },
          },
        }),
      ),
    retry: false,
  });
export type Lineage =
  paths["/api/v1/lineage/{node}"]["get"]["responses"][200]["content"]["application/json"];

export const syncsQuery = queryOptions({
  queryKey: ["catalog", "reverse-etl"],
  queryFn: ({ signal }) => readSyncs(signal),
});
