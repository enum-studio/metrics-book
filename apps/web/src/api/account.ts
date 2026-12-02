import { queryOptions } from "@tanstack/react-query";
import { accountQueryReference } from "./account-reference";
import { api, read } from "./client";

export const meQuery = queryOptions({
  ...accountQueryReference,
  queryFn: () => read(api.GET("/api/v1/me", { baseUrl: location.origin })),
});
