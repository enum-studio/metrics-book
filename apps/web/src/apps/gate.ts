/*
 * What stops the page of a paused app. The api refuses its token and its
 * reads, but a page that is open keeps its port and may never ask for either.
 * So the shell reads the menu before it answers for itself, and once the app
 * is paused or gone, the frame's port and the frame end.
 */
import { api, ApiError, read } from "../api/client";
import { CallRefused } from "./bridge";

/** The api's code for what a paused app asks. */
export const APP_PAUSED = "apps.paused";

export type Stopped = "paused" | "gone";

export type Gate = {
  /** Aborted once the app is stopped: what waits for the person closes. */
  signal: AbortSignal;
  /** The api or the menu says the app does nothing any more. */
  stop: (why: Stopped) => void;
  /**
   * Reads the menu now, and stops and refuses where it no longer has the app
   * open. It asks for no token: each one writes an audit row.
   */
  check: (signal: AbortSignal) => Promise<void>;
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
    },
  };
}
