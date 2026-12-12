import type { QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { preloadRenderers } from "./pages/blocks/renderers";
import { pageQuery } from "./pages/data";

/** The longest the first render waits for the opening screen's code. */
export const OPENING_WAIT_MS = 150;

const PAGES = "/pages/";

/** The page an address opens, as the router names it, or null. */
export function openPagePath(pathname: string): string | null {
  if (!pathname.startsWith(PAGES)) return null;
  try {
    const path = decodeURIComponent(pathname.slice(PAGES.length));
    return path === "" ? null : path;
  } catch {
    return null;
  }
}

/**
 * Loads the code a reloaded page draws with before the app's first render:
 * the route's screen and the renderers its kept definition names. Whatever is missing at the first render shows a
 * fallback, and React then holds the screen back until 300 ms after it. A
 * reload has all of it in the browser's cache within a few milliseconds.
 * Waits `wait` ms at most, so code still on the network costs the first
 * render no more than that; never fails, as the screen reports its own.
 */
export async function loadOpening(
  router: Pick<AnyRouter, "load">,
  client: QueryClient,
  pathname: string,
  wait = OPENING_WAIT_MS,
): Promise<void> {
  const path = openPagePath(pathname);
  const page =
    path === null ? undefined : client.getQueryData(pageQuery(path).queryKey);
  // Only a reload of a page the tab kept has its numbers before the code:
  // a first visit waits on its data anyway, so it renders at once.
  if (page === undefined) return;
  const code = Promise.all([
    router.load().catch(() => undefined),
    preloadRenderers(page),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    code,
    new Promise((resolve) => {
      timer = setTimeout(resolve, wait);
    }),
  ]);
  clearTimeout(timer);
}
