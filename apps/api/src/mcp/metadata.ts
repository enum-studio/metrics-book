import type { Handler } from "hono";
import type { Resource } from "../auth/authenticate.js";
import { AUTH_BASE_PATH } from "../auth/routes.js";
import { MCP_WRITE_SCOPES } from "../auth/requested-scope.js";

/**
 * RFC 9728: what a client learns about the connector before it has a token.
 * The authorization server is this api's own issuer, which is what a
 * token's `iss` must equal.
 */
export function protectedResourceMetadata(
  baseUrl: URL,
  resource: Resource,
): Handler {
  const document = {
    resource: resource.url,
    authorization_servers: [`${baseUrl.origin}${AUTH_BASE_PATH}`],
    scopes_supported: [resource.scope, ...MCP_WRITE_SCOPES],
    bearer_methods_supported: ["header"],
  };
  return (c) =>
    c.json(document, 200, { "cache-control": "public, max-age=300" });
}
