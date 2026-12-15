import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import { retryModelMaterial } from "./retry";

/** A model's latest published profile: its row count and every column's values. */
export const modelProfileQuery = (name: string) =>
  queryOptions({
    queryKey: ["catalog", "model-profile", name],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/catalog/models/{name}/profile", {
          params: { path: { name } },
          signal,
        }),
      ),
    retry: retryModelMaterial,
    retryDelay: 1000,
  });
