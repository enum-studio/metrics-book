import { useSyncExternalStore } from "react";
import type { LayoutDefinition } from "./placement";

/** Which of a layout's three arrangements the window is drawn with. */
export type LayoutWidth = keyof LayoutDefinition["widths"];

const below = (width: number) =>
  typeof window.matchMedia === "function" &&
  window.matchMedia(`(width < ${String(width)}px)`).matches;

/** Phone under 640, tablet under 1024, else desktop, as the layout files mean them. */
const layoutWidth = (): LayoutWidth =>
  below(640) ? "phone" : below(1024) ? "tablet" : "desktop";

const subscribe = (listener: () => void) => {
  window.addEventListener("resize", listener);
  return () => {
    window.removeEventListener("resize", listener);
  };
};

/** The window's layout width, read again when the window is resized. */
export const useLayoutWidth = () =>
  useSyncExternalStore(subscribe, layoutWidth, () => "desktop" as const);
