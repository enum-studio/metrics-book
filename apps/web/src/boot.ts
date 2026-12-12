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

/**
 * Paints the page as this tab last drew it, for the account that drew it,
 * once a fresh `/api/v1/me` names that account with the same access version
 * (`pages/last-view.ts`). Any other answer removes every kept screen. The
 * layer says it is updating. The app removes it once its own page has
 * settled; if it never does, it goes here.
 */
const LAST_VIEW_KEY = "mb-last-view";
const LAST_VIEW_LAYER = "mb-last-view";
const LAST_VIEW_ENDED = "data-mb-last-view-ended";
const LAST_VIEW_MARK = "data-mb-last-view-mark";
const LAST_VIEW_MARK_TEXT = "Updating…";
const KEPT_FOR_MS = 60 * 60 * 1000;
const LAYER_MOST_MS = 10_000;
const UNSAFE_ELEMENTS =
  "script,iframe,frame,object,embed,link,meta,base,style,template,noscript,form,dialog,audio,video,portal,animate,set,animateMotion,animateTransform";
const DROPPED_ATTRIBUTES =
  " id name for href xlink:href srcset ping poster background action formaction srcdoc style ";
const UNSAFE_URL = /^(javascript|data|vbscript):/i;
const URL_SKIPPED = /[\s\u0000-\u001f]/g;

/** The HTML's own scripts: the build that draws (`buildOf`). */
const build = () =>
  [...document.querySelectorAll("script[type=module][src]")]
    .map((script) => script.getAttribute("src"))
    .join(" ");

/**
 * Removes what could load or run, as the app does when it keeps a screen:
 * storage is not trusted. Moved inline styles are set through CSSOM.
 */
function inert(root: DocumentFragment) {
  for (const element of root.querySelectorAll(UNSAFE_ELEMENTS))
    element.remove();
  for (const element of root.querySelectorAll("*")) {
    for (const name of element.getAttributeNames())
      if (
        name.startsWith("on") ||
        DROPPED_ATTRIBUTES.includes(` ${name} `) ||
        (name === "src" &&
          UNSAFE_URL.test(
            (element.getAttribute(name) ?? "").replace(URL_SKIPPED, ""),
          ))
      )
        element.removeAttribute(name);
    const style = element.getAttribute("data-mb-style");
    if (style !== null && "style" in element) {
      (element as HTMLElement | SVGElement).style.cssText = style;
      element.removeAttribute("data-mb-style");
    }
  }
}

async function paintLastView() {
  const kept: unknown = JSON.parse(
    sessionStorage.getItem(LAST_VIEW_KEY) ?? "null",
  );
  if (typeof kept !== "object" || kept === null) return;
  const views: unknown = Reflect.get(kept, "views");
  const owner: unknown = Reflect.get(kept, "owner");
  if (
    Reflect.get(kept, "build") !== build() ||
    typeof views !== "object" ||
    views === null
  )
    return;
  const view: unknown = Reflect.get(views, location.pathname + location.search);
  if (typeof view !== "object" || view === null) return;
  const html: unknown = Reflect.get(view, "html");
  const sheets: unknown = Reflect.get(view, "sheets");
  const at: unknown = Reflect.get(view, "at");
  if (
    typeof html !== "string" ||
    !Array.isArray(sheets) ||
    typeof at !== "number" ||
    Date.now() - at > KEPT_FOR_MS
  )
    return;
  // The rule kept answers follow: only for the account that kept them, with
  // the access it had then (`ownerOf`).
  const response = await fetch("/api/v1/me", { credentials: "include" });
  // An ended session or a failed check drops it, as it drops kept answers.
  if (!response.ok) {
    sessionStorage.removeItem(LAST_VIEW_KEY);
    return;
  }
  const me: unknown = await response.json();
  if (
    typeof me !== "object" ||
    me === null ||
    typeof Reflect.get(me, "access_version") !== "string" ||
    [
      Reflect.get(me, "kind"),
      Reflect.get(me, "id"),
      Reflect.get(me, "access_version"),
    ]
      .map(String)
      .join(":") !== owner
  ) {
    sessionStorage.removeItem(LAST_VIEW_KEY);
    return;
  }
  // The app may have drawn its page or left the account meanwhile.
  if (
    sessionStorage.getItem(LAST_VIEW_KEY) === null ||
    document.documentElement.hasAttribute(LAST_VIEW_ENDED)
  )
    return;
  for (const sheet of sheets)
    if (
      typeof sheet === "string" &&
      /^\/assets\/[\w.-]+\.css$/.test(sheet) &&
      document.querySelector(`link[href="${sheet}"]`) === null
    ) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet;
      document.head.append(link);
    }
  const template = document.createElement("template");
  template.innerHTML = html;
  inert(template.content);
  const layer = document.createElement("div");
  layer.id = LAST_VIEW_LAYER;
  layer.className = "bg-page";
  layer.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;overflow:hidden";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  layer.append(template.content);
  // Says these are the numbers from before, until the app's own page is up.
  const mark = document.createElement("div");
  mark.setAttribute(LAST_VIEW_MARK, "");
  mark.textContent = LAST_VIEW_MARK_TEXT;
  mark.style.cssText =
    "position:absolute;top:var(--space-3);right:var(--space-4);z-index:1;padding:var(--space-1) var(--space-3);border:1px solid var(--mb-border);border-radius:var(--radius-pill);background:var(--mb-surface-raised);color:var(--mb-ink-secondary);box-shadow:var(--shadow);font:500 12px/16px var(--font-text)";
  layer.append(mark);
  document.body.prepend(layer);
  setTimeout(() => {
    layer.remove();
  }, LAYER_MOST_MS);
}

if (location.pathname.startsWith(PAGES)) paintLastView().catch(() => undefined);

// A module, so the app's tests can load it as the browser does.
export {};
