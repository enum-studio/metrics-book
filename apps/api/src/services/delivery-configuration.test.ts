import { expect, it } from "vitest";
import { deliveryDeclaration } from "./delivery-configuration.js";

const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.test",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [
      { operation: "create_task", method: "POST" as const, path: "/tasks" },
    ],
  },
];
const action = {
  name: "task",
  label: "Task",
  entity: "shop.customer",
  fields: [],
  roles: ["admin"],
  target: { connection: "crm", operation: "create_task" },
};
const catalog = { actions: [action], connections };
it("changes cancellation authority with project, action binding and enabled channels", () => {
  const initial = deliveryDeclaration("shop", catalog, ["inbox", "email"]);
  expect(initial.channels).toEqual(["email", "inbox"]);
  expect(
    deliveryDeclaration("shop", { ...catalog, actions: [] }, initial.channels)
      .digest,
  ).not.toBe(initial.digest);
  expect(
    deliveryDeclaration(
      "shop",
      {
        ...catalog,
        connections: connections.map((value) => ({
          ...value,
          origin: "https://other.example.test",
        })),
      },
      initial.channels,
    ).digest,
  ).not.toBe(initial.digest);
  expect(deliveryDeclaration("shop", catalog, ["inbox"]).digest).not.toBe(
    initial.digest,
  );
  expect(
    deliveryDeclaration("other", catalog, initial.channels).digest,
  ).not.toBe(initial.digest);
});
it("ignores declaration ordering but refuses an unresolved action binding", () => {
  const actions = [action, { ...action, name: "second" }];
  expect(
    deliveryDeclaration("shop", { actions, connections }, ["inbox", "email"]),
  ).toEqual(
    deliveryDeclaration(
      "shop",
      { actions: [...actions].reverse(), connections },
      ["email", "inbox"],
    ),
  );
  expect(() =>
    deliveryDeclaration("shop", { actions, connections: [] }, ["inbox"]),
  ).toThrow("delivery.configuration_invalid");
});
it("binds a handler to its digest on the first of its connections", () => {
  const handled = {
    ...action,
    target: { connections: ["crm", "books"], handler: "sync_task" },
    handler_digest: "a".repeat(64),
  };
  const declared = deliveryDeclaration(
    "shop",
    { actions: [handled], connections },
    [],
  );
  expect(declared.actions).toEqual([`task/crm/sync_task/${"a".repeat(64)}`]);
  expect(() =>
    deliveryDeclaration(
      "shop",
      { actions: [{ ...handled, handler_digest: undefined }], connections },
      [],
    ),
  ).toThrow("delivery.configuration_invalid");
});
