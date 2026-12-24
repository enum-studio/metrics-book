import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { connectionOperationDigest } from "../services/action-send.js";
import { deployedConnections } from "./connection-origins.js";
import type { PageCatalog } from "./page-catalog.js";

// Where a connection's credential is sent. The sender finds the origins with its own
// Python (apps/cli/tests/writes/connection_origins_security_test.py): one list for both.
type Case = {
  name: string;
  connections: Record<string, string>;
  value: string;
} & ({ origins: Record<string, string> } | { refused: string });
const shared = JSON.parse(
  readFileSync(
    new URL(
      "../../../../stack/tests/fixtures/connection_origins.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Case[];

const connection = (name: string, origin: string) =>
  ({
    name,
    origin,
    secret_names: [`CONNECTION__${name.toUpperCase()}__TOKEN`],
    allow: [{ operation: "create", method: "POST", path: "/tasks" }],
  }) as unknown as PageCatalog["connections"][number];

const declared = (connections: Record<string, string>) =>
  Object.entries(connections).map(([name, origin]) => connection(name, origin));

it.each(shared)("finds the origins the sender finds: $name", (each) => {
  const find = () =>
    Object.fromEntries(
      deployedConnections(declared(each.connections), each.value).map(
        ({ name, origin, deployed_origin }) => [
          name,
          deployed_origin ?? origin,
        ],
      ),
    );
  if ("origins" in each) expect(find()).toEqual(each.origins);
  else expect(find).toThrow(each.refused);
});

it("leaves the file's origin and so what a queued send is bound to", () => {
  const files = declared({ shop: "https://shop.example.com" });
  const deployed = deployedConnections(
    files,
    "shop=https://shop.staging.example.com",
  );
  const target = { connection: "shop", operation: "create" };
  expect(deployed[0]?.origin).toBe("https://shop.example.com");
  expect(connectionOperationDigest(deployed, target)).toBe(
    connectionOperationDigest(files, target),
  );
});

it("prints no part of an address it refuses, which can hold a password", () => {
  for (const value of [
    "shop=https://user:synthetic-pass@shop.example.com",
    "synthetic-pass",
  ])
    expect(() =>
      deployedConnections(
        declared({ shop: "https://shop.example.com" }),
        value,
      ),
    ).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("synthetic-pass") as string,
      }) as Error,
    );
});
