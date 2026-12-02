import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
export const inboxQuery = (cursor?: string) =>
  queryOptions({
    queryKey: ["notifications", cursor ?? null],
    queryFn: () =>
      read(
        api.GET("/api/v1/me/notifications", { params: { query: { cursor } } }),
      ),
    staleTime: 30_000,
  });

export const inboxCountQuery = () =>
  queryOptions({
    queryKey: ["notifications", "count"],
    queryFn: () => read(api.GET("/api/v1/me/notifications/count")),
    staleTime: 30_000,
  });
