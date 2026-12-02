import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { paths } from "../../api/schema";

const readSources = (signal?: AbortSignal) =>
  read(api.GET("/api/v1/catalog/sources", { signal }));

const readSyncs = (signal?: AbortSignal) =>
  read(api.GET("/api/v1/catalog/syncs", { signal }));

export type Sources = Awaited<ReturnType<typeof readSources>>;
export type Syncs = Awaited<ReturnType<typeof readSyncs>>;

export const sourcesQuery = queryOptions({
  queryKey: ["catalog", "data-sources"],
  queryFn: ({ signal }) => readSources(signal),
});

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
