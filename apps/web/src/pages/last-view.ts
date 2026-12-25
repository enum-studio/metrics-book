import type { QueryClient } from "@tanstack/react-query";
import { meQuery } from "../api/account";
import { KEPT_FOR_MS, ownerOf } from "../api/kept-answers";

/**
 * A reload of a page paints it as this tab last drew it, before the app has
 * arrived. When a page settles, the app keeps the screen's HTML beside the
 * tab's kept answers: in this tab's sessionStorage, for the account that drew
 * it, the build that drew it and the address it was at. The boot script
 * (`boot.ts`) paints it into a layer over the app once a fresh
 * `/api/v1/me` names the same account, the rule kept answers follow. A
 * refused or failed `/api/v1/me` removes it.
 *
 * The app removes the layer as its own page settles, fails, is refused or is
 * left, and marks the document so a layer painted late is never put up; the
 * boot script removes it after 10 seconds whatever happens.
 *
 * The layer is inert: nothing in it can be clicked, focused or read by a
 * screen reader. Every element that could load or run anything is left out,
 * and every attribute that could, or that names an element (`id`, `name`,
 * `for`), is dropped, when it is kept and again when it is painted, since
 * storage is not trusted. Inline styles travel as `data-mb-style` and are set
 * through the style object, which the SPA's content security policy allows
 * where a parsed `style` attribute is refused.
 *
 * `forgetKept` removes it with the kept answers, and nothing is kept after
 * that until the page goes away. `boot.ts` holds its own copy of the key,
 * the rules and the limits: `last-view_security_test.ts` holds them equal.
 */
export const LAST_VIEW_KEY = "mb-last-view";

/** The layer's id in the document. */
export const LAST_VIEW_LAYER = "mb-last-view";

/** Set on the document once the app's page has taken over. */
export const LAST_VIEW_ENDED = "data-mb-last-view-ended";

/** Pages kept at once; the least recently drawn goes first. */
export const LAST_VIEWS = 3;

/** All kept screens together, as stored, stay under this: storage is shared. */
export const LAST_VIEW_MOST_CHARS = 1_500_000;

/** Elements never kept or painted: each could load or run something. */
export const UNSAFE_ELEMENTS =
  "script,iframe,frame,object,embed,link,meta,base,style,template,noscript,form,dialog,audio,video,portal,animate,set,animateMotion,animateTransform";

/**
 * Attributes never kept or painted: each could load, navigate or name an
 * element. Nothing in the layer can be clicked, so no link needs its target.
 */
export const DROPPED_ATTRIBUTES =
  " id name for href xlink:href srcset ping poster background action formaction srcdoc style ";

/** A `src` that is not a plain address, once spaces and controls are gone. */
export const UNSAFE_URL = /^(javascript|data|vbscript):/i;

/** Spaces and control characters, which a browser skips in a URL's scheme. */
export const URL_SKIPPED = /[\s\u0000-\u001f]/g;

/** Set once the tab leaves its account: nothing is kept after that. */
let forgotten = false;

type View = { html: string; sheets: string[]; at: number };
export type LastView = {
  owner: string;
  build: string;
  views: Record<string, View>;
};

/**
 * The build that drew the screen: the HTML's own scripts, whose addresses
 * carry their content hash. The boot script reads the same from the same
 * document, so a new release paints nothing kept by the old one.
 */
export function buildOf(document: Document) {
  return [
    ...document.querySelectorAll<HTMLScriptElement>("script[type=module][src]"),
  ]
    .map((script) => script.getAttribute("src"))
    .join(" ");
}

/** Removes what could load or run, and moves inline styles aside. */
export function inert(root: ParentNode) {
  for (const element of root.querySelectorAll(UNSAFE_ELEMENTS))
    element.remove();
  for (const element of root.querySelectorAll("*")) {
    const style = element.getAttribute("style");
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
    if (style !== null) element.setAttribute("data-mb-style", style);
  }
}

function read(storage: Storage): LastView | null {
  try {
    const kept: unknown = JSON.parse(storage.getItem(LAST_VIEW_KEY) ?? "null");
    if (typeof kept !== "object" || kept === null) return null;
    const views: unknown = Reflect.get(kept, "views");
    if (
      typeof Reflect.get(kept, "owner") === "string" &&
      typeof Reflect.get(kept, "build") === "string" &&
      typeof views === "object" &&
      views !== null
    )
      return kept as LastView;
  } catch {
    // Unreadable: started again below.
  }
  return null;
}

/**
 * Keeps the screen as drawn now for `address`, the page that settled. Does
 * nothing once the tab has left it or its account, or when the account is not
 * known.
 */
export function keepLastView(
  client: QueryClient,
  address: string,
  storage: Storage = sessionStorage,
  now = Date.now(),
) {
  const me = client.getQueryData(meQuery.queryKey);
  const root = document.getElementById("root");
  if (
    forgotten ||
    me === undefined ||
    root === null ||
    location.pathname + location.search !== address
  )
    return;
  const owner = ownerOf(me);
  const copy = root.cloneNode(true) as HTMLElement;
  inert(copy);
  // What an app answered stays in this tab's memory alone (D17): the copy
  // keeps each place and none of the words.
  for (const cell of copy.querySelectorAll("[data-live-cell]")) {
    cell.textContent = "";
    // Its hover, and the length and "no value" a tile says of the answer.
    for (const name of ["title", "data-mb-style", "data-kpi-missing"])
      cell.removeAttribute(name);
  }
  // A short message may be an app's own words.
  for (const region of copy.querySelectorAll(".command-notice-region"))
    region.textContent = "";
  const view: View = {
    html: copy.innerHTML,
    sheets: [
      ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
    ]
      .map((link) => link.getAttribute("href") ?? "")
      .filter((href) => href.startsWith("/assets/")),
    at: now,
  };
  let kept = read(storage);
  const build = buildOf(document);
  if (kept === null || kept.owner !== owner || kept.build !== build)
    kept = { owner, build, views: {} };
  const others = Object.entries(kept.views)
    .filter(([kept, view]) => kept !== address && now - view.at <= KEPT_FOR_MS)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, LAST_VIEWS - 1);
  // The newest first: older screens go until all of them fit, and a screen
  // too large on its own is not kept.
  for (const views of [
    ...others.map((_, count) => [
      [address, view] as const,
      ...others.slice(0, others.length - count),
    ]),
    [[address, view] as const],
    others,
  ]) {
    const text = JSON.stringify({ ...kept, views: Object.fromEntries(views) });
    if (text.length <= LAST_VIEW_MOST_CHARS) {
      write(storage, text);
      return;
    }
  }
  storage.removeItem(LAST_VIEW_KEY);
}

function write(storage: Storage, text: string) {
  try {
    storage.setItem(LAST_VIEW_KEY, text);
  } catch {
    // Full: nothing is painted rather than an old screen.
    storage.removeItem(LAST_VIEW_KEY);
  }
}

/**
 * Removes every kept screen and keeps nothing more until the page goes away;
 * with the kept answers (`forgetKept`).
 */
export function forgetLastView(storage: Storage = sessionStorage) {
  forgotten = true;
  storage.removeItem(LAST_VIEW_KEY);
  endLastView();
}

/** Removes the painted layer, and any painted later: the app has taken over. */
export function endLastView() {
  document.documentElement.setAttribute(LAST_VIEW_ENDED, "");
  document.getElementById(LAST_VIEW_LAYER)?.remove();
}

/** Runs `then` once the browser is idle, or soon where it cannot say. */
export function whenIdle(then: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(then, { timeout: 2000 });
    return () => {
      cancelIdleCallback(id);
    };
  }
  const id = setTimeout(then, 200);
  return () => {
    clearTimeout(id);
  };
}
