import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { decodeJwt } from "jose";
import type { AppDeclaration } from "../access/declared-apps.js";
import { appOfClient } from "../auth/client-ids.js";

/** The token endpoint, where a declared app's browser code exchanges its code and refreshes. */
export const CORS_TOKEN_PATH = "/api/auth/oauth2/token";

/** The project's declared apps (access/apps.yml), by name, as the api reads them now. */
export type DeclaredApps = () => ReadonlyMap<string, AppDeclaration>;

/** Whether CORS may be served on this path at all: /api/v1 and the token endpoint, nothing else. */
function corsPath(path: string): boolean {
  return path.startsWith("/api/v1/") || path === CORS_TOKEN_PATH;
}

/**
 * The declared app a bearer token names, read without trusting it: the `azp`
 * of a JWT, or null for an API key, a page export's token, anything that is
 * no JWT and a token of any other client. What it names decides only whether
 * the answer is readable cross-origin and whether the origin check lets the
 * request reach the route; the route still verifies the token
 * (authenticate.ts), so a forged `azp` gets the app's CORS on a refusal and
 * nothing more.
 */
function appOfBearer(authorization: string | undefined): string | null {
  const token = /^bearer ([^\s]+)$/iu.exec(authorization ?? "")?.[1];
  if (token === undefined) return null;
  let azp: unknown;
  try {
    azp = decodeJwt(token).azp;
  } catch {
    return null;
  }
  return typeof azp === "string" ? appOfClient(azp) : null;
}

/**
 * Whether a request from `origin` is a declared app's own (docs/decisions/
 * auth.md, declared apps): on /api/v1, a bearer token of an app that declares
 * this origin; at the token endpoint, which a public client calls with no
 * credential header, an origin some app declares, and with an Authorization
 * header the same test as on /api/v1. The session cookie is the caller's to
 * check: with it, no request is an app's.
 */
export function declaredAppRequest(
  c: Context,
  origin: string,
  apps: ReadonlyMap<string, AppDeclaration>,
): boolean {
  const path = new URL(c.req.url).pathname;
  if (!corsPath(path)) return false;
  const authorization = c.req.header("authorization");
  if (path === CORS_TOKEN_PATH && authorization === undefined)
    return declaresOrigin(apps, origin);
  const name = appOfBearer(authorization);
  return name !== null && (apps.get(name)?.origins ?? []).includes(origin);
}

function declaresOrigin(
  apps: ReadonlyMap<string, AppDeclaration>,
  origin: string,
): boolean {
  return [...apps.values()].some((app) => app.origins?.includes(origin));
}

/**
 * CORS for the browser origins declared apps name in access/apps.yml, and for
 * nothing else (docs/decisions/auth.md, declared apps). Only on /api/v1 and
 * the token endpoint (the path as sent, which is what routes by), and only for
 * a declared app's own request (declaredAppRequest): an API key, a page
 * export's token, the CLI's token or another app's token from a declared
 * origin gets none. The allowed origin is the request's own, exactly, never
 * `*`; credentials are never allowed, so a browser never sends or reads with
 * our session cookie cross-origin, and a request that carries the cookie
 * anyway gets no CORS headers. A preflight carries no credential, so it is
 * answered for any origin an app declares: 204 with no body and no credential
 * check; from any other origin it goes on like every other request, with no
 * CORS headers. The request headers allowed are Authorization and
 * Content-Type.
 */
export function declaredAppCors(
  apps: DeclaredApps,
  sessionCookieName: string,
): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header("origin");
    const path = new URL(c.req.url).pathname;
    const cookie = getCookie(c, sessionCookieName);
    if (
      origin === undefined ||
      !corsPath(path) ||
      !declaresOrigin(apps(), origin) ||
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
    if (!declaredAppRequest(c, origin, apps())) return next();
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
