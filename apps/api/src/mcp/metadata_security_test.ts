import { describe, expect, it } from "vitest";
import { ISSUER, json, MCP, send } from "../../test/mcp-harness.js";

describe("the protected resource metadata", () => {
  it("is public, and names the connector and this api's issuer", async () => {
    const [metadata, server] = await Promise.all([
      send("/.well-known/oauth-protected-resource/api/mcp"),
      send("/.well-known/oauth-authorization-server/api/auth"),
    ]);
    expect(metadata.status).toBe(200);
    expect(await json(metadata)).toEqual({
      resource: MCP,
      authorization_servers: [ISSUER],
      scopes_supported: [
        "metrics:read",
        "offline_access",
        "alerts:write",
        "questions:write",
        "apps:use",
      ],
      bearer_methods_supported: ["header"],
    });
    expect(await json(server)).toMatchObject({ issuer: ISSUER });
  });

  it("is served for the connector only, for GET only, and not at the host's bare name", async () => {
    // RFC 9728 3.3: the bare name's `resource` would be the origin, which is
    // no resource here. The REST API has no document: no client gets a token.
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/v1",
    ])
      expect((await send(path)).status, path).toBe(401);
    const posted = await send("/.well-known/oauth-protected-resource/api/mcp", {
      method: "POST",
    });
    expect(posted.status).toBe(404);
  });
});
