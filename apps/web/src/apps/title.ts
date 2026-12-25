import { useSyncExternalStore } from "react";

/*
 * The title an app gave itself, for the top bar of a narrow screen. The app's
 * own name is never taken from here: the top bar reads it from the declaration.
 */
let shown = "";
const listeners = new Set<() => void>();

export function showAppTitle(title: string) {
  shown = title;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const useAppTitle = () => useSyncExternalStore(subscribe, () => shown);
