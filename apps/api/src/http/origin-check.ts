import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { CORS_TOKEN_PATH } from "./cors.js";

/** The methods that change nothing. Every other one is checked, a method no route knows included. */
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The endpoints machines call without an Origin: the OAuth token endpoint and
 * the device flow's code request. They answer to a client's credential, never
 * to a session, so a missing Origin is allowed there even beside a cookie. An
 * Origin that is sent is still ours, or a declared app's under the rules of
 * originCheck, or refused. Exact paths as sent, never a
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
 * - Except an origin a declared app names (access/apps.yml, http/cors.ts),
 *   and only on a request without the session cookie: to the token endpoint,
 *   or to /api/v1 with a bearer credential. Such a request answers to the
 *   app's own token, which the route checks; with the cookie it is refused.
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
  appOrigins: () => ReadonlySet<string> = () => new Set(),
): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE.has(c.req.method)) return next();
    const sent = c.req.header("origin");
    // The path as sent, which is the one Better Auth routes by (app.ts).
    const path = new URL(c.req.url).pathname;
    const cookie = getCookie(c, sessionCookieName);
    const withCookie = cookie !== undefined && cookie !== "";
    if (sent === undefined) {
      if (EXEMPT.has(path)) return next();
      if (!withCookie) return next();
      return refused(
        c,
        "A request with a session cookie must name its origin.",
      );
    }
    if (parsedOrigin(sent) === publicOrigin) return next();
    if (
      !withCookie &&
      appOrigins().has(sent) &&
      (path === CORS_TOKEN_PATH ||
        (path.startsWith("/api/v1/") &&
          /^bearer /iu.test(c.req.header("authorization") ?? "")))
    )
      return next();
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
