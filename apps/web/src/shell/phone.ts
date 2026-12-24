import { useSyncExternalStore } from "react";

const subscribe = (listener: () => void) => {
  window.addEventListener("resize", listener);
  return () => {
    window.removeEventListener("resize", listener);
  };
};
const under = (width: string) => () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia(`(width < ${width})`).matches;
const matches = under("640px");
const narrow = under("1024px");

/** Whether the window is a phone's: under 640, where the touch target starts too. */
export const usePhone = () =>
  useSyncExternalStore(subscribe, matches, () => false);

/** Whether the window is under 1024, where a list is a card per row. */
export const useNarrow = () =>
  useSyncExternalStore(subscribe, narrow, () => false);
