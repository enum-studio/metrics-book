import type { QueryClient } from "@tanstack/react-query";
import { meQuery } from "../api/account";
import { KEPT_FOR_MS, ownerOf } from "../api/kept-answers";

/**
 * A reload of a page paints it as this tab last drew it, before the app has
 * arrived. When a page settles, the app keeps the screen's HTML beside the
 * tab's kept answers: in this tab's sessionStorage, for the account that drew
 * it, the build that drew it and the address it was at. The boot script
 * (`boot.ts`) paints it into a layer over the app once a fresh
 * `/api/v1/me` names the same account, the rule kept answers follow, and the
 * app removes the layer once its own page has settled or stopped.
 *
 * The layer is inert: nothing in it can be clicked, focused or read by a
 * screen reader. Frames, scripts and every other element that could load or
 * run anything are left out when it is kept and again when it is painted.
 * Inline styles travel as `data-mb-style` and are set through the style
 * object, which the SPA's content security policy allows where a parsed
 * `style` attribute is refused.
 *
 * `forgetKept` removes it with the kept answers. `boot.ts` holds its own
 * copy of the key and the limits: `last-view.test.ts` holds them equal.
 */
export const LAST_VIEW_KEY = "mb-last-view";

/** The layer's id in the document. */
export const LAST_VIEW_LAYER = "mb-last-view";

/** Pages kept at once; the least recently drawn goes first. */
export const LAST_VIEWS = 3;

/** A kept screen larger than this is not kept: storage is shared. */
export const LAST_VIEW_MOST_CHARS = 1_500_000;

/** Elements never kept or painted: each could load or run something. */
export const UNSAFE_ELEMENTS =
  "script,iframe,frame,object,embed,link,meta,base,style,template,noscript,form,dialog";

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
    for (const name of element.getAttributeNames())
      if (
        name.startsWith("on") ||
        name === "srcdoc" ||
        name === "formaction" ||
        ((name === "href" || name === "src" || name === "xlink:href") &&
          /^\s*(javascript|data|vbscript):/i.test(
            element.getAttribute(name) ?? "",
          ))
      )
        element.removeAttribute(name);
    const style = element.getAttribute("style");
    if (style !== null) {
      element.removeAttribute("style");
      element.setAttribute("data-mb-style", style);
    }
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
 * Keeps the screen as drawn now for the address the tab is at. Called when a
 * page has settled; does nothing for a tab whose account is not known.
 */
export function keepLastView(
  client: QueryClient,
  storage: Storage = sessionStorage,
  now = Date.now(),
) {
  const me = client.getQueryData(meQuery.queryKey);
  const root = document.getElementById("root");
  if (me === undefined || root === null) return;
  const owner = ownerOf(me);
  const copy = root.cloneNode(true) as HTMLElement;
  inert(copy);
  const html = copy.innerHTML;
  const address = location.pathname + location.search;
  let kept = read(storage);
  const build = buildOf(document);
  if (kept === null || kept.owner !== owner || kept.build !== build)
    kept = { owner, build, views: {} };
  const others = Object.entries(kept.views).filter(
    ([kept]) => kept !== address,
  );
  if (html.length > LAST_VIEW_MOST_CHARS) {
    write(storage, { ...kept, views: Object.fromEntries(others) });
    return;
  }
  const sheets = [
    ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
  ]
    .map((link) => link.getAttribute("href") ?? "")
    .filter((href) => href.startsWith("/assets/"));
  const views = others
    .filter(([, view]) => now - view.at <= KEPT_FOR_MS)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, LAST_VIEWS - 1);
  kept.views = Object.fromEntries([
    ...views,
    [address, { html, sheets, at: now }],
  ]);
  write(storage, kept);
}

function write(storage: Storage, kept: LastView) {
  try {
    storage.setItem(LAST_VIEW_KEY, JSON.stringify(kept));
  } catch {
    // Full: nothing is painted rather than an old screen.
    storage.removeItem(LAST_VIEW_KEY);
  }
}

/** Removes every kept screen; with the kept answers (`forgetKept`). */
export function forgetLastView(storage: Storage = sessionStorage) {
  storage.removeItem(LAST_VIEW_KEY);
  endLastView();
}

/** Removes the painted layer: the app's own page has taken over. */
export function endLastView() {
  document.getElementById(LAST_VIEW_LAYER)?.remove();
}

/** Runs `then` once the browser is idle, or soon where it cannot say. */
export function whenIdle(then: () => void) {
  if (typeof requestIdleCallback === "function")
    requestIdleCallback(then, { timeout: 2000 });
  else setTimeout(then, 200);
}
