import { queryOptions } from "@tanstack/react-query";
import { api, read } from "./client";
import type { paths } from "./schema";

export type Tree =
  paths["/api/v1/catalog/tree"]["get"]["responses"][200]["content"]["application/json"];
export const treeQuery = queryOptions({
  queryKey: ["catalog", "tree"],
  queryFn: () => read(api.GET("/api/v1/catalog/tree")),
});

/** GET /api/v1/catalog/models/{name}/tests (`get_model_tests`). */
export type ModelTests =
  paths["/api/v1/catalog/models/{name}/tests"]["get"]["responses"][200]["content"]["application/json"];
export type ModelTest = ModelTests["tests"][number];
export type TestStatus = ModelTest["history"][number]["status"];
export type TestCounts = NonNullable<ModelTests["latest_build"]>["counts"];

/** Past results per test the page shows, the API's default. */
const HISTORY = "10";

/** The pages of the book that show a metric the model feeds. */
export const modelPagesQuery = (name: string) =>
  queryOptions({
    queryKey: ["catalog", "model-pages", name],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/catalog/models/{name}/pages", {
          params: { path: { name } },
          signal,
        }),
      ),
  });

/** One query per model: the badge, the tab and the column chips all read it. */
export const modelTestsQuery = (name: string) =>
  queryOptions({
    queryKey: ["catalog", "model-tests", name],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/catalog/models/{name}/tests", {
          params: { path: { name }, query: { history: HISTORY } },
          signal,
        }),
      ),
  });
