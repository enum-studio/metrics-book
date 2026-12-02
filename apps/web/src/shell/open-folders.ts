import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
const fallbacks = new Map<string, string>();

function read(key: string, firstVisit: readonly string[]): string {
  const initial = fallbacks.get(key) ?? JSON.stringify(firstVisit);
  try {
    return localStorage.getItem(key) ?? initial;
  } catch {
    return initial;
  }
}

function write(key: string, paths: readonly string[]) {
  const value = JSON.stringify(paths);
  fallbacks.set(key, value);
  try {
    localStorage.setItem(key, value);
  } catch {
    // A private window keeps the folders open for this visit only.
  }
  for (const listener of listeners) listener();
}

function parse(value: string): readonly string[] {
  if (value === "") return [];
  try {
    const paths: unknown = JSON.parse(value);
    return Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * The folders the reader opened in a sidebar tree, remembered in this
 * browser under `key`. Before the reader opens or closes anything,
 * `firstVisit` is open.
 */
export function useOpenFolders(key: string, firstVisit: readonly string[]) {
  const value = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => read(key, firstVisit),
  );
  return [
    new Set(parse(value)),
    (path: string, isOpen: boolean) => {
      const next = new Set(parse(read(key, firstVisit)));
      if (isOpen) next.add(path);
      else next.delete(path);
      write(key, [...next]);
    },
  ] as const;
}
