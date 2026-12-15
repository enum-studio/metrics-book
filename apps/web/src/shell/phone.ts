import { useSyncExternalStore } from "react";

const subscribe = (listener: () => void) => {
  window.addEventListener("resize", listener);
  return () => {
    window.removeEventListener("resize", listener);
  };
};
const matches = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(width < 640px)").matches;

/** Whether the window is a phone's: under 640, where the touch target starts too. */
export const usePhone = () =>
  useSyncExternalStore(subscribe, matches, () => false);
