import type { QueryClient } from "@tanstack/react-query";
import { pageQuery } from "./data";
import { preloadRenderers } from "./blocks/renderers";

/** The page screen's code, which the router loads for a page's address. */
export const loadPageScreen = () => import("./page");

const PAGES = "/pages/";

/** The path of the page an address opens, as the router names it, or null. */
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
 * The renderers the open page's kept definition names. A reload puts the
 * definition back without asking for it, so the preload the definition's
 * own read starts (`pageQuery`) does not run.
 */
export function preloadKeptRenderers(client: QueryClient, path: string) {
  const page = client.getQueryData(pageQuery(path).queryKey);
  if (page !== undefined) preloadRenderers(page);
}
