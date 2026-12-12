import {
  createApi,
  failed as clientFailed,
  read as clientRead,
  type ApiError,
  type Wording,
} from "@metrics-book/client";

// The client, its types and its errors are @metrics-book/client, the package
// a custom frontend installs from npm; only the instance and the words are
// the web app's own. The package's sentences are neutral, for any caller; the
// ones below tell a person of this app what to do next.
export * from "@metrics-book/client";

/** The sentence for the one refusal the api sends with a code and no message. */
export const READ_ONLY_VIEW =
  "You are viewing as another person, which is read only, or that view has ended. Return to your account to do this.";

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

/** The api's refusal as an ApiError in the web app's words. */
export function failed(
  status: number,
  body: unknown,
  retryAfter?: number,
): ApiError {
  return clientFailed(status, body, retryAfter, WEB_WORDING);
}

/**
 * Sent on every request of a document the person opened themself, which the
 * api marks `data-opened-here` on its `<html>`: its answers may then be
 * compressed. A document another site opened sends none
 * (apps/api/src/http/compression.ts).
 */
export const OPENED_HERE_HEADER = "x-opened-here";

/** Whether the api marked this document as one the person opened. */
export function openedHere(): boolean {
  return document.documentElement.hasAttribute("data-opened-here");
}

/** The api's own origin, with the session cookie. */
export const api = createApi({ baseUrl: "" });
api.use({
  onRequest({ request }) {
    if (openedHere()) request.headers.set(OPENED_HERE_HEADER, "1");
    return request;
  },
});
