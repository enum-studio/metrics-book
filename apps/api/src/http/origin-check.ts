import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";

/** The methods that change nothing. Every other one is checked, a method no route knows included. */
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The endpoints machines call without an Origin: the OAuth token endpoint and
 * the device flow's code request. They answer to a client's credential, never
 * to a session, so a missing Origin is allowed there even beside a cookie. An
 * Origin that is sent is still ours or refused: no CORS is served, so no
 * browser client of another site needs one. Exact paths as sent, never a
 * prefix; http_security_test.ts asserts this list, so a path joins it only
 * with its test.
 */
export const ORIGIN_EXEMPT_PATHS: readonly string[] = [
  "/api/auth/oauth2/token",
  "/api/auth/device/code",
];

const EXEMPT = new Set(ORIGIN_EXEMPT_PATHS);

/**
 * A page on another site could make a visitor's browser send a state-changing
 * request with their cookie. A browser names the origin it sends from, so:
 *
 * - An Origin that is not `publicOrigin` is refused, whatever else the request
 *   carries. It is compared as a parsed origin (scheme, host, port); one with
 *   a path or credentials, or the value "null", is no origin of ours.
 * - No Origin is refused when the request carries the session cookie. A
 *   request with only a bearer token or an API key may have none, since a
 *   machine sends none, and neither may one to the token and device endpoints
 *   (ORIGIN_EXEMPT_PATHS), cookie or not.
 *
 * Better Auth checks the origin of its own routes too; this holds for every
 * route, the ones added later included.
 */
export function originCheck(
  publicOrigin: string,
  sessionCookieName: string,
): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE.has(c.req.method)) return next();
    const sent = c.req.header("origin");
    if (sent === undefined) {
      // The path as sent, which is the one Better Auth routes by (app.ts).
      if (EXEMPT.has(new URL(c.req.url).pathname)) return next();
      const cookie = getCookie(c, sessionCookieName);
      if (cookie === undefined || cookie === "") return next();
      return refused(
        c,
        "A request with a session cookie must name its origin.",
      );
    }
    if (parsedOrigin(sent) === publicOrigin) return next();
    return refused(c, "This request comes from another origin.");
  };
}

function refused(c: Context, message: string): Response {
  return c.json({ error: "origin_refused", message }, 403, {
    "cache-control": "no-store",
  });
}

/**
 * `value` as an origin, or null where it is not exactly one: parsed, so case
 * and the like do not matter, and then nothing may be left over (a path, a
 * trailing slash, credentials, a second value).
 */
function parsedOrigin(value: string): string | null {
  try {
    const { origin } = new URL(value);
    return value.toLowerCase() === origin ? origin : null;
  } catch {
    return null;
  }
}
