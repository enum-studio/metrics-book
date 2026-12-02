import {
  SUPPORTED_PROTOCOL_VERSIONS,
  LATEST_PROTOCOL_VERSION,
} from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import {
  connect,
  INITIALIZE,
  json,
  MCP,
  mcp,
  refusal,
} from "../../test/mcp-harness.js";

describe("the MCP connector after the whole OAuth flow", () => {
  it.each(["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS])(
    "answers initialize for protocol version %s",
    async (version) => {
      const { accessToken } = await connect();
      const response = await mcp(accessToken, { body: INITIALIZE(version) });
      expect(response.status).toBe(200);
      const answer = await json(response);
      // The SDK answers a version it does not speak with the latest it does.
      const spoken = SUPPORTED_PROTOCOL_VERSIONS.includes(version)
        ? version
        : LATEST_PROTOCOL_VERSION;
      expect(answer.result).toMatchObject({
        protocolVersion: spoken,
        serverInfo: { name: "metrics-book" },
      });
    },
  );

  it("registers no tools yet, and serves no stream or session", async () => {
    const { accessToken } = await connect();
    const listed = await mcp(accessToken, {
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    expect(await json(listed)).toMatchObject({ error: { code: -32601 } });
    for (const method of ["GET", "DELETE"]) {
      const response = await mcp(accessToken, { method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
  });

  it("verifies the token against the key set in process, with no request from the api to itself", async () => {
    const { accessToken } = await connect();
    const fetched = vi.spyOn(globalThis, "fetch");
    try {
      expect((await mcp(accessToken)).status).toBe(200);
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
  });
});

describe("the connector's Origin and Host", () => {
  it("answers 403 to an Origin that is not this site's, before and after the token is known", async () => {
    const { accessToken } = await connect();
    for (const origin of ["https://evil.example", "null", `${MCP}/`]) {
      const response = await mcp(accessToken, { headers: { origin } });
      expect(response.status, origin).toBe(403);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      expect((await mcp("junk", { headers: { origin } })).status).toBe(403);
      // No credential at all: the gate would say 401, so the Origin comes first.
      expect((await mcp(null, { headers: { origin } })).status).toBe(403);
    }
    expect(
      (await mcp(accessToken, { headers: { origin: new URL(MCP).origin } }))
        .status,
    ).toBe(200);
    expect((await mcp(accessToken)).status).toBe(200);
    // A missing Origin is no browser, and is judged by its credential as ever.
    expect((await mcp(null)).status).toBe(401);
  });

  it("answers 403 to a Host that is not the public one", async () => {
    const { accessToken } = await connect();
    const response = await mcp(accessToken, {
      headers: { host: "evil.example" },
    });
    expect(response.status).toBe(403);
    expect(await json(response)).toMatchObject({ error: { code: -32000 } });
  });

  it("serves the one path, with no trailing slash forgiven", async () => {
    const { accessToken } = await connect();
    const response = await mcp(accessToken, { path: "/api/mcp/" });
    expect(response.status).toBe(404);
    const stranger = await mcp(null, { path: "/api/mcp/" });
    expect(await refusal(stranger)).toEqual([401, null]);
  });
});
