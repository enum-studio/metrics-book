/**
 * Starts an open page's read from the HTML, before the app's own script has
 * arrived. It replays the body this browser sent last time for exactly this
 * address, and only when the shared filters it held then are unchanged, the
 * record is recent and the tab keeps no answer for the page. The URL is
 * built from the address, never read from storage, so this script can only
 * ever send the page read of the page that is open. The app takes the
 * response when it asks for the same read, byte for byte, and cancels it
 * otherwise (`pages/early-read.ts`). The server decides and records this read
 * as it does every other: it is the same request the app would send.
 *
 * This file imports nothing, so it is a script of its own, under a kilobyte,
 * loaded ahead of the app. Its keys are the app's: `early-read.test.ts`
 * holds them equal.
 */
const EARLY_READS_KEY = "mb-early-reads";
const SHARED_FILTERS_KEY = "mb-shared-filters";
const KEPT_KEY = "mb-kept-answers";
const EARLY_READ_GLOBAL = "__mbEarlyRead";
const EARLY_READ_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const UNCLAIMED_MS = 20_000;
const PAGES = "/pages/";

function start() {
  const { pathname, search } = location;
  if (!pathname.startsWith(PAGES)) return;
  const records: unknown = JSON.parse(
    localStorage.getItem(EARLY_READS_KEY) ?? "{}",
  );
  if (typeof records !== "object" || records === null) return;
  const recorded: unknown = Reflect.get(records, pathname + search);
  if (typeof recorded !== "object" || recorded === null) return;
  const body: unknown = Reflect.get(recorded, "body");
  const shared: unknown = Reflect.get(recorded, "shared");
  const kept: unknown = Reflect.get(recorded, "kept");
  const at: unknown = Reflect.get(recorded, "at");
  if (
    typeof body !== "string" ||
    typeof kept !== "string" ||
    typeof at !== "number" ||
    Date.now() - at > EARLY_READ_FOR_MS ||
    shared !== localStorage.getItem(SHARED_FILTERS_KEY)
  )
    return;
  // A kept answer is drawn without a read, or asked again once it is checked.
  if (sessionStorage.getItem(KEPT_KEY)?.includes(kept) === true) return;
  const path = decodeURIComponent(pathname.slice(PAGES.length));
  // A dot segment would resolve the URL outside the page's read.
  if (path === "." || path === "..") return;
  const url = `/api/v1/pages/${encodeURIComponent(path)}/read`;
  const controller = new AbortController();
  const response = fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    credentials: "include",
    signal: controller.signal,
  });
  response.catch(() => undefined);
  const early = { url, body, response, controller };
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
