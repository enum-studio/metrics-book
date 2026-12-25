import { describe, expect, it } from "vitest";
import {
  connectionOperation,
  connectionOperationDigest,
  sendDid,
  sendEffect,
  sendRun,
  sendStatus,
  withKept,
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

describe("a send whose handler waited", () => {
  const row = {
    id: "send",
    status: "failed",
    reason: "paused",
    requested_at: new Date("2026-11-25T00:00:00Z"),
    started_at: null,
    finished_at: null,
    waits: 1,
    wakes_at: new Date("2026-11-25T14:20:00Z"),
    wrote: true,
    paused_name: "crm",
  };
  const call = {
    operation: "crm.create_task",
    status: 201,
    ms: 3,
    write: true,
    started: true,
  };
  const run = { status: "waiting", calls: [call] };
  const did = { single: false, reads: false, run, connections };

  it("names its next look only while it waits", () => {
    const told = sendStatus({ ...row, status: "waiting", reason: null }, did);
    expect(told).toMatchObject({
      status: "waiting",
      effect: null,
      advice: null,
      wakes_at: "2026-11-25T14:20:00.000Z",
      waits: 1,
    });
    expect(sendStatus(row, did)).not.toHaveProperty("wakes_at");
    expect(sendStatus({ ...row, waits: 0 }, did)).not.toHaveProperty("waits");
  });

  it.each([
    ["paused", "Crm was paused."],
    [
      "access_changed",
      "It is no longer allowed: the access, the sign-in or the row changed.",
    ],
    ["connection_changed", "The action changed while it waited."],
    ["wait_over", "It was not ready in the time the action gives it."],
  ])("says why it ended as %s before where to look", (reason, why) => {
    expect(sendStatus({ ...row, reason }, did)).toMatchObject({
      status: "unknown",
      effect: "part",
      advice: `${why} Check what is missing before you do the rest.`,
    });
    // Nothing was written, by the calls and by the sender's own word.
    const looked = { ...run, calls: [{ ...call, status: 200, write: false }] };
    expect(
      sendStatus({ ...row, reason, wrote: false }, { ...did, run: looked }),
    ).toMatchObject({
      status: "failed",
      effect: "none",
      // Nothing was done, so to press again does nothing twice.
      advice:
        reason === "access_changed"
          ? `${why} Press again if it is still wanted.`
          : why,
    });
    // The sender's word alone keeps it from reading as nothing done.
    expect(sendStatus({ ...row, reason }, { ...did, run: looked }).effect).toBe(
      "unknown",
    );
  });
});

it("keeps whether a call left in the run it answers with", () => {
  const call = { operation: "crm.create_task", status: null, ms: 3 };
  const run = {
    status: "failed",
    cause: null,
    message: null,
    error: null,
    calls: [{ ...call, started: false }],
  };
  expect(sendRun.parse(run).calls[0]?.started).toBe(false);
  // A run kept before this says nothing of it.
  expect(sendRun.parse({ ...run, calls: [call] }).calls).toEqual([call]);
});

it("says that a send was delivered on a developer's machine, by its record alone", () => {
  const row = {
    id: "send",
    status: "done",
    reason: null,
    requested_at: new Date("2026-11-25T00:00:00Z"),
    started_at: null,
    finished_at: null,
  };
  const told = (calls: readonly object[]) =>
    sendStatus(row, { single: true, reads: false, run: { calls } });
  const call = { status: 200, ms: 3, write: true, started: true };
  expect(told([{ ...call, local: true }])).toMatchObject({
    effect: "all",
    local: true,
  });
  expect(told([call])).not.toHaveProperty("local");
  expect(told([])).not.toHaveProperty("local");
  expect(
    sendStatus(row, { single: true, reads: false, run: undefined }),
  ).not.toHaveProperty("local");
});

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
  // The sender ends this one as failed. One that is done gives nothing back.
  ["done", null, handler, [write(422)], "unknown"],
  // The read may have changed something, so nobody can say that nothing was.
  ["done", null, handler, [read(500), write(422)], "unknown"],
  ["done", null, handler, [read(408), write(422)], "unknown"],
  // A refusal the handler named leaves no part undone, and is still a refusal.
  ["done", null, handler, [named(409), write(200)], "all"],
  ["done", null, handler, [write(201), named(409), named(404)], "all"],
  ["done", null, handler, [write(201), named(409), write(422)], "part"],
  ["done", null, handler, [write(201), named(409), write(502)], "part"],
  ["done", null, handler, [named(409), write(502)], "unknown"],
  // Every refusal was named, so the handler's word stands.
  ["done", null, handler, [named(409)], "all"],
  ["done", null, handler, [read(200), named(409), named(404)], "all"],
  ["done", null, handler, [named(409), write(422)], "unknown"],
  // Only a refusal can be named, whatever a record says.
  ["done", null, handler, [write(201), named(408)], "part"],
  ["done", null, handler, [write(201), named(500)], "part"],
  // A 200 is not taken by itself.
  ["done", null, handler, [write(201), inside], "part"],
  // A handler wrote the request, so a second change in it may have been made.
  ["done", null, handler, [inside], "unknown"],
  ["done", null, handler, [named(409), inside], "unknown"],
  ["done", null, handler, [write(201), unread], "part"],
  ["done", null, handler, [unread], "unknown"],
  // Failed.
  ["failed", "grant_expired", one, undefined, "none"],
  ["failed", "access_changed", handler, undefined, "none"],
  ["failed", "paused", handler, undefined, "none"],
  ["failed", "destination_unavailable", one, [write(null, false)], "none"],
  // It was refused before a call was made.
  ["failed", "request_refused", one, [], "none"],
  // An earlier version gave each of these after a write too, and kept no record.
  ["failed", "destination_unavailable", one, undefined, "unknown"],
  ["failed", "response_too_large", one, undefined, "unknown"],
  ["failed", "request_refused", one, undefined, "unknown"],
  ["failed", "handler_failed", handler, undefined, "none"],
  ["failed", "handler_failed", handler, [old(404)], "none"],
  ["failed", "handler_failed", handler, [write(422)], "none"],
  ["failed", "request_refused", handler, [named(409), write(422)], "none"],
  ["failed", "request_refused", handler, [named(409), inside], "unknown"],
  ["failed", "handler_failed", handler, [write(422), read(500)], "unknown"],
  ["failed", "destination_refused", handler, [read(404)], "none"],
  ["failed", "destination_refused", handler, [write(422)], "none"],
  ["failed", "destination_refused", one, [write(null, false)], "none"],
  ["failed", "destination_refused", one, [inside], "none"],
  ["failed", "destination_refused", handler, [named(409), inside], "unknown"],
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

const LOOK = "Check the service before you do it again.";
const LOOK_CRM = "Check Crm before you do it again.";
it("names the service of one operation that left no record", () => {
  const at = new Date();
  const row = {
    id: "00000000-0000-4000-8000-000000000001",
    status: "failed",
    reason: "sender_failed",
    requested_at: at,
    started_at: at,
    finished_at: at,
  };
  const did = { single: true, reads: false, run: undefined };
  expect(sendStatus(row, { ...did, connection: "crm" }).advice).toBe(LOOK_CRM);
  expect(sendStatus(row, did).advice).toBe(LOOK);
  // What every door builds its judgement with carries the connection along.
  const one = {
    target: { connection: "crm", operation: "create_task" },
    does: "create" as const,
  };
  expect(sendStatus(row, sendDid(one, undefined, [])).advice).toBe(LOOK_CRM);
});
it.each([
  ["sender_failed", undefined, LOOK],
  [
    "sender_failed",
    [write(201), write(null)],
    "Check Crm before you do the rest.",
  ],
  ["sender_failed", [write(422)], LOOK],
  ["sender_failed", [read(null)], LOOK],
  // Of a handler this proves nothing.
  ["destination_refused", [inside], LOOK_CRM],
  ["destination_refused", [read(404)], "The service refused it."],
  // An older send, which has no record, may have been done.
  ["destination_unavailable", undefined, LOOK],
  ["response_too_large", undefined, LOOK],
  ["destination_refused", [write(408)], LOOK_CRM],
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

it.each([
  [[write(201), write(422)], "part", "Check Crm before you do the rest."],
  [[write(502)], "unknown", LOOK_CRM],
  [[write(201)], "all", null],
] as const)("advises on a done run as well: %j", (calls, effect, advice) => {
  const at = new Date("2026-11-25T00:00:00Z");
  const row = {
    id: "send",
    status: "done",
    reason: null,
    requested_at: at,
    started_at: at,
    finished_at: at,
  };
  expect(sendStatus(row, { ...handler, run: { calls } })).toMatchObject({
    status: "done",
    effect,
    advice,
  });
});

const at = (operation: string, status: number | null, started = true) => ({
  ...write(status, started),
  operation,
});
const shop = at("shop.tag", 201);
/** Books by its label, the others by their file's name. */
const labelled = connections.map((each) => ({
  ...each,
  name: "books",
  label: "Business Central",
}));
it.each([
  [
    [shop, at("books.add", 422)],
    "Shop has it, Business Central does not. Check Business Central before you do the rest.",
  ],
  [
    [shop, at("books.add", null, false), at("mail.send", 400)],
    "Shop has it, Business Central and Mail do not. Check Business Central and Mail before you do the rest.",
  ],
  // Nobody can say that the second does not have it.
  [
    [shop, at("books.add", 502)],
    "Shop has it. Check Business Central before you do the rest.",
  ],
  [
    [shop, at("mail.send", 201), at("books.add", 422)],
    "Shop and Mail have it, Business Central does not. Check Business Central before you do the rest.",
  ],
  // A record that names no operation names no service.
  [
    [shop, { status: 422, ms: 3, write: true, started: true }],
    "Check what is missing before you do the rest.",
  ],
] as const)("names who has a part, and whom to check: %j", (calls, advice) => {
  const when = new Date("2026-11-25T00:00:00Z");
  const row = {
    id: "send",
    status: "done",
    reason: null,
    requested_at: when,
    started_at: when,
    finished_at: when,
  };
  const did = { ...handler, run: { calls }, connections: labelled };
  expect(sendStatus(row, did)).toMatchObject({ effect: "part", advice });
});

// Ended with done it did all of it; here it stopped, so more was to come.
it("says a part where a handler failed after the one write it started took", () => {
  const when = new Date("2026-11-25T00:00:00Z");
  const row = {
    id: "send",
    status: "failed",
    reason: "handler_failed",
    requested_at: when,
    started_at: when,
    finished_at: when,
  };
  const did = { ...handler, run: { calls: [shop] }, connections: labelled };
  expect(sendStatus(row, did)).toMatchObject({
    effect: "part",
    advice: "Check what is missing before you do the rest.",
  });
});

it("names the services to check where nobody can tell", () => {
  const when = new Date("2026-11-25T00:00:00Z");
  const row = {
    id: "send",
    status: "failed",
    reason: "sender_failed",
    requested_at: when,
    started_at: when,
    finished_at: when,
  };
  const calls = [at("shop.tag", 422), at("books.add", null)];
  const did = { ...handler, run: { calls }, connections: labelled };
  expect(sendStatus(row, did)).toMatchObject({
    effect: "unknown",
    advice: "Check Business Central before you do it again.",
  });
});

it("does not say that the service refused what a read was told", () => {
  const at = new Date("2026-11-25T00:00:00Z");
  const row = {
    id: "send",
    status: "failed",
    reason: "destination_refused",
    requested_at: at,
    started_at: at,
    finished_at: at,
  };
  const did = { single: false, reads: true, run: { calls: [read(500)] } };
  expect(sendStatus(row, did)).toMatchObject({
    effect: "none",
    advice: "It stopped before anything was changed.",
  });
});

it.each([
  ["failed", "destination_refused", [write(422)], "none"],
  ["done", null, [write(201), write(422)], "part"],
  ["done", null, [write(502)], "unknown"],
  // Its record cannot be read, so nothing bears out what it said.
  ["done", null, [old(201)], null],
] as const)(
  "keeps what the handler said beside its calls: %s, %s, %j",
  (status, reason, calls, effect) => {
    const at = new Date("2026-11-25T00:00:00Z");
    const ran = {
      status: status === "done" ? ("done" as const) : ("failed" as const),
      cause: null,
      message: null,
      error: null,
      calls: [...calls],
    };
    const answer = sendStatus(
      {
        id: "send",
        status,
        reason,
        requested_at: at,
        started_at: at,
        finished_at: at,
      },
      { ...handler, run: ran },
    );
    const said = { note: "Refunded" };
    const shown = withKept(answer, { result: said, masked: [], run: ran });
    expect(shown).toEqual({
      ...answer,
      effect,
      run: { ...ran, result: said, masked: [] },
    });
    // Without the run there is no place for it, and it goes.
    expect(withKept(answer, { result: said })).toEqual(answer);
  },
);

it("gives the result of a run that did all", () => {
  const at = new Date("2026-11-25T00:00:00Z");
  const row = {
    id: "send",
    status: "done",
    reason: null,
    requested_at: at,
    started_at: at,
    finished_at: at,
  };
  const run = { calls: [named(409), write(200)] };
  const answer = sendStatus(row, { ...handler, run });
  const result = { note: "Refunded" };
  expect(withKept(answer, { result })).toEqual({ ...answer, result });
});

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
