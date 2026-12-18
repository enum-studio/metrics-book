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

/**
 * Every notification of one rule's period. The inbox's first page holds only
 * the newest, so a linked alert on an old period reads its own.
 */
export const alertNotificationsQuery = (rule: string, period: string) =>
  queryOptions({
    queryKey: ["notifications", "alert", rule, period],
    queryFn: async () => {
      const all = [];
      let cursor: string | undefined;
      do {
        const page = await read(
          api.GET("/api/v1/me/notifications", {
            params: { query: { rule, period, cursor } },
          }),
        );
        all.push(...page.notifications);
        cursor = page.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return all;
    },
    staleTime: 30_000,
  });

export const inboxCountQuery = () =>
  queryOptions({
    queryKey: ["notifications", "count"],
    queryFn: () => read(api.GET("/api/v1/me/notifications/count")),
    staleTime: 30_000,
  });
