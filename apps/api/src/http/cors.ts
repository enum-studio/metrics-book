import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { decodeJwt } from "jose";
import type { AppDeclaration } from "../access/declared-apps.js";
import { appOfClient } from "../auth/client-ids.js";
import { AUTHORIZATION_SERVER_METADATA_PATH } from "./public-paths.js";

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
 * The authorization server metadata (RFC 8414), where a declared app's
 * browser code discovers the endpoints above: the place RFC 8414 gives an
 * issuer with a path, and the same document under the auth prefix. Public and
 * the same for everyone, read with GET and no credential.
 */
export const CORS_DISCOVERY_PATHS: ReadonlySet<string> = new Set([
  AUTHORIZATION_SERVER_METADATA_PATH,
  "/api/auth/.well-known/oauth-authorization-server",
]);

/**
 * How much of such a form the origin check reads to learn its client_id. A
 * token or revocation request is a few hundred bytes; a longer one from a
 * declared app's origin names no app, so the origin check refuses it.
 */
const CLIENT_FORM_BYTES = 16 * 1024;

/** The project's declared apps (access/apps.yml), by name, as the api reads them now. */
export type DeclaredApps = () => ReadonlyMap<string, AppDeclaration>;

/** Whether a declared app's request may reach this path from its origin: /api/v1, the token and the revocation endpoint, nothing else. */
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

/** Each request's form client_id, read once (formClientOf). */
// Keyed by the context: the body limit replaces c.req.raw after the origin
// check, and CORS reads the answer after both.
const formClients = new WeakMap<Context, Promise<string>>();

/**
 * The one client_id of a form-encoded request, or "" when it has none, has
 * two, is no form, is longer than CLIENT_FORM_BYTES or cannot be read. Read
 * from a copy of the body, once per request, so the route still reads the
 * body as sent. The origin check reads it (declaredAppRequest), and only for
 * a request from a declared app's origin without the session cookie; CORS
 * then uses the same answer (formClientRead).
 */
function formClientOf(c: Context): Promise<string> {
  let read = formClients.get(c);
  if (read === undefined) {
    read = readFormClient(c.req.raw);
    formClients.set(c, read);
  }
  return read;
}

/** The client_id the origin check read from this request's form, or "" where it read none. */
function formClientRead(c: Context): Promise<string> {
  return formClients.get(c) ?? Promise.resolve("");
}

async function readFormClient(request: Request): Promise<string> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().includes("application/x-www-form-urlencoded"))
    return "";
  let copy: Request;
  try {
    copy = request.clone();
  } catch {
    return "";
  }
  const form = await boundedText(copy, CLIENT_FORM_BYTES);
  if (form === null) return "";
  const named = new URLSearchParams(form).getAll("client_id");
  return named.length === 1 ? (named[0] ?? "") : "";
}

/**
 * Whether a request from `origin` passes the origin check as a declared app's
 * (docs/decisions/auth.md, declared apps): on /api/v1, a bearer token of an
 * app that declares this origin. At the token and revocation endpoints, which
 * a public client calls with no credential header, the app the form's one
 * client_id names (app:<name>) must declare this origin itself; with an
 * Authorization header, the same test as on /api/v1. So app A's page can
 * neither refresh nor revoke with app B's client, and a form with no
 * client_id, a repeated one or another kind of client's is refused. Those two
 * endpoints answer only to what their form carries (a code and its verifier,
 * a refresh token, the token to revoke), never to a cookie. The session
 * cookie is the caller's to check: with it, no request is an app's.
 */
export async function declaredAppRequest(
  c: Context,
  origin: string,
  apps: ReadonlyMap<string, AppDeclaration>,
): Promise<boolean> {
  const path = new URL(c.req.url).pathname;
  if (!corsPath(path)) return false;
  const authorization = c.req.header("authorization");
  if (CLIENT_FORM_PATHS.has(path) && authorization === undefined)
    return (
      declaresOrigin(apps, origin) &&
      appDeclares(apps, appOfClient(await formClientOf(c)), origin)
    );
  return appDeclares(apps, appOfBearer(authorization), origin);
}

/**
 * Whether a declared app's page at `origin` may read the answer, decided once
 * the route has answered. On /api/v1, the test of declaredAppRequest. At the
 * token and revocation endpoints with no credential header, the form's
 * client_id as the origin check read it: a request it never read (one
 * refused before it, such as a URL too long) gets no CORS headers, so no body
 * from another site is read before the origin check. The metadata is the
 * same for everyone, so any declared origin reads it.
 */
async function readableByApp(
  c: Context,
  origin: string,
  apps: ReadonlyMap<string, AppDeclaration>,
): Promise<boolean> {
  const path = new URL(c.req.url).pathname;
  if (CORS_DISCOVERY_PATHS.has(path)) return true;
  if (
    CLIENT_FORM_PATHS.has(path) &&
    c.req.header("authorization") === undefined
  )
    return appDeclares(apps, appOfClient(await formClientRead(c)), origin);
  return declaredAppRequest(c, origin, apps);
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
        // Not awaited: a copy's cancel settles only once the request's own
        // body is cancelled or read too, which a refused request never is.
        reader.cancel().catch(() => undefined);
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

/** Whether a declared frontend (access/apps.yml) names exactly this origin. */
export function declaresOrigin(
  apps: ReadonlyMap<string, AppDeclaration>,
  origin: string,
): boolean {
  return [...apps.values()].some((app) => app.origins?.includes(origin));
}

/**
 * CORS for the browser origins declared apps name in access/apps.yml, and for
 * nothing else (docs/decisions/auth.md, declared apps). Only on /api/v1, the
 * token endpoint, the revocation endpoint and the authorization server
 * metadata (the path as sent, which is what routes by), and only for a
 * declared app's own request (readableByApp): an API key, a page export's
 * token, the CLI's token or another app's token from a declared origin gets
 * none, and at the token and revocation endpoints a form whose client_id is
 * not an app declaring the origin gets none either (the origin check refuses
 * it before the route). The allowed origin is the request's own, exactly,
 * never `*`; credentials are never allowed, so a browser never sends or reads
 * with our session cookie cross-origin, and a request that carries the
 * cookie anyway gets no CORS headers. A preflight carries no credential and
 * no body, so it is answered for any origin an app declares: 204 with no body
 * and no credential check; from any other origin it goes on like every other
 * request, with no CORS headers. The request headers allowed are
 * Authorization and Content-Type. The decision for a real request is made
 * once the route has answered, so this reads no body: the origin check does.
 */
export function declaredAppCors(
  apps: DeclaredApps,
  sessionCookieName: string,
): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header("origin");
    const path = new URL(c.req.url).pathname;
    const cookie = getCookie(c, sessionCookieName);
    const discovery = CORS_DISCOVERY_PATHS.has(path);
    if (
      origin === undefined ||
      !(corsPath(path) || discovery) ||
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
        "access-control-allow-methods": discovery
          ? "GET, HEAD"
          : CLIENT_FORM_PATHS.has(path)
            ? "POST"
            : "GET, HEAD, POST",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        vary: "Origin",
        "cache-control": "no-store",
      });
    await next();
    if (!(await readableByApp(c, origin, apps()))) return;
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
