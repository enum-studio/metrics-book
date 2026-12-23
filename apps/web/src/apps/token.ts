import type { Client } from "@metrics-book/client";
import { api, ApiError, read } from "../api/client";
import { CallRefused } from "./bridge";

type TokenAnswer = {
  token: string;
  expires_at: number;
  permissions: string[];
};
type TokenPaths = {
  "/api/v1/apps/{name}/token": {
    post: {
      parameters: { path: { name: string } };
      requestBody: {
        content: {
          "application/json": { person: string; origin: string; visit: string };
        };
      };
      responses: {
        200: { content: { "application/json": TokenAnswer } };
      };
    };
  };
};
// The same client, so the same cookie, checks and middleware. The path is
// typed here until the OpenAPI file has it; then this is `api` itself.
const appsApi = api as unknown as Client<TokenPaths>;

export type TokenFailure = "changed" | "gone";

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
  onPermissions,
  onFailure,
}: {
  name: string;
  person: string;
  origin: string;
  visit: string;
  /** What the person holds, as the api just decided it. */
  onPermissions: (permissions: readonly string[]) => void;
  /** The person, the origin or the app is no longer what the screen shows. */
  onFailure: (failure: TokenFailure) => void;
}) {
  let asked: { by: AbortSignal; answer: Promise<TokenAnswer> } | undefined;
  const ask = async (signal: AbortSignal) => {
    try {
      const { token, expires_at, permissions } = await read(
        appsApi.POST("/api/v1/apps/{name}/token", {
          params: { path: { name } },
          body: { person, origin, visit },
          signal,
        }),
      );
      signal.throwIfAborted();
      onPermissions(permissions);
      return { token, expires_at, permissions };
    } catch (error) {
      if (signal.aborted || !(error instanceof ApiError)) throw error;
      if (error.status === 409) onFailure("changed");
      if (error.status === 404) onFailure("gone");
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
