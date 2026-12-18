import { useSyncExternalStore } from "react";
import type { LayoutWidth } from "./placement";
import { noteTyping, typing } from "./typing";

const below = (width: number) =>
  typeof window.matchMedia === "function" &&
  window.matchMedia(`(width < ${String(width)}px)`).matches;

/** Phone under 640, tablet under 1024, else desktop, as the layout files mean them. */
const layoutWidth = (): LayoutWidth =>
  below(640) ? "phone" : below(1024) ? "tablet" : "desktop";

/** The width the page is drawn at, which typing holds. */
let drawn: LayoutWidth | undefined;
let readers = 0;

const snapshot = () => {
  if (drawn === undefined || !typing()) drawn = layoutWidth();
  return drawn;
};

const subscribe = (listener: () => void) => {
  const typedIn = (event: Event) => {
    noteTyping(event);
    listener();
  };
  // Focus has not arrived anywhere yet while the old field is being left.
  const left = () => {
    setTimeout(listener);
  };
  readers += 1;
  window.addEventListener("resize", listener);
  document.addEventListener("input", typedIn, true);
  document.addEventListener("focusout", left);
  return () => {
    window.removeEventListener("resize", listener);
    document.removeEventListener("input", typedIn, true);
    document.removeEventListener("focusout", left);
    readers -= 1;
    // With no page on screen there is nothing typed to keep.
    if (readers === 0) drawn = undefined;
  };
};

/**
 * The window's layout width, read again when the window is resized. It does not
 * change under a field in use or one holding typed text.
 */
export const useLayoutWidth = () =>
  useSyncExternalStore(subscribe, snapshot, () => "desktop" as const);
