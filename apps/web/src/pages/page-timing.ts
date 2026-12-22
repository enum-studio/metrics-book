import type { QueryClient } from "@tanstack/react-query";
import type { PageReadKey, PageReadSnapshot } from "./page-read";
import { pageSettled } from "./settled";

/**
 * Where a page load's time goes in the browser, as performance entries any
 * tool can read (docs/decisions/request_timing.md). `mb:navigation` marks
 * where the load started: the document's own start for the first page, the
 * router's navigation after that, a filter change included. Three measures
 * run from it:
 *
 * - `mb:first-figure`: the read's first answer has arrived and two frames
 *   have been drawn since.
 * - `mb:read-done`: the read's last line has arrived. Its detail holds the
 *   read's query count and, for a signed-in reader, the server's timing. A
 *   read kept from an earlier load made no request: its detail says `kept`
 *   and carries no timing.
 * - `mb:settled`: every block's data has arrived and drawn, as the export
 *   renderer decides it (settled.ts): deferred queries, lazy charts and
 *   custom frames included.
 *
 * A load that fails or is left records what it reached. Read them with
 * `performance.getEntriesByType("measure")`, names starting `mb:`.
 */
let navigationStart = 0;

/** A new navigation: later measures run from now. */
export function markNavigation() {
  navigationStart = performance.now();
  performance.mark("mb:navigation", { startTime: navigationStart });
}

// A load still pending after this long is no longer measured.
const GIVE_UP_MS = 60_000;

/** Measures one page read's load until it settles; returns its stop. */
export function watchPageTiming(
  client: QueryClient,
  readKey: PageReadKey,
  /** Called once as the watch ends: settled, or failed, given up or left. */
  onEnd?: (settled: boolean) => void,
): () => void {
  const start = navigationStart;
  const measured = new Set<string>();
  // Generations seen streaming during this load: only their timing is its own.
  const streamed = new Set<number>();
  let answered = false;
  let framesSince = 0;
  let lastChange = 0;
  let ticking = false;
  let stopped = false;
  const measure = (name: string, detail?: unknown) => {
    if (measured.has(name)) return;
    measured.add(name);
    performance.measure(name, { start, end: performance.now(), detail });
  };
  const stop = (settled = false) => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    observer.disconnect();
    clearTimeout(timeout);
    onEnd?.(settled);
  };
  const update = () => {
    if (stopped) return;
    const snapshot = client.getQueryData<PageReadSnapshot>(readKey);
    if (snapshot?.phase === "reading") streamed.add(snapshot.generation);
    // Arrival, not drawing: measured as the line lands.
    else if (snapshot !== undefined)
      measure(
        "mb:read-done",
        streamed.has(snapshot.generation)
          ? {
              queries: snapshot.queries,
              ...(snapshot.timing !== undefined && { timing: snapshot.timing }),
            }
          : { queries: snapshot.queries, kept: true },
      );
    answered =
      snapshot !== undefined &&
      [...snapshot.parts.values()].some((part) => part.status === "answer");
    framesSince = 0;
    lastChange = performance.now();
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(tick);
    }
  };
  // Decides two frames after the last change, once drawn. One callback a
  // frame, however many changes arrive: a page's load brings thousands.
  // A change made in this frame's callbacks before this one, such as a
  // chart drawing in its own frame, means this frame does not count.
  const tick = (time: number) => {
    if (stopped) return;
    framesSince = lastChange >= time ? 0 : framesSince + 1;
    if (framesSince < 2) {
      requestAnimationFrame(tick);
      return;
    }
    ticking = false;
    if (answered) measure("mb:first-figure");
    const settled = pageSettled(client);
    if (settled === "passed") measure("mb:settled");
    if (settled !== "pending") stop(settled === "passed");
  };
  const unsubscribe = client.getQueryCache().subscribe(update);
  const observer = new MutationObserver(update);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-custom-settled", "data-loading"],
  });
  const timeout = setTimeout(() => {
    stop();
  }, GIVE_UP_MS);
  update();
  return () => {
    stop();
  };
}
