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
 * With no record, as on a person's first visit, it sends the body the HTML
 * carries beside the page's definition (apps/api/src/spa/page-inline.ts):
 * only at an address without a query, when the tab keeps no answer for the
 * page and no stored shared filter names one of the page's filters, so the
 * body is the one the app will build.
 *
 * This file imports nothing, so it is a script of its own, under a kilobyte
 * compressed, loaded ahead of the app. Its keys are the app's:
 * `early-read.test.ts` holds them equal.
 */
const EARLY_READS_KEY = "mb-early-reads";
const SHARED_FILTERS_KEY = "mb-shared-filters";
const KEPT_KEY = "mb-kept-answers";
const EARLY_READ_GLOBAL = "__mbEarlyRead";
const EARLY_READ_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const UNCLAIMED_MS = 20_000;
const PAGES = "/pages/";
const INLINE_ID = "mb-page";

/** The page the address names, or undefined where no read URL can. */
function openPath(): string | undefined {
  const path = decodeURIComponent(location.pathname.slice(PAGES.length));
  // A dot segment would resolve the URL outside the page's read.
  return path === "" || path === "." || path === ".." ? undefined : path;
}

/** Sends the open page's read, for the app to take (`takeEarlyRead`). */
function send(path: string, body: string) {
  const url = `/api/v1/pages/${encodeURIComponent(path)}/read`;
  const controller = new AbortController();
  const response = fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // As the app's client sends it (OPENED_HERE_HEADER, api/client.ts).
      ...(document.documentElement.hasAttribute("data-opened-here")
        ? { "x-opened-here": "1" }
        : {}),
    },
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

/** Whether the tab keeps an answer for the page: it is drawn without a read. */
const keeps = (path: string) =>
  sessionStorage
    .getItem(KEPT_KEY)
    ?.includes(JSON.stringify(["pages", "read", path]).slice(1, -1)) === true;

/** Replays the body this browser recorded for the address; whether it sent it. */
function replay(path: string): boolean {
  const { pathname, search } = location;
  const records: unknown = JSON.parse(
    localStorage.getItem(EARLY_READS_KEY) ?? "{}",
  );
  if (typeof records !== "object" || records === null) return false;
  const recorded: unknown = Reflect.get(records, pathname + search);
  if (typeof recorded !== "object" || recorded === null) return false;
  const body: unknown = Reflect.get(recorded, "body");
  const shared: unknown = Reflect.get(recorded, "shared");
  const at: unknown = Reflect.get(recorded, "at");
  if (
    typeof body !== "string" ||
    typeof at !== "number" ||
    Date.now() - at > EARLY_READ_FOR_MS ||
    shared !== localStorage.getItem(SHARED_FILTERS_KEY)
  )
    return false;
  // A kept answer is drawn without a read, or asked again once it is checked.
  if (keeps(path)) return false;
  send(path, body);
  return true;
}

/** Sends the body the HTML carries, when the app will build the same one. */
function carried(path: string) {
  if (location.search !== "" || keeps(path)) return;
  // The parser's block is a child of <body> itself; the app, which may have
  // drawn already, never puts a script there (pages/page-inline.ts).
  const block = [...document.body.children].find(
    (child) =>
      child.id === INLINE_ID &&
      child.tagName === "SCRIPT" &&
      child.getAttribute("type") === "application/json",
  );
  if (block === undefined) return;
  const inline: unknown = JSON.parse(block.textContent);
  if (typeof inline !== "object" || inline === null) return;
  const body: unknown = Reflect.get(inline, "read");
  const answer: unknown = Reflect.get(inline, "answer");
  if (
    Reflect.get(inline, "path") !== path ||
    typeof body !== "string" ||
    typeof answer !== "object" ||
    answer === null
  )
    return;
  const filters: unknown = Reflect.get(answer, "filters");
  if (!Array.isArray(filters)) return;
  // A stored shared value of one of the page's filters joins the app's body.
  const stored: unknown = JSON.parse(
    localStorage.getItem(SHARED_FILTERS_KEY) ?? "null",
  );
  const values: unknown =
    typeof stored === "object" && stored !== null
      ? Reflect.get(stored, "values")
      : undefined;
  if (
    typeof values === "object" &&
    values !== null &&
    filters.some((name) => typeof name === "string" && name in values)
  )
    return;
  send(path, body);
}

function start() {
  if (!location.pathname.startsWith(PAGES)) return;
  const path = openPath();
  if (path === undefined || replay(path)) return;
  // The data block follows the app's scripts in the HTML: this script runs
  // as soon as it arrives, so it waits for the document when it is early.
  if (document.readyState === "loading")
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        try {
          carried(path);
        } catch {
          // Storage blocked or a block unreadable: the app reads as always.
        }
      },
      { once: true },
    );
  else carried(path);
}

try {
  start();
} catch {
  // Storage blocked or unreadable: the app reads as it always does.
}

// A module, so the app's tests can load it as the browser does.
export {};
