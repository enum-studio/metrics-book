import { expect, it } from "vitest";
import { deployedConnections } from "../access/connection-origins.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createPauses } from "./access-pauses.js";

// The screen where a person stops a service has to name the host this deployment
// sends to. No database: the lists are what is under test.
it("shows the host this deployment sends to for a connection", async () => {
  const connections = deployedConnections(
    [
      {
        name: "shop",
        origin: "https://shop.example.com",
      } as PageCatalog["connections"][number],
    ],
    "shop=https://shop.staging.example.com",
  );
  const client = { query: () => Promise.resolve({ rows: [] }) };
  const run = async (
    principal: unknown,
    _request: string,
    _name: string,
    before: (person: unknown) => Promise<unknown>,
    inside: (...given: unknown[]) => Promise<unknown>,
  ) => inside(client, principal, "session", "web", await before(principal));
  const pauses = createPauses(
    run as unknown as Parameters<typeof createPauses>[0],
    { apps: [], connections, actions: [], roles: () => Promise.resolve([]) },
    {
      authorize: () => Promise.resolve([[true]]),
    } as unknown as Parameters<typeof createPauses>[2],
    { read: () => Promise.resolve(new Map()) },
  );
  const shown = await pauses.pauses(
    { id: "person", client_id: null } as unknown as Parameters<
      typeof pauses.pauses
    >[0],
    "request",
  );
  expect(shown.connections).toMatchObject([
    { name: "shop", host: "shop.staging.example.com" },
  ]);
});
