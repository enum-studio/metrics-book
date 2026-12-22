import type { Client, paths } from "@metrics-book/client";
import type { QueryClient } from "@tanstack/react-query";
import { forgetEarlyReadsOf } from "../pages/early-read";
import { shellQueryKey } from "../pages/shell-key";
import { cacheQuery } from "./answer-cache";

type Middleware = Parameters<Client<paths>["use"]>[0];

/**
 * The menu this tab holds is older than the pages the api serves when a deploy
 * replaced the api after the menu was read. Two things tell the tab, and both
 * read the menu and the version again at once, not at the next version check
 * (a changed version then asks every answer again, once, in `watchVersion`):
 *
 * - The api puts its generation (`x-mb-generation`: the process and the pages
 *   it serves, opaque) on every /api/v1 answer, a refusal included. The first
 *   one a tab sees is the generation it holds; a different one on a later
 *   answer means a new api answered, so the menu and the version are asked again.
 * - A page answering `page_not_found` (a read or the definition, not an export
 *   or a preview) says the menu or a link named a page the api does not hold
 *   for this reader, which a generation cannot (an access change). An entity
 *   page opened for a key the reader does not see answers the same, and the
 *   tab cannot tell the two apart, so it asks too. The menu and the version are read again, and what the browser
 *   remembers of the page (the early read the HTML would start for its
 *   address) is forgotten.
 *
 * Asking again cannot loop: the menu and the version are not pages, so their
 * answers start no page read; the generation changes once per deploy; and one
 * miss in a short while asks once, since a menu that still lists a page the api
 * does not hold is the api's to fix and must not be asked for in a loop.
 */
export const MISSING_PAGE_REFRESH_MS = 10_000;

/** The header the api puts its generation in (api: services/answer-version.ts). */
export const GENERATION_HEADER = "x-mb-generation";

/**
 * The page a call that reads a page's definition or its blocks names: a GET of
 * `/api/v1/pages/{path}` or a POST of `/api/v1/pages/{path}/read`. Null for any
 * other call, an export, a preview, a plan or an open among them, whose misses
 * say nothing about the menu.
 */
export function pageOfCall(url: string, method = "GET"): string | null {
  const { pathname } = new URL(url, "http://x");
  const prefix = "/api/v1/pages/";
  if (!pathname.startsWith(prefix)) return null;
  let rest = pathname.slice(prefix.length);
  if (method === "POST") {
    if (!rest.endsWith("/read")) return null;
    rest = rest.slice(0, -"/read".length);
  } else if (method !== "GET" || /\/(?:preview|export|opened)$/u.test(rest)) {
    return null;
  }
  try {
    return decodeURIComponent(rest) || null;
  } catch {
    return null;
  }
}

/** Whether a 404 says the page itself is not held, not an entity or a file. */
async function isPageNotFound(response: Response) {
  try {
    const body = (await response.clone().json()) as { code?: unknown };
    return body.code === "page_not_found";
  } catch {
    return false;
  }
}

/** Reads the menu and the version again, now. */
export function refreshMenu(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: shellQueryKey }),
    client.invalidateQueries({ queryKey: cacheQuery.queryKey }),
  ]);
}

/** The client's middleware: a new api generation, or a page not found, makes the tab read its menu again. */
export function refreshStaleMenu(
  client: QueryClient,
  now: () => number = Date.now,
): Middleware {
  let last = -Infinity;
  // Generations this tab has read from. Two api processes answering at once
  // (a rolling deploy, replicas) then cost one refetch each, never a loop.
  const seen = new Set<string>();
  return {
    async onResponse({ request, response }) {
      const generation = response.headers.get(GENERATION_HEADER);
      if (generation !== null) {
        const first = seen.size === 0;
        const known = seen.has(generation);
        seen.add(generation);
        if (!first && !known) {
          // The menu and the version. The new version then asks the answers
          // once (`watchVersion`), spread as the version check spreads them:
          // asking them here too would read every page twice against an api
          // still compiling.
          void refreshMenu(client);
        }
      }
      if (response.status !== 404) return undefined;
      const page = pageOfCall(request.url, request.method);
      if (page === null || !(await isPageNotFound(response))) return undefined;
      forgetEarlyReadsOf(page);
      if (now() - last < MISSING_PAGE_REFRESH_MS) return undefined;
      last = now();
      void refreshMenu(client);
      return undefined;
    },
  };
}
