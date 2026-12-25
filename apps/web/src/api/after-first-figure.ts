import type { Client, paths } from "@metrics-book/client";

type Middleware = Parameters<Client<paths>["use"]>[0];

/**
 * Calls that draw nothing a page's first figure needs wait for it, so a page
 * opened from its address has the API to its read alone: the inbox count,
 * what waits in the apps, saved state, views, recents, usage, questions and home. A chart's notes
 * are part of its figure and are not held: arriving later, they would draw
 * the chart again. The held calls go once the first figure has painted
 * (`mb:first-figure`, page-timing.ts), once the read's last line has arrived
 * (`mb:read-done`: nothing is left for them to compete with, as on a warm
 * reload whose read lands before its charts draw), at the first navigation
 * inside the app, or after WAIT_CAP_MS, whichever comes first. Any other address, and an export render, which measures no
 * figure, sends them at once. A call waits; it is never dropped or changed.
 */
const LATER: readonly (readonly [method: string, prefix: string])[] = [
  ["GET", "/api/v1/me/home"],
  ["GET", "/api/v1/me/notifications/"],
  ["GET", "/api/v1/me/saved"],
  ["GET", "/api/v1/me/views"],
  ["GET", "/api/v1/me/work"],
  ["POST", "/api/v1/me/recents"],
  ["GET", "/api/v1/usage/"],
  ["GET", "/api/v1/questions"],
];

export const WAIT_CAP_MS = 3_000;

const OPENS = new Set(["mb:first-figure", "mb:read-done", "mb:navigation"]);

/** Whether a call waits for the first figure. */
export function waits(method: string, url: string): boolean {
  const { pathname } = new URL(url, "http://x");
  return LATER.some(
    ([verb, prefix]) =>
      verb === method &&
      (pathname === prefix ||
        pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)),
  );
}

/** Resolves once the first figure has painted, or at once where none is waited for. */
export function firstFigure(): Promise<void> {
  if (
    typeof document === "undefined" ||
    typeof PerformanceObserver === "undefined" ||
    !location.pathname.startsWith("/pages/") ||
    new URLSearchParams(location.search).has("export")
  )
    return Promise.resolve();
  return new Promise((resolve) => {
    const seen = (entries: readonly PerformanceEntry[]) =>
      entries.some((entry) => OPENS.has(entry.name));
    const open = () => {
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    };
    const observer = new PerformanceObserver((list) => {
      if (seen(list.getEntries())) open();
    });
    observer.observe({ entryTypes: ["mark", "measure"] });
    const timer = setTimeout(open, WAIT_CAP_MS);
    if (
      seen(performance.getEntriesByType("measure")) ||
      seen(performance.getEntriesByType("mark"))
    )
      open();
  });
}

/** The client's middleware: a waiting call goes once the first figure is in. */
export function afterFirstFigure(
  opened: Promise<void> = firstFigure(),
): Middleware {
  return {
    async onRequest({ request }) {
      if (waits(request.method, request.url)) await opened;
      return undefined;
    },
  };
}
