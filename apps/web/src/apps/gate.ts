/*
 * What stops the page of a paused app. The api refuses its token and its
 * reads, but a page that is open keeps its port and may never ask for either.
 * So the shell reads the menu before it answers for itself, and once the app
 * is paused or gone, the frame's port and the frame end. No frame of the app
 * is drawn again until the menu has been read since.
 */
import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { api, ApiError, read } from "../api/client";
import { shellQueryKey } from "../pages/shell-key";
import { CallRefused } from "./bridge";
import type { ShellApp } from "./contract";

/** The api's code for what a paused app asks. */
export const APP_PAUSED = "apps.paused";
/** The api's code for an app the person cannot open, or that is no longer there. */
export const APP_GONE = "app_not_found";

export type Stopped = "paused" | "gone";

type Heard = { why: Stopped; reads: number; failures: number };

/** Outlives the page that heard it: coming back to the app draws nothing. */
const heard = new WeakMap<QueryClient, Map<string, Heard>>();

/** What is drawn from what was heard. */
const listeners = new Set<() => void>();

const menuReads = (client: QueryClient) => {
  const state = client.getQueryState(shellQueryKey);
  return {
    reads: state?.dataUpdateCount ?? 0,
    failures: state?.errorUpdateCount ?? 0,
  };
};

/** Remembers that the api or the menu said the app is paused or gone. */
export function holdStopped(client: QueryClient, name: string, why: Stopped) {
  const apps = heard.get(client) ?? new Map<string, Heard>();
  heard.set(client, apps.set(name, { why, ...menuReads(client) }));
  for (const changed of listeners) changed();
}

/**
 * What was said of the app, while the menu has not been read since. `unread`
 * says that a read was tried and failed.
 */
export function heldStop(client: QueryClient, name: string) {
  const stop = heard.get(client)?.get(name);
  if (stop === undefined) return undefined;
  const now = menuReads(client);
  if (now.reads > stop.reads) return undefined;
  return { why: stop.why, unread: now.failures > stop.failures };
}

/**
 * `heldStop` for these apps, drawn again as soon as any part of the tab hears
 * of a stop, or the menu is read or fails to be.
 */
export function useHeldStops(client: QueryClient, names: readonly string[]) {
  const subscribe = useCallback(
    (changed: () => void) => {
      listeners.add(changed);
      const unsubscribe = client.getQueryCache().subscribe(changed);
      return () => {
        listeners.delete(changed);
        unsubscribe();
      };
    },
    [client],
  );
  useSyncExternalStore(subscribe, () =>
    names
      .map((name) => {
        const stop = heldStop(client, name);
        return stop === undefined ? "" : `${stop.why} ${String(stop.unread)}`;
      })
      .join("\n"),
  );
  return (name: string) => heldStop(client, name);
}

/** The same for one app. */
export const useHeldStop = (client: QueryClient, name: string) =>
  useHeldStops(client, [name])(name);

export type Gate = {
  /** Aborted once the app is stopped: what waits for the person closes. */
  signal: AbortSignal;
  /** The api or the menu says the app does nothing any more. */
  stop: (why: Stopped) => void;
  /**
   * Reads the menu now, and stops and refuses where it no longer has the app
   * open. It asks for no token: each one counts against the person's allowance,
   * and a refused one writes an audit row. Answers with the person's apps as that
   * read has them.
   */
  check: (signal: AbortSignal) => Promise<readonly ShellApp[]>;
};

export function appGate(
  name: string,
  /** Refuses an answer read for someone else, by throwing. */
  judge: (answer: Response) => void,
  onStop: (why: Stopped) => void,
): Gate {
  const stopped = new AbortController();
  const stop = (why: Stopped) => {
    if (stopped.signal.aborted) return;
    stopped.abort();
    onStop(why);
  };
  return {
    signal: stopped.signal,
    stop,
    async check(signal) {
      let shell;
      try {
        shell = await read(
          api.GET("/api/v1/shell", { signal }).then((answer) => {
            judge(answer.response);
            return answer;
          }),
        );
      } catch (error) {
        if (signal.aborted || !(error instanceof ApiError)) throw error;
        throw new CallRefused(error.kind, error.message);
      }
      const app = shell.apps?.find((each) => each.name === name);
      if (app === undefined) stop("gone");
      else if (app.paused !== undefined) stop("paused");
      if (stopped.signal.aborted)
        throw new CallRefused(APP_PAUSED, "This app is closed.");
      return shell.apps ?? [];
    },
  };
}
