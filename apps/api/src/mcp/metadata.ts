import type { Handler } from "hono";
import type { Resource } from "../auth/authenticate.js";
import { AUTH_BASE_PATH } from "../auth/routes.js";
import { CONNECTOR_SCOPES } from "../auth/requested-scope.js";

/**
 * RFC 9728: what a client learns about the connector before it has a token.
 * The authorization server is this api's own issuer, which is what a
 * token's `iss` must equal.
 *
 * A project open without sign-in has no document (`resourcesFor`): a client
 * that finds one starts a sign-in, and registration is off there, so
 * `codex mcp add` ended in an error although every tool answers without one.
 */
export function protectedResourceMetadata(
  baseUrl: URL,
  resource: Resource,
): Handler {
  if (resource.metadataUrl === null)
    return (c) =>
      c.json({ error: "not_found" }, 404, { "cache-control": "no-store" });
  const document = {
    resource: resource.url,
    authorization_servers: [`${baseUrl.origin}${AUTH_BASE_PATH}`],
    // MCP clients ask for exactly these (SEP-835). offline_access is listed so
    // a client asks for the refresh token it needs to stay connected; the
    // authorization server grants it to a connector either way (oauth.ts).
    scopes_supported: [resource.scope, "offline_access", ...CONNECTOR_SCOPES],
    bearer_methods_supported: ["header"],
  };
  return (c) =>
    c.json(document, 200, { "cache-control": "public, max-age=300" });
}
