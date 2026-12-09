import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";

/** The token endpoint, where a declared app's browser code exchanges its code and refreshes. */
export const CORS_TOKEN_PATH = "/api/auth/oauth2/token";

/** Whether CORS may be served on this path at all: /api/v1 and the token endpoint, nothing else. */
export function corsPath(path: string): boolean {
  return path.startsWith("/api/v1/") || path === CORS_TOKEN_PATH;
}

/**
 * CORS for the browser origins declared apps name in access/apps.yml, and for
 * nothing else (docs/decisions/auth.md, declared apps). Only on /api/v1 and
 * the token endpoint (the path as sent, which is what routes by). The allowed
 * origin is the request's own, exactly, never `*`; credentials are never
 * allowed, so a browser never sends or reads with our session cookie
 * cross-origin, and a request that carries the cookie anyway gets no CORS
 * headers. A preflight from a declared origin answers 204 with no body and no
 * credential check; from any other origin it goes on like every other
 * request, with no CORS headers. The request headers allowed are Authorization and
 * Content-Type.
 */
export function declaredAppCors(
  origins: () => ReadonlySet<string>,
  sessionCookieName: string,
): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header("origin");
    const path = new URL(c.req.url).pathname;
    const cookie = getCookie(c, sessionCookieName);
    if (
      origin === undefined ||
      !corsPath(path) ||
      !origins().has(origin) ||
      (cookie !== undefined && cookie !== "")
    )
      return next();
    if (
      c.req.method === "OPTIONS" &&
      c.req.header("access-control-request-method") !== undefined
    )
      return c.body(null, 204, {
        "access-control-allow-origin": origin,
        "access-control-allow-methods":
          path === CORS_TOKEN_PATH ? "POST" : "GET, HEAD, POST",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        vary: "Origin",
        "cache-control": "no-store",
      });
    await next();
    // A copy: a response may hold headers that cannot change (a redirect).
    const headers = new Headers(c.res.headers);
    headers.set("access-control-allow-origin", origin);
    headers.append("vary", "Origin");
    const answer = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
    // Hono's setter copies the old response's headers over the new one's,
    // which would drop Origin from Vary: clear it first.
    c.res = undefined;
    c.res = answer;
  };
}
