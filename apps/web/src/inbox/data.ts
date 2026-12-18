import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { operations } from "../api/schema";

/** A message of an alert that did not arrive, with the reason in words. */
export type Undelivered = NonNullable<
  NonNullable<
    operations["list_notifications"]["responses"][200]["content"]["application/json"]["messages"]
  >[number]["undelivered"]
>[number];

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
 * the newest, so a linked alert on an old period reads its own. With them, the
 * email and Slack messages of that period that did not arrive.
 */
export const alertNotificationsQuery = (rule: string, period: string) =>
  queryOptions({
    queryKey: ["notifications", "alert", rule, period],
    queryFn: async () => {
      const notifications = [];
      const undelivered: Undelivered[] = [];
      let cursor: string | undefined;
      do {
        const page = await read(
          api.GET("/api/v1/me/notifications", {
            params: { query: { rule, period, cursor } },
          }),
        );
        notifications.push(...page.notifications);
        for (const each of page.messages?.flatMap(
          (message) => message.undelivered ?? [],
        ) ?? [])
          if (!undelivered.some(({ channel }) => channel === each.channel))
            undelivered.push(each);
        cursor = page.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return { notifications, undelivered };
    },
    staleTime: 30_000,
  });

export const inboxCountQuery = () =>
  queryOptions({
    queryKey: ["notifications", "count"],
    queryFn: () => read(api.GET("/api/v1/me/notifications/count")),
    staleTime: 30_000,
  });
