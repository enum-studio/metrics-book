import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import type { SignedInPageViewer } from "../../viewer";

export const alertsQuery = (
  rules: readonly string[],
  viewer: SignedInPageViewer,
) =>
  queryOptions({
    queryKey: ["pages", "alerts", rules, viewer],
    retry: false,
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/alerts", {
          params: { query: { rules: rules.join(",") } },
          signal,
        }),
      ),
  });
