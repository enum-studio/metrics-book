import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { isPublic } from "./public-paths.js";

/**
 * Registered ahead of every route, so a route added tomorrow is guarded
 * because nobody listed it as public.
 *
 * It decides on c.req.path, the same decoded path the router matches, so a
 * percent-encoded spelling cannot reach a route the gate did not judge.
 *
 * The explicitly enabled anonymous list passes to each route's principal
 * check. Otherwise, off the public list a request needs a credential: the
 * session cookie by its exact name, or an Authorization header. The gate does
 * not check either; the route it reaches does, and answers 401 itself
 * (public-paths_security_test.ts sends every route a junk cookie and a junk
 * token). So a junk credential tells a stranger which paths have a route: 401
 * where one does, 404 where none does. Without one, every path answers 401.
 *
 * A path in `challenges` is a resource that tells a client how to get a
 * token (RFC 9728): its 401 carries that WWW-Authenticate value, as the
 * route's own does.
 *
 * A browser asking for a page (GET or HEAD, Accept listing text/html) at a
 * path `isScreen` names (spa.ts's isScreenPath) is sent to sign-in instead,
 * carrying the path and query to return to. That opens nothing: sign-in is
 * public already, and the screen still checks the session it is sent back with.
 */
export function createGate(
  sessionCookieName: string,
  challenges: ReadonlyMap<string, string> = new Map(),
  isScreen: (path: string) => boolean = () => false,
  anonymous: (method: string, path: string) => boolean = () => false,
  publicFiles: ReadonlySet<string> = new Set(),
): MiddlewareHandler {
  return async (c, next) => {
    if (anonymous(c.req.method, c.req.path)) return next();
    if (isPublic(c.req.path, publicFiles)) return next();
    const cookie = getCookie(c, sessionCookieName);
    const authorization = c.req.header("authorization");
    if (isPresent(cookie) || isPresent(authorization)) return next();
    if (asksForPage(c) && isScreen(c.req.path)) return signInRedirect(c);
    const challenge = challenges.get(c.req.path);
    return c.json(
      { error: "unauthorized" },
      401,
      challenge === undefined
        ? undefined
        : { "www-authenticate": challenge, "cache-control": "no-store" },
    );
  };
}

/** GET or HEAD, Accept listing text/html, and no token: a browser sends none for a page. */
export function asksForPage(c: Context): boolean {
  return (
    (c.req.method === "GET" || c.req.method === "HEAD") &&
    listsHtml(c.req.header("accept")) &&
    !isPresent(c.req.header("authorization"))
  );
}

/** text/html itself among the Accept entries, not at q=0. A wildcard names no page. */
function listsHtml(accept = ""): boolean {
  return accept
    .toLowerCase()
    .split(",")
    .some((entry) => {
      const [type, ...parameters] = entry.split(";").map((part) => part.trim());
      return (
        type === "text/html" &&
        !parameters.some((parameter) => /^q=0(\.0*)?$/.test(parameter))
      );
    });
}

const signInPath = (path: string) =>
  `/sign-in?return=${encodeURIComponent(path)}`;

/** A saved Access search can hold an email. Keep only the tab and list before sending a document or carrying its address to sign-in. */
export function redirectLegacyAccess(
  c: Context,
  destination: "access" | "sign-in",
): Response | undefined {
  const page = /^\/admin\/(people|access)\/?$/u.exec(
    c.req.path.toLowerCase(),
  )?.[1];
  if (page === undefined) return undefined;
  const query = new URL(c.req.url).searchParams;
  if (!query.has("q")) return undefined;

  const clean = new URLSearchParams();
  if (page === "people") {
    const view = query.get("view");
    if (view === "automatic") clean.set("tab", "rules");
    if (view === "no-access") clean.set("show", "no-access");
  } else {
    const tab = query.get("tab");
    if (tab === "rules" || tab === "actions") clean.set("tab", tab);
    const show = query.get("show");
    if (show === "invited" || show === "suspended" || show === "no-access")
      clean.set("show", show);
  }
  const path =
    clean.size > 0 ? `/admin/access?${clean.toString()}` : "/admin/access";
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return c.redirect(destination === "sign-in" ? signInPath(path) : path, 302);
}

/** The 302 to sign-in, with the path and query only, so neither address names a host. */
export function signInRedirect(c: Context): Response {
  const clean = redirectLegacyAccess(c, "sign-in");
  if (clean !== undefined) return clean;
  const { pathname, search } = new URL(c.req.url);
  return c.redirect(signInPath(pathname + search), 302);
}

/** An empty cookie or header is no credential. */
function isPresent(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}
