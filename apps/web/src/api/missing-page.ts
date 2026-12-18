import type { Client, paths } from "@metrics-book/client";
import type { QueryClient } from "@tanstack/react-query";
import { forgetEarlyReadsOf } from "../pages/early-read";
import { shellQueryKey } from "../pages/shell-key";
import { cacheQuery } from "./answer-cache";

type Middleware = Parameters<Client<paths>["use"]>[0];

/**
 * A page the api answers "not found" for was in a menu this tab holds, or a
 * link it drew: the tab's answers are older than the pages the api serves
 * (a deploy removed it, a tab opened before it). The menu is read again at
 * once, not at the next version check, and the version is asked now so that
 * every other answer follows. What the browser remembers of the page (the
 * early read the HTML would start for its address) is forgotten.
 *
 * Asking again cannot loop: the menu and the version are not pages, so their
 * answers start no page read; and one miss in a short while asks once, since a
 * menu that still lists a page the api does not hold is the api's to fix and
 * must not be asked for in a loop.
 */
export const MISSING_PAGE_REFRESH_MS = 10_000;

/** The page a call of the pages routes names, or null for any other call. */
export function pageOfCall(url: string): string | null {
  const { pathname } = new URL(url, "http://x");
  const prefix = "/api/v1/pages/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length).replace(/\/read$/u, "");
  try {
    return decodeURIComponent(rest) || null;
  } catch {
    return null;
  }
}

/** Reads the menu and the version again, now. */
export function refreshMenu(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: shellQueryKey }),
    client.invalidateQueries({ queryKey: cacheQuery.queryKey }),
  ]);
}

/** The client's middleware: a page not found makes the tab read its menu again. */
export function refreshOnMissingPage(
  client: QueryClient,
  now: () => number = Date.now,
): Middleware {
  let last = -Infinity;
  return {
    onResponse({ request, response }) {
      if (response.status !== 404) return undefined;
      const page = pageOfCall(request.url);
      if (page === null) return undefined;
      forgetEarlyReadsOf(page);
      if (now() - last < MISSING_PAGE_REFRESH_MS) return undefined;
      last = now();
      void refreshMenu(client);
      return undefined;
    },
  };
}
