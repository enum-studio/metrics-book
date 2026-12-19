import { useSyncExternalStore } from "react";
import type { LayoutWidth } from "./placement";
import { forgetTyping, typing } from "./typing";

const below = (width: number) =>
  typeof window.matchMedia === "function" &&
  window.matchMedia(`(width < ${String(width)}px)`).matches;

/** Phone under 640, tablet under 1024, else desktop, as the layout files mean them. */
const layoutWidth = (): LayoutWidth =>
  below(640) ? "phone" : below(1024) ? "tablet" : "desktop";

/** How often a held width asks again: a field can be emptied without an event. */
const RECHECK_MS = 250;

/** The width the page is drawn at, which typing and a press hold. */
let drawn: LayoutWidth | undefined;
let pressed = false;
let readers = 0;

const snapshot = () => {
  if (drawn === undefined || !(pressed || typing())) drawn = layoutWidth();
  return drawn;
};

// A part that moved between a press and its release would lose the click.
const press = () => {
  pressed = true;
};
const release = () => {
  pressed = false;
};
const PRESSES = [
  ["pointerdown", press],
  ["pointerup", release],
  ["pointercancel", release],
  ["contextmenu", release],
] as const;

const subscribe = (listener: () => void) => {
  let again: number | undefined;
  const check = () => {
    window.clearTimeout(again);
    listener();
    if (drawn !== layoutWidth()) again = window.setTimeout(check, RECHECK_MS);
  };
  if (readers === 0)
    for (const [type, note] of PRESSES)
      document.addEventListener(type, note, true);
  readers += 1;
  window.addEventListener("resize", check);
  return () => {
    window.removeEventListener("resize", check);
    window.clearTimeout(again);
    readers -= 1;
    if (readers > 0) return;
    // With no page on screen there is nothing typed to keep.
    for (const [type, note] of PRESSES)
      document.removeEventListener(type, note, true);
    drawn = undefined;
    pressed = false;
    forgetTyping();
  };
};

/**
 * The window's layout width, read again when the window is resized. It does not
 * change under a press, a field in use or one holding typed text.
 */
export const useLayoutWidth = () =>
  useSyncExternalStore(subscribe, snapshot, () => "desktop" as const);
