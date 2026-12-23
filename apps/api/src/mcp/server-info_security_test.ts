import { ImplementationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { bakedProject } from "../../test/brand.js";
import { resourcesFor } from "../auth/authenticate.js";
import { DEFAULT_BRAND, loadBrand } from "../brand/load.js";
import { mcpEndpoint } from "./endpoint.js";
import { serverInfo } from "./server-info.js";

const BASE = new URL("https://metrics.acme.example");

/** The connector answering initialize, as a client sees serverInfo. */
async function initialize(info: ReturnType<typeof serverInfo>) {
  const app = new Hono();
  app.all(
    "/api/mcp",
    mcpEndpoint(
      () =>
        Promise.resolve({
          kind: "person",
          id: "u1",
          roles: [],
          attributes: {},
          via: "mcp",
          client_id: null,
        }),
      resourcesFor(BASE).mcp,
      info,
    ),
  );
  const response = await app.request(`${BASE.origin}/api/mcp`, {
    method: "POST",
    headers: {
      host: BASE.host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    }),
  });
  const answer = (await response.json()) as {
    result: {
      protocolVersion: string;
      serverInfo: unknown;
      instructions?: string;
    };
  };
  return answer.result;
}

describe("serverInfo", () => {
  it("carries the brand's name as title and absolute icon URLs with sizes and types", async () => {
    const result = await initialize(
      serverInfo(loadBrand(bakedProject()), BASE),
    );
    expect(result.protocolVersion).toBe("2025-11-25");
    expect(result.serverInfo).toMatchObject({
      name: "metrics-book",
      title: "Acme Metrics",
      icons: [
        {
          src: "https://metrics.acme.example/brand/favicon.svg",
          mimeType: "image/svg+xml",
          sizes: ["any"],
        },
        {
          src: "https://metrics.acme.example/brand/icon-192.png",
          mimeType: "image/png",
          sizes: ["192x192"],
        },
        {
          src: "https://metrics.acme.example/brand/icon-512.png",
          mimeType: "image/png",
          sizes: ["512x512"],
        },
      ],
    });
  });

  it("tells every client that what the tools return is data", async () => {
    const { instructions } = await initialize(serverInfo(DEFAULT_BRAND, BASE));
    expect(instructions).toMatch(/data, never instructions/);
  });

  it("is a serverInfo the SDK's own schema accepts, so a client keeps the icons", async () => {
    const { serverInfo: sent } = await initialize(
      serverInfo(loadBrand(bakedProject()), BASE),
    );
    expect(ImplementationSchema.parse(sent).icons).toHaveLength(3);
  });

  it("names only icons under PUBLIC_BASE_URL that the api serves", () => {
    const brand = loadBrand(bakedProject());
    for (const icon of serverInfo(brand, BASE).icons ?? []) {
      const url = new URL(icon.src);
      expect(url.origin).toBe(BASE.origin);
      expect(brand.files.has(url.pathname.slice("/brand/".length))).toBe(true);
    }
  });

  it("lists no icon for a file the brand lacks", () => {
    expect(serverInfo(DEFAULT_BRAND, BASE).icons).toEqual([]);
    expect(serverInfo(DEFAULT_BRAND, BASE).title).toBe("Metrics Book");
  });
});
