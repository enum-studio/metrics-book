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
 * On a page's address it also starts the page screen's code, and the code
 * the carried definition's blocks draw with, from the build's list in the
 * HTML (vite.config.ts, pageCode): the app would ask for them only once its
 * own script has run.
 *
 * This file imports nothing, so it is a script of its own, about 1.2 KB
 * compressed, loaded ahead of the app. Its keys are the app's:
 * `early-read.test.ts` holds them equal, and `boot-code.test.ts` its copy
 * of the renderers' names.
 */
const EARLY_READS_KEY = "mb-early-reads";
const SHARED_FILTERS_KEY = "mb-shared-filters";
const KEPT_KEY = "mb-kept-answers";
const EARLY_READ_GLOBAL = "__mbEarlyRead";
const EARLY_READ_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const UNCLAIMED_MS = 20_000;
const PAGES = "/pages/";
const INLINE_ID = "mb-page";
// The build's list of a page screen's code (vite.config.ts, pageCode).
const CODE_ID = "mb-page-code";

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

/** The HTML's data block that carries the open page's definition. */
function inlineBlock(): Element | undefined {
  // The parser's block is a child of <body> itself; the app, which may have
  // drawn already, never puts a script there (pages/page-inline.ts).
  return [...document.body.children].find(
    (child) =>
      child.id === INLINE_ID &&
      child.tagName === "SCRIPT" &&
      child.getAttribute("type") === "application/json",
  );
}

/** Sends the body the HTML carries, when the app will build the same one. */
function carried(path: string) {
  if (location.search !== "" || keeps(path)) return;
  const block = inlineBlock();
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

type Renderer = "line" | "markdown" | "custom";

/** As pages/blocks/renderers.ts names a block's first-use code; a copy, as this file imports nothing. */
export function renderersOf(block: object): Renderer[] {
  // A block with `draw` is drawn by the custom block's code
  // (pages/content.tsx), whatever its name.
  const drawn = Object.values(block).some(
    (inputs: unknown) =>
      typeof inputs === "object" &&
      inputs !== null &&
      Reflect.get(inputs, "draw") !== undefined,
  );
  if (drawn || "custom" in block) return ["custom"];
  if ("trend" in block) return ["line"];
  if ("kpi_tiles" in block) {
    const inputs: unknown = Reflect.get(block, "kpi_tiles");
    return typeof inputs === "object" &&
      inputs !== null &&
      !Array.isArray(inputs) &&
      Reflect.get(inputs, "sparkline") === true
      ? ["line"]
      : [];
  }
  if ("prose" in block || "metric_card" in block) return ["markdown"];
  return [];
}

/**
 * Starts downloading code the app would ask for only once its own script has
 * run: scripts as module preloads, which the app's import then takes, and
 * styles as preloads. Only the build's own assets.
 */
function preload(files: unknown) {
  if (!Array.isArray(files)) return;
  for (const file of files) {
    if (typeof file !== "string" || !/^\/assets\/[\w.-]+\.(js|css)$/.test(file))
      continue;
    const link = document.createElement("link");
    if (file.endsWith(".css")) {
      link.rel = "preload";
      link.setAttribute("as", "style");
      // As the app's own style link asks (Vite's preload helper), so the
      // browser takes this download instead of starting another.
      link.setAttribute("crossorigin", "");
    } else link.rel = "modulepreload";
    link.href = file;
    document.head.append(link);
  }
}

/** The build's list of a page screen's code: the page's own, and each renderer's. */
function pageCode(): Record<string, unknown> | undefined {
  const list = document.getElementById(CODE_ID);
  if (list === null) return undefined;
  const parsed: unknown = JSON.parse(list.textContent);
  return typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>)
    : undefined;
}

/** The code the carried definition's blocks draw with, as renderers.ts loads it. */
function renderersCarried(code: Record<string, unknown>, path: string) {
  const block = inlineBlock();
  if (block === undefined) return;
  const inline: unknown = JSON.parse(block.textContent);
  if (typeof inline !== "object" || inline === null) return;
  if (Reflect.get(inline, "path") !== path) return;
  const sections: unknown = Reflect.get(
    Reflect.get(inline, "answer") ?? {},
    "sections",
  );
  if (!Array.isArray(sections)) return;
  const wanted = new Set<Renderer>();
  for (const section of sections as unknown[]) {
    const blocks: unknown =
      typeof section === "object" && section !== null
        ? Reflect.get(section, "blocks")
        : undefined;
    if (!Array.isArray(blocks)) continue;
    for (const each of blocks as unknown[])
      if (typeof each === "object" && each !== null)
        for (const renderer of renderersOf(each)) wanted.add(renderer);
  }
  for (const renderer of wanted) preload(code[renderer]);
}

function start() {
  if (!location.pathname.startsWith(PAGES)) return;
  const code = pageCode();
  preload(code?.page);
  const path = openPath();
  const replayed = path === undefined || replay(path);
  // The data block follows the app's scripts in the HTML: this script runs
  // as soon as it arrives, so it waits for the document when it is early.
  const arrived = () => {
    if (path === undefined) return;
    try {
      if (!replayed) carried(path);
    } catch {
      // Storage blocked or a block unreadable: the app reads as always.
    }
    try {
      if (code !== undefined) renderersCarried(code, path);
    } catch {
      // A block unreadable: each block loads its own code, as always.
    }
  };
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", arrived, { once: true });
  else arrived();
}

try {
  start();
} catch {
  // Storage blocked or unreadable: the app reads as it always does.
}
