import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";

/** The limits of AI spend and what has been spent against them. */
export const aiSpendingQuery = queryOptions({
  queryKey: ["ai-spending"],
  queryFn: () => read(api.GET("/api/v1/ask-in-search/limits")),
});
