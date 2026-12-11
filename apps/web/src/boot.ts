/**
 * Starts an open page's read from the HTML, before the app's own script has
 * arrived. It replays the read this browser sent last time for exactly this
 * address, and only when the shared filters it held then are unchanged and
 * the tab keeps no answer for the page. The app takes the response when it
 * asks for the same read, byte for byte, and cancels it otherwise
 * (`pages/early-read.ts`). The server decides and records this read as it
 * does every other: it is the same request the app would send.
 *
 * This file imports nothing, so it is a script of its own, a few hundred
 * bytes, loaded ahead of the app. Its keys are the app's: `early-read.test.ts`
 * holds them equal.
 */
const EARLY_READS_KEY = "mb-early-reads";
const SHARED_FILTERS_KEY = "mb-shared-filters";
const KEPT_KEY = "mb-kept-answers";
const EARLY_READ_GLOBAL = "__mbEarlyRead";
const UNCLAIMED_MS = 20_000;

type Recorded = {
  url: string;
  shared: string | null;
  body: string;
  /** How the tab's kept answers name this page's read. */
  kept: string;
};

function start() {
  const { pathname, search } = location;
  if (!pathname.startsWith("/pages/")) return;
  const address = pathname + search;
  const records: unknown = JSON.parse(
    localStorage.getItem(EARLY_READS_KEY) ?? "{}",
  );
  if (typeof records !== "object" || records === null) return;
  const recorded = (records as Record<string, Recorded | undefined>)[address];
  if (recorded === undefined) return;
  if (recorded.shared !== localStorage.getItem(SHARED_FILTERS_KEY)) return;
  // A kept answer is drawn without a read, or asked again once it is checked.
  if (sessionStorage.getItem(KEPT_KEY)?.includes(recorded.kept) === true)
    return;
  const controller = new AbortController();
  const response = fetch(recorded.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: recorded.body,
    credentials: "include",
    signal: controller.signal,
  });
  response.catch(() => undefined);
  const early = {
    url: recorded.url,
    body: recorded.body,
    response,
    controller,
  };
  Reflect.set(globalThis, EARLY_READ_GLOBAL, early);
  // A read the page never asks for, as when it is refused, stops here.
  setTimeout(() => {
    if (Reflect.get(globalThis, EARLY_READ_GLOBAL) !== early) return;
    Reflect.deleteProperty(globalThis, EARLY_READ_GLOBAL);
    controller.abort();
  }, UNCLAIMED_MS);
}

try {
  start();
} catch {
  // Storage blocked or unreadable: the app reads as it always does.
}

// A module, so the app's tests can load it as the browser does.
export {};
