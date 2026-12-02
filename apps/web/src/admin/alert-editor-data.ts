import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";
export type EditorSet =
  paths["/api/v1/curation/alert-editors"]["get"]["responses"][200]["content"]["application/json"]["teams"][number];
export const alertEditorsQuery = queryOptions({
  queryKey: ["curation", "alert-editors"],
  queryFn: () => read(api.GET("/api/v1/curation/alert-editors")),
});
export const setAlertEditors = (
  body: paths["/api/v1/curation/alert-editors"]["post"]["requestBody"]["content"]["application/json"],
) => read(api.POST("/api/v1/curation/alert-editors", { body }));
