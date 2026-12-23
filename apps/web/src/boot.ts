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
 * This file imports nothing, so it is a script of its own, about 2 KB
 * compressed, loaded ahead of the app. Its keys are the app's:
 * `early-read.test.ts` holds them equal, and `boot-code.test.ts` its copy
 * of the renderers' names.
 */
const EARLY_READS_KEY = "mb-page-reads";
// Where records were before, with the shared filters' text and whose they were.
const EARLIER_READS_KEY = "mb-early-reads";
const SHARED_FILTERS_KEY = "mb-shared-filters";
const SHARED_CLEARED_KEY = "mb-shared-cleared";
const KEPT_KEY = "mb-kept-answers";
const EARLY_READ_GLOBAL = "__mbEarlyRead";
const EARLY_READ_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const UNCLAIMED_MS = 20_000;
const PAGES = "/pages/";
const INLINE_ID = "mb-page";
// The build's list of a page screen's code (vite.config.ts, pageCode).
const CODE_ID = "mb-page-code";

/**
 * The shared filters the app will read here (`sharedText`): the tab's own, unless
 * they were cleared since or nothing says they were not, or the last made in any.
 */
const sharedText = () => {
  const cleared = localStorage.getItem(SHARED_CLEARED_KEY);
  const own =
    cleared !== null && sessionStorage.getItem(SHARED_CLEARED_KEY) === cleared
      ? sessionStorage.getItem(SHARED_FILTERS_KEY)
      : null;
  return (own ?? localStorage.getItem(SHARED_FILTERS_KEY)) || null;
};

/** The digest a record holds of those filters (`sharedNow`, pages/early-read.ts). */
const sharedNow = () => {
  const text = sharedText();
  if (text === null) return null;
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at++)
    hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  return hash >>> 0;
};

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
    // Ahead of the page's code, which the browser also asks for at once.
    priority: "high",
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
    shared !== sharedNow()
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
  const stored: unknown = JSON.parse(sharedText() ?? "null");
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
  // A block with `draw` draws its marks with the custom block's code
  // (pages/content.tsx), whatever its name; a table keeps its own around them.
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
  const path = openPath();
  // The read first: it goes out ahead of the page's code, which the api
  // answers in turn on the same connection.
  const replayed = path === undefined || replay(path);
  // The data block follows the app's scripts in the HTML: this script runs
  // as soon as it arrives, so it waits for the document when it is early.
  const read = () => {
    try {
      if (path !== undefined && !replayed) carried(path);
    } catch {
      // Storage blocked or a block unreadable: the app reads as always.
    }
  };
  const renderers = () => {
    try {
      if (path !== undefined && code !== undefined)
        renderersCarried(code, path);
    } catch {
      // A block unreadable: each block loads its own code, as always.
    }
  };
  if (document.readyState === "loading") {
    // The read waits for its data block; the page's code need not.
    preload(code?.page);
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        read();
        renderers();
      },
      { once: true },
    );
  } else {
    read();
    preload(code?.page);
    renderers();
  }
}

try {
  // On every screen of the app, so they go whether or not this visit records a read.
  localStorage.removeItem(EARLIER_READS_KEY);
} catch {
  // Storage blocked: nothing was recorded.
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
