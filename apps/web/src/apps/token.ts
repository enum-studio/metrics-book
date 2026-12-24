import { api, ApiError, read } from "../api/client";
import type { operations } from "../api/schema";
import { CallRefused } from "./bridge";
import { APP_PAUSED } from "./gate";

type TokenAnswer =
  operations["create_app_token"]["responses"][200]["content"]["application/json"];

export type TokenFailure = "changed" | "gone" | "paused";

/**
 * The app's `mb.token()`: a fresh statement of the person for each call the
 * app makes to its backend (D3). It names whom and what the screen shows, and
 * the api refuses when either is no longer so.
 *
 * The token is a credential. It goes from the api's answer to the app's port
 * and nowhere else: not into the query cache, which a tab keeps across a
 * reload, nor an address, a log or an error.
 */
export function tokenCall({
  name,
  person,
  origin,
  visit,
  part,
  onPermissions,
  onFailure,
}: {
  name: string;
  person: string;
  origin: string;
  visit: string;
  /** A view on a page: the token holds that view's permission alone. */
  part?: string;
  /** What the person holds, as the api just decided it. */
  onPermissions: (permissions: readonly string[]) => void;
  /** The app is paused, or it, the person or the origin is no longer what the screen shows. */
  onFailure: (failure: TokenFailure) => void;
}) {
  let asked: { by: AbortSignal; answer: Promise<TokenAnswer> } | undefined;
  const ask = async (signal: AbortSignal) => {
    try {
      const { token, expires_at, permissions } = await read(
        api.POST("/api/v1/apps/{name}/token", {
          params: { path: { name } },
          body: { person, origin, visit, ...(part !== undefined && { part }) },
          signal,
        }),
      );
      signal.throwIfAborted();
      onPermissions(permissions);
      return { token, expires_at, permissions };
    } catch (error) {
      if (signal.aborted || !(error instanceof ApiError)) throw error;
      if (error.status === 409)
        onFailure(error.kind === APP_PAUSED ? "paused" : "changed");
      // A part that is no longer in the app's file says nothing about the app.
      if (error.status === 404)
        onFailure(error.kind === "app_part_not_found" ? "changed" : "gone");
      // A part is refused once its permission or what may leave for it is
      // gone, which says nothing about the app either.
      if (part !== undefined && error.status === 403) onFailure("changed");
      throw new CallRefused(error.kind, error.message);
    }
  };
  return (_args: unknown, signal: AbortSignal) => {
    // Calls one page makes at the same moment share one answer; the next asks again.
    if (asked?.by === signal) return asked.answer;
    const mine = {
      by: signal,
      answer: ask(signal).finally(() => {
        if (asked === mine) asked = undefined;
      }),
    };
    asked = mine;
    return mine.answer;
  };
}
