import { expect, it } from "vitest";
import {
  connectionOperation,
  connectionOperationDigest,
  sendEffect,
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
    const run = {
      calls: [{ status: 422, ms: 3, write: true, started: true }],
    };
    const did = {
      single: true,
      reads: false,
      run: status === "failed" ? run : undefined,
    };
    expect(sendStatus(row, did)).toEqual({
      send_id: "send",
      status,
      effect: { done: "all", failed: "none" }[status] ?? null,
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

const write = (status: number | null, started = true) => ({
  operation: "crm.create_task",
  status,
  ms: 3,
  write: true,
  started,
});
const read = (status: number | null) => ({ ...write(status), write: false });
/** Refused as the handler named at the call. */
const named = (status: number) => ({ ...write(status), expected: true });
/** A 200 that holds a refusal, and one nobody can read for one. */
const inside = { ...write(200), refused: true };
const unread = { ...write(200), unclear: true };
const old = (status: number | null) => ({
  operation: "crm.create_task",
  status,
  ms: 3,
});
const handler = { single: false, reads: false };
const one = { single: true, reads: false };

it.each([
  // Not ended.
  ["pending", null, handler, undefined, null],
  ["sending", null, handler, [write(201)], null],
  ["sending", null, one, undefined, null],
  // Done.
  ["done", null, one, undefined, "all"],
  ["done", null, handler, undefined, null],
  ["done", null, handler, [old(201)], null],
  ["done", null, handler, [], "all"],
  ["done", null, handler, [read(200), read(404)], "all"],
  ["done", null, handler, [read(500), write(201), write(204)], "all"],
  ["done", null, handler, [write(201), write(422)], "part"],
  ["done", null, handler, [write(201), write(502)], "part"],
  ["done", null, handler, [write(502)], "unknown"],
  ["done", null, handler, [write(422), write(408)], "unknown"],
  ["done", null, handler, [write(422)], "none"],
  // A refusal the handler named leaves no part undone, and is still a refusal.
  ["done", null, handler, [named(409), write(200)], "all"],
  ["done", null, handler, [write(201), named(409), named(404)], "all"],
  ["done", null, handler, [write(201), named(409), write(422)], "part"],
  ["done", null, handler, [write(201), named(409), write(502)], "part"],
  ["done", null, handler, [named(409), write(502)], "unknown"],
  ["done", null, handler, [named(409)], "none"],
  // Only a refusal can be named, whatever a record says.
  ["done", null, handler, [write(201), named(408)], "part"],
  ["done", null, handler, [write(201), named(500)], "part"],
  // A 200 is not taken by itself.
  ["done", null, handler, [write(201), inside], "part"],
  ["done", null, handler, [inside], "none"],
  ["done", null, handler, [write(201), unread], "part"],
  ["done", null, handler, [unread], "unknown"],
  // Failed.
  ["failed", "grant_expired", one, undefined, "none"],
  ["failed", "access_changed", handler, undefined, "none"],
  ["failed", "destination_unavailable", one, undefined, "none"],
  ["failed", "handler_failed", handler, undefined, "none"],
  ["failed", "handler_failed", handler, [old(404)], "none"],
  ["failed", "handler_failed", handler, [write(422)], "none"],
  ["failed", "request_refused", handler, [named(409), inside], "none"],
  ["failed", "destination_refused", handler, [read(404)], "none"],
  ["failed", "destination_refused", handler, [write(422)], "none"],
  ["failed", "destination_refused", one, [write(null, false)], "none"],
  ["failed", "destination_refused", one, [inside], "none"],
  ["failed", "destination_refused", handler, [named(409), inside], "none"],
  // An older sender called a 408 refused as well, and it may have been done.
  ["failed", "destination_refused", one, [write(408)], "unknown"],
  ["failed", "destination_refused", handler, [write(408)], "unknown"],
  ["failed", "destination_refused", handler, [old(408)], "unknown"],
  ["failed", "destination_refused", one, undefined, "unknown"],
  [
    "failed",
    "destination_refused",
    { single: true, reads: true },
    undefined,
    "none",
  ],
  // Nobody can say how it stands.
  ["unknown", "sender_failed", one, undefined, "unknown"],
  ["unknown", "sender_failed", handler, undefined, "unknown"],
  ["unknown", "sender_failed", handler, [old(404)], "unknown"],
  ["unknown", "sender_failed", handler, [write(422), old(404)], "unknown"],
  ["unknown", "sender_failed", handler, "not a list", "unknown"],
  ["unknown", "sender_failed", handler, [write(201), write(null)], "part"],
  ["unknown", "sender_failed", handler, [write(201)], "part"],
  ["unknown", "sender_failed", handler, [write(201), write(422)], "part"],
  ...[null, 302, 408, 500, 503].map(
    (status) =>
      [
        "unknown",
        "sender_failed",
        handler,
        [write(422), write(status)],
        "unknown",
      ] as const,
  ),
  ["unknown", "sender_failed", handler, [write(201), named(409)], "part"],
  ["unknown", "sender_failed", handler, [unread], "unknown"],
  // It holds what it took of a total, so it never reads as nothing done.
  ["unknown", "sender_failed", handler, [], "unknown"],
  ["unknown", "sender_failed", handler, [write(422)], "unknown"],
  ["unknown", "sender_failed", handler, [write(422), read(null)], "unknown"],
  ["unknown", "sender_failed", handler, [read(null)], "unknown"],
  ["unknown", "sender_failed", handler, [write(null, false)], "unknown"],
] as const)("says what a send did: %s, %s, %j, %j", (...row) => {
  const [status, reason, kind, calls, effect] = row;
  const run = calls === undefined ? undefined : { status, calls };
  expect(sendEffect(status, reason, { ...kind, run })).toBe(effect);
});

const LOOK =
  "It may have gone through. Check the service before doing it again.";
it.each([
  ["sender_failed", undefined, LOOK],
  [
    "sender_failed",
    [write(201), write(null)],
    "Part of it was done. Check the service before doing the rest.",
  ],
  ["sender_failed", [write(422)], LOOK],
  ["sender_failed", [read(null)], LOOK],
  ["destination_refused", [inside], "The service refused it."],
  ["destination_refused", [write(408)], LOOK],
  ["destination_refused", undefined, LOOK],
  ["destination_refused", [write(422)], "The service refused it."],
  // No call was made, so the service refused nothing.
  ["destination_refused", [], "It stopped before anything was changed."],
  [
    "destination_refused",
    [write(null, false)],
    "It stopped before anything was changed.",
  ],
  [
    "handler_failed",
    [write(422)],
    "The action's code failed. Nothing was changed.",
  ],
  ["destination_unavailable", [], "It stopped before anything was changed."],
  [
    "destination_unavailable",
    [read(200)],
    "It stopped before anything was changed.",
  ],
  [
    "destination_unavailable",
    [write(null, false)],
    "The service was not reached, or its answer was lost. Nothing was changed.",
  ],
] as const)(
  "advises what its effect bears out: %s, %j",
  (reason, calls, advice) => {
    const at = new Date("2026-11-25T00:00:00Z");
    const row = {
      id: "send",
      status: "failed",
      reason,
      requested_at: at,
      started_at: at,
      finished_at: at,
    };
    const run = calls === undefined ? undefined : { calls };
    expect(sendStatus(row, { ...handler, run }).advice).toBe(advice);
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
