import { ApiError } from "@metrics-book/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type * as Client from "../api/client";
import { runAction } from "./calls";

const wire = vi.hoisted(() => ({
  sent: [] as unknown[],
  answers: [] as unknown[],
}));
// Only the transport is made up: the client's own reading words each failure.
vi.mock("../api/client", async (original) => ({
  ...(await original<typeof Client>()),
  api: {
    POST: (_path: string, request: { body: unknown }) => {
      wire.sent.push(request.body);
      const next = wire.answers.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(
        next instanceof Response
          ? { response: next }
          : { data: next, response: new Response(null) },
      );
    },
  },
}));

const activation = { isActive: true };
beforeAll(() => {
  vi.stubGlobal("navigator", { userActivation: activation });
  // The next frame: the click's gesture has lapsed, and the next one is made.
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    activation.isActive = false;
    run();
    activation.isActive = true;
    return 0;
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const MAYBE_SAVED =
  "It may have been saved. Look at the row before you send it again.";
const MAYBE_GONE =
  "It may have gone through. If this writes a record, look at the row first. If it goes to a connection, a handler or an app, the same save again, before the page is reloaded, is sent only once.";

const save = (body: object = { entity_key: "P-1", fields: {} }) =>
  runAction(
    ["send_crm"],
    { name: "send_crm", body },
    new AbortController().signal,
    undefined,
    () => new Error("undeclared"),
    () => true,
  );

it("keeps the press of a lost save until an answer to it comes", async () => {
  wire.answers.push(
    new ApiError(502, "unknown", "No answer."),
    // A refusal of the repeat says nothing of the first try.
    new ApiError(429, "rate_limited", "Wait."),
    { status: "pending" },
    { status: "pending" },
  );
  await expect(save()).rejects.toThrow(`No answer. ${MAYBE_GONE}`);
  await expect(save()).rejects.toThrow(`Wait. ${MAYBE_GONE}`);
  await save();
  await save();
  const [first, ...rest] = wire.sent.map(
    (body) => (body as { press_id: string }).press_id,
  );
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(rest.slice(0, 2)).toEqual([first, first]);
  // Answered, so the same save after it is a press of its own.
  expect(rest[2]).not.toBe(first);
});

it("leaves the advice of a record write that may be saved as it is", async () => {
  const sentence =
    "We cannot tell whether this was saved. Look at the row before you send it again.";
  wire.answers.push(new ApiError(500, "actions.outcome_unknown", sentence), {
    status: "done",
  });
  wire.sent.length = 0;
  const error: unknown = await save().catch((reason: unknown) => reason);
  expect(error).toMatchObject({ message: sentence });
  await save();
  const [first, again] = wire.sent.map(
    (body) => (body as { press_id: string }).press_id,
  );
  expect(again).not.toBe(first);
});

it.each([
  ["an edit", { record_id: "R-1", fields: {} }],
  ["a hide", { record_id: "R-1", hide: true }],
])("says to look at the row after a lost answer to %s", async (_, body) => {
  for (const lost of [
    new ApiError(502, "unknown", "No answer."),
    new ApiError(0, "unreachable", "No answer."),
  ]) {
    wire.answers.push(lost);
    const error: unknown = await save(body).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: `No answer. ${MAYBE_SAVED}` });
  }
});

it.each([
  [
    "no answer",
    new TypeError("fetch failed"),
    "The server could not be reached.",
  ],
  [
    "a 502 with no refusal",
    new Response(null, { status: 502 }),
    "The server answered 502 without saying why.",
  ],
])("never says to reload after %s to a save", async (_, lost, said) => {
  wire.answers.push(lost);
  const error: unknown = await save().catch((reason: unknown) => reason);
  expect(error).toMatchObject({ message: `${said} ${MAYBE_GONE}` });
});

it("adds nothing where a record write was not written", async () => {
  wire.answers.push(new ApiError(503, "unavailable", "Retry."));
  const error: unknown = await save({ record_id: "R-1", fields: {} }).catch(
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ message: "Retry." });
});

it("tells a script that a connection is paused, and never by whom", async () => {
  const paused = () =>
    new ApiError(
      409,
      "actions.paused",
      "Shop is paused by Example Admin, so nothing is sent to it.",
    );
  const said = "A connection this action uses is paused, so nothing is sent.";
  // The second is a repeat of a save whose answer was lost.
  wire.answers.push(
    paused(),
    new ApiError(502, "unknown", "No answer."),
    paused(),
  );
  const told = async () => {
    const error: unknown = await save({ entity_key: "P-9", fields: {} }).catch(
      (reason: unknown) => reason,
    );
    return error instanceof Error ? error.message : error;
  };
  expect(await told()).toBe(said);
  await told();
  expect(await told()).toBe(`${said} ${MAYBE_GONE}`);
});
