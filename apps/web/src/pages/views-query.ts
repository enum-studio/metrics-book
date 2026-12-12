import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { meQuery } from "../api/account";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";
import { viewingQuery } from "../shell/viewing";

type Listed =
  paths["/api/v1/me/views"]["get"]["responses"][200]["content"]["application/json"];
export type SavedView = Listed["views"][number];

/** The signed-in person's own views of one page, by its path. */
export const viewsQuery = (page: string) =>
  queryOptions({
    queryKey: ["me", "views", page],
    queryFn: () =>
      read(api.GET("/api/v1/me/views", { params: { query: { page } } })),
  });

/**
 * Starts reading the person's views of a page as soon as the browser knows it
 * is on a person's own account, rather than once the page has drawn: the tabs
 * mount after the blocks, and their read would wait behind every chart.
 * Asks only when the tabs would: a person, viewing as nobody. Anyone else
 * would collect a 401, audited as a refusal while viewing as someone.
 */
export function preloadViews(client: QueryClient, page: string) {
  void client
    .query(meQuery)
    .then(async (me) => {
      if (me.kind !== "person") return;
      if ((await client.query(viewingQuery)) !== null) return;
      await client.query(viewsQuery(page));
    })
    .catch(() => undefined);
}
