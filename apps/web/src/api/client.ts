import {
  createApi,
  failed as clientFailed,
  NEUTRAL_WORDING,
  read as clientRead,
  type ApiError,
  type Wording,
} from "@metrics-book/client";
import { OPENED_HERE_HEADER, openedHere } from "./opened-here";
import { noteReader } from "./reader";

// The client, its types and its errors are @metrics-book/client, the package
// a custom frontend installs from npm; only the instance and the words are
// the web app's own. The package's sentences are neutral, for any caller; the
// ones below tell a person of this app what to do next.
export * from "@metrics-book/client";

/** The sentence for the one refusal the api sends with a code and no message. */
export const READ_ONLY_VIEW =
  "You are impersonating someone, which is read only, or the impersonation has ended. Exit impersonation to do this.";

/** What the web app says when an answer carries no sentence of the api's. */
export const WEB_WORDING: Wording = {
  unreachable:
    "The server could not be reached. Check your connection, then reload the page.",
  unknown: (status) =>
    `The server answered ${String(status)} without saying why. Reload the page; if it happens again, the api's log has the reason.`,
  readOnlyView: READ_ONLY_VIEW,
};

/** The data of a call that succeeded, or an ApiError in the web app's words. */
export function read<T>(
  request: Parameters<typeof clientRead<T>>[0],
): Promise<T> {
  return clientRead(request, WEB_WORDING);
}

/**
 * `read` for a save whose press the page holds. A reload forgets the press, so
 * the same save after one is sent twice: nothing here says to reload.
 */
export function readSave<T>(
  request: Parameters<typeof clientRead<T>>[0],
): Promise<T> {
  return clientRead(request, {
    ...WEB_WORDING,
    unreachable: NEUTRAL_WORDING.unreachable,
    unknown: NEUTRAL_WORDING.unknown,
  });
}

/** The api's refusal as an ApiError in the web app's words. */
export function failed(
  status: number,
  body: unknown,
  retryAfter?: number,
): ApiError {
  return clientFailed(status, body, retryAfter, WEB_WORDING);
}

export { OPENED_HERE_HEADER, openedHere } from "./opened-here";

/**
 * The api's own origin, with the session cookie. In the app, calls a page's
 * first figure does not need wait for it (after-first-figure.ts, main.tsx).
 */
export const api = createApi({ baseUrl: "" });
api.use({
  onRequest({ request }) {
    if (openedHere()) request.headers.set(OPENED_HERE_HEADER, "1");
    return request;
  },
  // Whom each answer was read for, before it reaches a screen or the
  // answers the tab keeps (kept-answers.ts).
  // It only reads: returning nothing leaves the answer as it is.
  onResponse({ response }) {
    noteReader(response);
  },
});
