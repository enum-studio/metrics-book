import type { AnyRouter } from "@tanstack/react-router";

/**
 * Back, or forward, opens a screen where the reader left it: the row they
 * opened is under their eyes again. The router scrolls to the top on every
 * move, and its own restoration puts a place back once, before a page's
 * blocks have arrived, and carries a table's scroll over to the next page.
 *
 * A place is the window's scroll and that of the tables scrolled inside it,
 * kept in this document's memory for the history entry it was left at. It is
 * put back once the screen has rendered, and again as its blocks arrive, until
 * it has held for a moment, the reader does something or 10 seconds pass.
 * A new visit has no place, so it opens at the top.
 */
type Place = { top: number; tables: ReadonlyMap<string, number> };

/** Entries kept at once; the one left longest ago goes first. */
const MOST_PLACES = 50;
const HOLD_FOR_MS = 10_000;
/** Once the place is reached and nothing has moved for this long, it holds. */
const STILL_FOR_MS = 1_500;
/** What a reader does to move the screen, or to act on it. */
export const READERS = [
  "wheel",
  "touchstart",
  "pointerdown",
  "keydown",
] as const;
/**
 * History entries whose address names a block the reader has arrived at. Back to
 * one is a return to where they left it, not a second arrival.
 */
export const arrived = new Set<string>();

/** The scrolling tables of the screen, named by their block and their place in it. */
function tablesNow(): Map<string, HTMLElement> {
  const counts = new Map<string, number>();
  const tables = new Map<string, HTMLElement>();
  for (const table of document.querySelectorAll<HTMLElement>(
    "main .table-frame",
  )) {
    const block =
      table.closest("[data-block-id]")?.getAttribute("data-block-id") ?? "";
    const index = counts.get(block) ?? 0;
    counts.set(block, index + 1);
    tables.set(`${block}:${String(index)}`, table);
  }
  return tables;
}

const placeNow = (): Place => ({
  top: window.scrollY,
  tables: new Map(
    [...tablesNow()].flatMap(([name, table]) =>
      table.scrollTop > 0 ? [[name, table.scrollTop]] : [],
    ),
  ),
});

const near = (a: number, b: number) => Math.abs(a - b) <= 1;

/** Puts a place back as far as the screen allows; whether it got there. */
function put(place: Place): boolean {
  if (!near(window.scrollY, place.top))
    window.scrollTo({ top: place.top, behavior: "instant" });
  let reached = near(window.scrollY, place.top);
  if (place.tables.size === 0) return reached;
  const tables = tablesNow();
  for (const [name, top] of place.tables) {
    const table = tables.get(name);
    if (table !== undefined && !near(table.scrollTop, top))
      table.scrollTop = top;
    reached &&= table !== undefined && near(table.scrollTop, top);
  }
  return reached;
}

/**
 * Holds the screen while its blocks arrive: `reach` puts it right and says
 * whether it got there. `rows` asks again when blocks only fill their room.
 * `untilTimeIsUp` holds on however long nothing moves, for a screen whose
 * blocks may take longer to answer. Returns how to let go.
 */
export function hold(
  reach: () => boolean,
  rows: boolean,
  untilTimeIsUp = false,
): () => void {
  let still: ReturnType<typeof setTimeout> | undefined;
  const again = () => {
    clearTimeout(still);
    still =
      reach() && !untilTimeIsUp ? setTimeout(release, STILL_FOR_MS) : undefined;
  };
  const sizes = new ResizeObserver(again);
  // A table that arrives in room already held for it changes no height.
  const arrivals = new MutationObserver(again);
  const end = setTimeout(release, HOLD_FOR_MS);
  function release() {
    sizes.disconnect();
    arrivals.disconnect();
    clearTimeout(still);
    clearTimeout(end);
    for (const event of READERS)
      removeEventListener(event, release, { capture: true });
  }
  for (const event of READERS)
    addEventListener(event, release, { capture: true, passive: true });
  sizes.observe(document.body);
  if (rows) arrivals.observe(document.body, { childList: true, subtree: true });
  again();
  return release;
}

/** Keeps the place each history entry is left at, and opens it there again. */
export function keepPlaces(router: AnyRouter) {
  const places = new Map<string, Place>();
  let release: (() => void) | undefined;
  // The browser's own restoration would move the screen being left.
  history.scrollRestoration = "manual";
  addEventListener("pagehide", () => {
    // A reload, or a return to this document's entry, is the browser's.
    history.scrollRestoration = "auto";
  });
  addEventListener("pageshow", (event) => {
    if (event.persisted) history.scrollRestoration = "manual";
  });
  router.subscribe("onBeforeLoad", ({ fromLocation }) => {
    release?.();
    release = undefined;
    const key = fromLocation?.state.__TSR_key;
    if (key === undefined) return;
    places.delete(key);
    places.set(key, placeNow());
    for (const oldest of [...places.keys()].slice(0, -MOST_PLACES))
      places.delete(oldest);
  });
  // After the router's own, which has just scrolled to the top.
  router.subscribe("onRendered", ({ toLocation }) => {
    const key = toLocation.state.__TSR_key;
    const place = key === undefined ? undefined : places.get(key);
    release?.();
    // An address that names a part of the screen leads there the first time.
    const leads = toLocation.hash !== "" && !arrived.has(key ?? "");
    release =
      place === undefined || leads
        ? undefined
        : hold(() => put(place), place.tables.size > 0);
  });
}
