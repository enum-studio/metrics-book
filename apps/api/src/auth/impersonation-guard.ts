import type { Context, MiddlewareHandler } from "hono";
import { APIError } from "better-auth/api";
import { peerHopHeaders } from "./client-address.js";
import { describeError } from "./database-errors.js";
import type { Auth } from "./auth.js";
import {
  withImpersonationSession,
  withStaticSessionLookup,
} from "./impersonation-session.js";
import type { AppEnv } from "../app.js";
import { isMapTileRequest } from "../access/map-tile-path.js";
import { isScreenPath } from "../spa/spa.js";
import type { Ui } from "../services/ui.js";
import { signInLanding } from "./sign-in-page.js";

/**
 * Ending impersonation lands where a sign-in with no return path lands (spec
 * D4): the plugin answers "/" for the app, and what the project serves
 * decides which screen that is, or the signed-in page when it serves none.
 */
async function landed(response: Response, ui: Ui): Promise<Response> {
  if (!response.ok) return response;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  if (
    typeof body !== "object" ||
    body === null ||
    !("return_to" in body) ||
    body.return_to !== "/"
  )
    return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(
    JSON.stringify({ ...body, return_to: signInLanding(undefined, ui) }),
    { status: response.status, headers },
  );
}

// Query POST is a read, and so is a page's read: it plans and reads the page's
// blocks, each query decided by Cerbos as the person viewed and audited with
// both people, and writes only audit rows. The rows behind a number stay
// closed: the record of an impersonated read has no place for the metric's
// filters, so it could not say whose rows were listed. A page's export mints a
// download that could outlive the view, and a page read ahead that is opened
// counts as the person's own use, so both stay closed, as does the page's
// stored preview. New operations stay closed until reviewed here.
function readOperation(method: string, path: string, ui: Ui) {
  if (method === "POST")
    return (
      path === "/api/v1/query" || /^\/api\/v1\/pages\/.+\/read$/.test(path)
    );
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    (isScreenPath(path, ui) &&
      !path.startsWith("/admin") &&
      !path.startsWith("/settings")) ||
    [
      "/report-frame",
      // The empty document a project's own navigation is drawn in.
      "/nav-frame",
      "/api/v1/me",
      "/api/v1/me/home",
      // The sidebar's and the home's pages, as the person viewed sees them.
      "/api/v1/shell",
      // Whether the tab's kept answers still hold: a digest, no data.
      "/api/v1/cache",
      "/api/v1/curation/teams",
      "/api/auth/impersonation/context",
      "/api/v1/catalog/tree",
      "/api/v1/catalog/models",
      "/api/v1/catalog/models/folders",
      // The street map's areas and districts: public OpenStreetMap data.
      "/api/v1/map-tiles",
      "/api/v1/search",
      "/api/v1/reports",
      // The goal plan and its governed numbers, as JSON or as its CSV, both
      // answered in this request: no link to them outlives it.
      "/api/v1/goals",
    ].includes(path) ||
    // A page's definition. The stored preview shares its path and stays
    // closed, trailing slashes included. Hono decodes the path for this guard
    // and its router alike, so an escaped "preview" is caught here too. No
    // other GET route may join it under /api/v1/pages/ unreviewed: the route
    // table test in http/public-paths_security_test.ts lists them. It sees
    // only the routes its createApp mounts, so a new page route's service goes
    // into that test's deps too, under its /api/v1/pages/ path.
    (/^\/api\/v1\/pages\/.+$/.test(path) && !/\/preview\/*$/.test(path)) ||
    isMapTileRequest(method, path) ||
    /^\/api\/v1\/(?:metrics\/[^/]+(?:\/values)?|datasets\/[^/]+|terms\/[^/]+|lineage\/[^/]+|catalog\/models\/[^/]+\/pages|curation\/teams\/[^/]+|reports\/.+\.html(?:\/(?:definition|preview))?|query-results\/[^/]+)$/.test(
      path,
    ) ||
    // The usage chips and questions the person would see; the usage report,
    // pins, saved folders and question docs gaps stay refused.
    /^\/api\/v1\/(?:usage(?:\/(?:metric|dataset|model|source|page|report)\/.+)?|questions(?:\/(?:summary|answers|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?)$/.test(
      path,
    )
  );
}
function operationName(method: string, path: string) {
  const auth = [
    "list-sessions",
    "revoke-session",
    "revoke-sessions",
    "revoke-other-sessions",
    "oauth2/token",
    "oauth2/authorize",
    "device/code",
    "dev/sign-in",
    "impersonation/start",
    "get-session",
  ].find((name) => path === `/api/auth/${name}`);
  const area = [
    "query",
    "query-results",
    "pages",
    "apps",
    "goals",
    "catalog",
    "metrics",
    "datasets",
    "terms",
    "reports",
    "search",
    "lineage",
    "downloads",
    "usage",
    "questions",
    "me",
    "shell",
    "map-tiles",
    "ask-in-search",
    "admin",
    "ops",
  ].find(
    (name) => path === `/api/v1/${name}` || path.startsWith(`/api/v1/${name}/`),
  );
  return `${method} ${auth ? `/api/auth/${auth}` : area ? `/api/v1/${area}` : ["/consent", "/device"].includes(path) ? path : "unlisted_operation"}`;
}
/** The request for Better Auth, under the api's own request id and the socket's address. */
const ownRequest = (c: Context<AppEnv>) =>
  new Request(c.req.raw, { headers: peerHopHeaders(c) });

export function impersonationGuard(
  auth: Auth,
  boundBody: MiddlewareHandler,
  ui: Ui,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.req.header("cookie")) return next();
    // The asset route still verifies its session and serves only loaded files.
    if (
      ["GET", "HEAD"].includes(c.req.method) &&
      /^\/assets\/[^/]+$/.test(c.req.path)
    )
      return withStaticSessionLookup(() => next());
    if (c.req.path.startsWith("/brand/") || c.req.path.startsWith("/docs/"))
      return next();
    if (
      c.req.path === "/api/auth/impersonation/stop" &&
      c.req.method === "POST"
    ) {
      await boundBody(c, async () => {
        c.res = await landed(await auth.handler(ownRequest(c)), ui);
      });
      return c.res;
    }
    const headers = new Headers(c.req.raw.headers);
    headers.set("x-request-id", c.get("requestId"));
    // Cookie context still constrains a request that also sends a bearer token.
    headers.delete("authorization");
    let context;
    try {
      context = await auth.api.impersonationEntry({ headers });
    } catch (error) {
      if (error instanceof APIError && error.status === "UNAUTHORIZED")
        return next();
      auth.logger.error(
        "Impersonation context could not be checked",
        describeError(error),
      );
      return c.json({ error: "unavailable" }, 503);
    }
    if (context === null) return next();
    c.header("Cache-Control", "no-store");

    if (c.req.path === "/api/auth/sign-out" && c.req.method === "POST") {
      await boundBody(c, async () => {});
      const stopped = await auth.api.impersonationStop({
        headers,
        body: { sign_out: true },
        asResponse: true,
      });
      return stopped;
    }
    if ("unavailable" in context) return c.json({ error: "unavailable" }, 503);
    if ("ended" in context) {
      if (c.req.header("authorization") === undefined) {
        if (
          c.req.method === "GET" &&
          c.req.path === "/api/auth/impersonation/context"
        )
          return auth.handler(ownRequest(c));
        if (
          ["GET", "HEAD"].includes(c.req.method) &&
          isScreenPath(c.req.path, ui)
        )
          return withStaticSessionLookup(() => next(), true);
      }
      await auth.pool.query("select impersonation_refusal($1,$2,$3)", [
        context.id,
        c.get("requestId"),
        operationName(c.req.method, c.req.path),
      ]);
      return c.json(
        { error: "forbidden", code: "access.impersonation_read_only" },
        403,
      );
    }
    c.set("impersonationPrincipal", context.principal);
    c.set("auditPrincipal", context.principal);
    const allowed =
      !c.req.header("authorization") &&
      readOperation(c.req.method, c.req.path, ui);
    // A map view reads up to 40 tiles of public data: an allowed one leaves no
    // record of its own. The index, read once per map, does.
    if (!allowed || !isMapTileRequest(c.req.method, c.req.path))
      await auth.pool.query("select impersonation_record($1,$2,$3)", [
        context.principal.connection?.id,
        c.get("requestId"),
        JSON.stringify({
          action: "browser_operation",
          resource_kind: "operation",
          resource_id: operationName(c.req.method, c.req.path),
          decision: allowed ? "allow" : "deny",
          status: allowed ? "ok" : "access.impersonation_read_only",
        }),
      ]);
    if (!allowed)
      return c.json(
        { error: "forbidden", code: "access.impersonation_read_only" },
        403,
      );
    const session = context.principal.connection;
    if (session?.kind !== "session")
      throw new Error("Impersonation has no target session");
    await withImpersonationSession(session.id, () => next());
  };
}
