import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { decodeJwt } from "jose";
import type { AppDeclaration } from "../access/declared-apps.js";
import { appOfClient } from "../auth/client-ids.js";

/** The token endpoint, where a declared app's browser code exchanges its code and refreshes. */
export const CORS_TOKEN_PATH = "/api/auth/oauth2/token";

/** The revocation endpoint (RFC 7009), where a declared app's browser code ends its own grant. */
export const CORS_REVOKE_PATH = "/api/auth/oauth2/revoke";

/** The endpoints a public client calls with its client_id in a form and no credential header. */
const CLIENT_FORM_PATHS: ReadonlySet<string> = new Set([
  CORS_TOKEN_PATH,
  CORS_REVOKE_PATH,
]);

/**
 * How much of such a form the CORS decision reads. A token or revocation
 * request is a few hundred bytes; a longer one gets no CORS headers and still
 * reaches the route under the api's own body limit.
 */
const CLIENT_FORM_BYTES = 16 * 1024;

/** The project's declared apps (access/apps.yml), by name, as the api reads them now. */
export type DeclaredApps = () => ReadonlyMap<string, AppDeclaration>;

/** Whether CORS may be served on this path at all: /api/v1, the token and the revocation endpoint, nothing else. */
function corsPath(path: string): boolean {
  return path.startsWith("/api/v1/") || CLIENT_FORM_PATHS.has(path);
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
 * Whether a request from `origin` passes the origin check as a declared app's
 * (docs/decisions/auth.md, declared apps): on /api/v1, a bearer token of an
 * app that declares this origin; at the token and revocation endpoints, which
 * a public client calls with no credential header, an origin some app
 * declares, and with an Authorization header the same test as on /api/v1.
 * Those two endpoints answer only to what their form carries (a code and its
 * verifier, a refresh token, the token to revoke), never to a cookie, so a
 * declared origin that reaches them can do nothing it could not do from a
 * server. Whether their answer is readable is decided per app, by the
 * form's client_id (declaredAppCors). The session cookie is the caller's to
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
  if (CLIENT_FORM_PATHS.has(path) && authorization === undefined)
    return declaresOrigin(apps, origin);
  return appDeclares(apps, appOfBearer(authorization), origin);
}

/**
 * Whether a declared app's page at `origin` may read the answer: on /api/v1,
 * the test of declaredAppRequest. At the token and revocation endpoints with
 * no credential header, the app the form's one client_id names (app:<name>)
 * must declare this origin itself. A form with no client_id, a repeated one,
 * another kind of client's or an app that declares other origins gets no
 * CORS headers, so app A's page cannot read what app B's client was given.
 * The form is read from a copy of the body, at most CLIENT_FORM_BYTES of it,
 * so the route still reads the body as sent.
 */
async function readableByApp(
  c: Context,
  origin: string,
  apps: ReadonlyMap<string, AppDeclaration>,
): Promise<boolean> {
  const path = new URL(c.req.url).pathname;
  if (
    !CLIENT_FORM_PATHS.has(path) ||
    c.req.header("authorization") !== undefined
  )
    return declaredAppRequest(c, origin, apps);
  const type = c.req.header("content-type") ?? "";
  if (!type.toLowerCase().includes("application/x-www-form-urlencoded"))
    return false;
  const form = await boundedText(c.req.raw.clone(), CLIENT_FORM_BYTES);
  if (form === null) return false;
  const named = new URLSearchParams(form).getAll("client_id");
  const clientId = named.length === 1 ? (named[0] ?? "") : "";
  return appDeclares(apps, appOfClient(clientId), origin);
}

/** The body as text, or null when it is longer than `maxBytes` or cannot be read. */
async function boundedText(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const { body } = request;
  if (body === null) return "";
  const reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> =
    body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function appDeclares(
  apps: ReadonlyMap<string, AppDeclaration>,
  name: string | null,
  origin: string,
): boolean {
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
 * nothing else (docs/decisions/auth.md, declared apps). Only on /api/v1, the
 * token endpoint and the revocation endpoint (the path as sent, which is what
 * routes by), and only for a declared app's own request (readableByApp): an
 * API key, a page export's token, the CLI's token or another app's token from
 * a declared origin gets none, and at the token and revocation endpoints a
 * form whose client_id is not an app declaring the origin gets none either.
 * The allowed origin is the request's own, exactly, never
 * `*`; credentials are never allowed, so a browser never sends or reads with
 * our session cookie cross-origin, and a request that carries the cookie
 * anyway gets no CORS headers. A preflight carries no credential and no body,
 * so it is answered for any origin an app declares: 204 with no body and no
 * credential check; from any other origin it goes on like every other
 * request, with no CORS headers. The request headers allowed are
 * Authorization and Content-Type.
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
        "access-control-allow-methods": CLIENT_FORM_PATHS.has(path)
          ? "POST"
          : "GET, HEAD, POST",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        vary: "Origin",
        "cache-control": "no-store",
      });
    if (!(await readableByApp(c, origin, apps()))) return next();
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
