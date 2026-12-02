import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";

/** The warehouse in use, its resource policy and today's usage. */
export const resourcesQuery = queryOptions({
  queryKey: ["warehouse-resources"],
  queryFn: () => read(api.GET("/api/v1/settings/warehouse-resources")),
});
