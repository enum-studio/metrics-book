import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { paths } from "../../api/schema";

export type Dataset =
  paths["/api/v1/datasets/{name}"]["get"]["responses"][200]["content"]["application/json"];
export type Model = Dataset["models"][number];
export const datasetQuery = (name: string) =>
  queryOptions({
    queryKey: ["catalog", "dataset", name],
    queryFn: () =>
      read(api.GET("/api/v1/datasets/{name}", { params: { path: { name } } })),
    retry: false,
  });
export const traceQuery = (node: string) =>
  queryOptions({
    queryKey: ["catalog", "dataset", "origin", node, "column"],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/lineage/{node}", {
          signal,
          params: {
            path: { node },
            query: { direction: "up", level: "column", depth: 1 },
          },
        }),
      ),
    retry: false,
  });
