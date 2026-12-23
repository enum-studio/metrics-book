import { expect, it } from "vitest";
import {
  connectionOperation,
  connectionOperationDigest,
  sendStatus,
} from "./action-send.js";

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
it("resolves only an operation explicitly allowed by the named connection", () => {
  expect(
    connectionOperation(connections, {
      connection: "crm",
      operation: "create_task",
    }),
  ).toEqual(connections[0]?.allow[0]);
  expect(
    connectionOperation(connections, {
      connection: "crm",
      operation: "delete_task",
    }),
  ).toBeUndefined();
  expect(
    connectionOperation(connections, {
      connection: "other",
      operation: "create_task",
    }),
  ).toBeUndefined();
});
it.each(["pending", "sending", "done", "failed"])(
  "maps %s without leaking fields or the requester",
  (status) => {
    const row = {
      id: "send",
      status,
      reason: status === "failed" ? "destination_refused" : null,
      requested_at: new Date("2026-11-25T00:00:00Z"),
      started_at: null,
      finished_at: null,
      fields: { private: "value" },
      requested_by: "someone",
    };
    expect(sendStatus(row)).toEqual({
      send_id: "send",
      status,
      reason: row.reason,
      // What to do about it: a fixed sentence for each reason, which says
      // nothing of the row, what was typed or who asked.
      advice: status === "failed" ? "The service refused it." : null,
      requested_at: "2026-11-25T00:00:00.000Z",
      started_at: null,
      finished_at: null,
    });
  },
);

it("binds queued operations to the deployed origin, method, path and credential name", () => {
  const target = { connection: "crm", operation: "create_task" };
  const original = connectionOperationDigest(connections, target);
  expect(original).toMatch(/^[a-f0-9]{64}$/);
  const connection = connections[0];
  if (connection === undefined) throw new Error("missing connection fixture");
  for (const changed of [
    { ...connection, origin: "https://other.example.test" },
    {
      ...connection,
      allow: [
        { operation: "create_task", method: "PUT" as const, path: "/tasks" },
      ],
    },
    {
      ...connection,
      allow: [
        { operation: "create_task", method: "POST" as const, path: "/other" },
      ],
    },
    { ...connection, secret_names: ["CONNECTION__CRM__API_KEY"] },
  ])
    expect(connectionOperationDigest([changed], target)).not.toBe(original);
  expect(
    connectionOperationDigest([{ ...connection, secret_names: [] }], target),
  ).toBeUndefined();
  expect(
    connectionOperationDigest(
      [
        {
          ...connection,
          secret_names: ["CONNECTION__CRM__TOKEN", "CONNECTION__CRM__API_KEY"],
        },
      ],
      target,
    ),
  ).toBeUndefined();
});

it("takes the digest the build wrote where a connection says how it authenticates", () => {
  const target = { connection: "crm", operation: "create_task" };
  const connection = connections[0];
  if (connection === undefined) throw new Error("missing connection fixture");
  const declared = {
    ...connection,
    secret_names: ["CONNECTION__CRM__USERNAME"],
    auth: { basic: { username: "CONNECTION__CRM__USERNAME" } },
    allow: [
      {
        operation: "create_task",
        method: "DELETE" as const,
        path: "/tasks",
        digest: "b".repeat(64),
      },
    ],
  };
  expect(connectionOperationDigest([declared], target)).toBe("b".repeat(64));
  // Without one the api cannot bind the send, so it offers none.
  const [operation] = connection.allow;
  expect(
    connectionOperationDigest(
      [{ ...declared, allow: operation ? [operation] : [] }],
      target,
    ),
  ).toBeUndefined();
});
