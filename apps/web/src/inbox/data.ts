import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { operations } from "../api/schema";
import { useOwnRequests } from "../requests/data";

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
      let undelivered: Undelivered[] | undefined;
      let cursor: string | undefined;
      do {
        const page = await read(
          api.GET("/api/v1/me/notifications", {
            params: { query: { rule, period, cursor } },
          }),
        );
        notifications.push(...page.notifications);
        // The first entry is the newest: an alert edited within the period has
        // an older one for what it said before.
        undelivered ??= page.messages?.[0]?.undelivered ?? [];
        cursor = page.next_cursor ?? undefined;
      } while (cursor !== undefined);
      return { notifications, undelivered };
    },
    staleTime: 30_000,
  });

/**
 * What the bell counts: the unread alerts, and what an assistant asks for until it is
 * answered or over, whether or not it was read.
 */
export function useAlertsCount(wanted = true) {
  // Only ever turned off here: whether a query runs at all is the client's say.
  const unread =
    useQuery({ ...inboxCountQuery(), ...(!wanted && { enabled: false }) }).data
      ?.unread_count ?? 0;
  const waiting = useOwnRequests(wanted)?.data?.requests.length ?? 0;
  return { unread, waiting, all: unread + waiting };
}

export const inboxCountQuery = () =>
  queryOptions({
    queryKey: ["notifications", "count"],
    queryFn: () => read(api.GET("/api/v1/me/notifications/count")),
    staleTime: 30_000,
  });
