import type { QueryClient } from "@tanstack/react-query";
import { tellSigningOut } from "../apps/signing-out";
import { meQuery } from "./account";
import { ApiError } from "./client";
import { forgetKept } from "./kept-answers";

/** Where a sign-in lands when the current address cannot be a return path. */
export const HOME = "/catalog";

/** A longer address could outgrow a request line; sign-in lands at HOME. */
export const MAX_RETURN = 2048;

/**
 * Where a sign-in may return to: a path on this origin and nothing else. It
 * starts with one "/", is visible ASCII, and holds no second "/" in a row and
 * no backslash, encoded or not, so it cannot name another host or scheme.
 * Anything else falls back to HOME. The api checks the address again where
 * sign-in redirects (authorizeReturn in apps/api/src/auth/sign-in-page.ts),
 * so this is the first of two checks, not the only one.
 */
export function returnPath(value: string): string {
  if (value.length > MAX_RETURN) return HOME;
  if (!/^\/[\x21-\x7e]*$/.test(value)) return HOME;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return HOME;
  }
  if (/\/\/|\\/.test(value) || /\/\/|\\/.test(decoded)) return HOME;
  const url = new URL(value, "http://return.invalid");
  return url.origin === "http://return.invalid" ? value : HOME;
}

/** The sign-in page, saying the session ended, set to return to `path`. */
export function signInAddress(path: string) {
  return `/sign-in?ended=1&return=${encodeURIComponent(returnPath(path))}`;
}

/**
 * Sends a signed-in reader to sign-in once the api answers 401: their
 * session ended mid-use. Only a person is sent: the anonymous demo and a
 * reader who never signed in stay where they are. Several queries failing at
 * once send the reader once.
 *
 * Only the path goes along, not what stands after it: someone else may sign in
 * there, and the filters in the address are this person's. The same person gets
 * a page's filters back from what this browser keeps under their id
 * (pages/shared-filters.ts). A link opened without a session never comes here:
 * the api sends it to sign-in with its whole address (apps/api/src/http/gate.ts).
 */
export function onSessionEnd(
  client: QueryClient,
  go: (address: string) => void = (address) => {
    window.location.assign(address);
  },
) {
  let sent = false;
  return (error: unknown) => {
    if (sent || !(error instanceof ApiError) || error.status !== 401) return;
    if (client.getQueryData(meQuery.queryKey)?.kind !== "person") return;
    sent = true;
    tellSigningOut();
    forgetKept();
    go(signInAddress(window.location.pathname));
  };
}
