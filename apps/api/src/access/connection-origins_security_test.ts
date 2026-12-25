import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  actionBinding,
  connectionOperationDigest,
  originBinding,
} from "../services/action-send.js";
import { deployedConnections } from "./connection-origins.js";
import type { PageCatalog } from "./page-catalog.js";

// Where a connection's credential is sent. The sender finds the origins with its own
// Python (apps/cli/tests/writes/connection_origins_security_test.py): one list for both.
type Case = {
  name: string;
  connections: Record<string, string>;
  value: string;
  auth?: Record<string, object>;
  allow?: Record<string, object[]>;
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

const declared = (
  connections: Record<string, string>,
  { auth, allow }: Partial<Pick<Case, "auth" | "allow">> = {},
) =>
  Object.entries(connections).map(([name, origin]) => ({
    ...connection(name, origin),
    ...(auth?.[name] && { auth: auth[name] }),
    ...(allow?.[name] && { allow: allow[name] }),
  })) as PageCatalog["connections"];

it.each(shared)("finds the origins the sender finds: $name", (each) => {
  const find = () =>
    Object.fromEntries(
      deployedConnections(declared(each.connections, each), each.value).map(
        ({ name, origin, deployed_origin }) => [
          name,
          deployed_origin ?? origin,
        ],
      ),
    );
  if ("origins" in each) expect(find()).toEqual(each.origins);
  // The sender names this one by its code, and the api says it in words.
  else if (each.refused === "connection_token_url")
    expect(find).toThrow("is on the host of its token address");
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

const bindings = JSON.parse(
  readFileSync(
    new URL(
      "../../../../stack/tests/fixtures/connection_bindings.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  name: string;
  digest: string;
  connections: string[];
  origins: Record<string, string>;
  bound: string;
}[];

it.each(bindings)("binds as the sender binds: $name", (each) => {
  const connections = Object.entries(each.origins).map(([name, origin]) => ({
    name,
    deployed_origin: origin,
  }));
  expect(originBinding(each.digest, connections, each.connections)).toBe(
    each.bound,
  );
});

it("binds every kind of action on a connection to the origins in use", () => {
  const files = declared({
    shop: "https://shop.example.com",
    crm: "https://crm.example.com",
  });
  const deployed = deployedConnections(
    files,
    "shop=https://shop.staging.example.com,crm=https://crm.staging.example.com",
  );
  const handler_digest = "b".repeat(64);
  for (const target of [
    { connection: "shop", operation: "create" },
    { connection: "shop", handler: "move" },
    { connections: ["shop", "crm"], handler: "move" },
  ]) {
    const action = { target, handler_digest };
    const before = actionBinding(files, action);
    const after = actionBinding(deployed, action);
    expect(after?.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(after?.digest).not.toBe(before?.digest);
  }
  const app = {
    target: { app: "shop", operation: "create", digest: handler_digest },
  } as unknown as Parameters<typeof actionBinding>[1];
  expect(actionBinding(deployed, app)?.digest).toBe(handler_digest);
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
