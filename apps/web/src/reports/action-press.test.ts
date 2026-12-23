import { ApiError } from "@metrics-book/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type * as Client from "../api/client";
import { runAction } from "./calls";

const wire = vi.hoisted(() => ({
  sent: [] as unknown[],
  answers: [] as unknown[],
}));
vi.mock("../api/client", async (original) => ({
  ...(await original<typeof Client>()),
  api: {
    POST: (_path: string, request: { body: unknown }) => {
      wire.sent.push(request.body);
      return request;
    },
  },
  read: () => {
    const next = wire.answers.shift();
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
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

const save = () =>
  runAction(
    ["send_crm"],
    { name: "send_crm", body: { entity_key: "P-1", fields: {} } },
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
  await expect(save()).rejects.toThrow("It may have been sent.");
  await expect(save()).rejects.toThrow("Wait. It may have been sent.");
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
  wire.answers.push(new ApiError(500, "actions.outcome_unknown", sentence));
  const error: unknown = await save().catch((reason: unknown) => reason);
  expect(error).toMatchObject({ message: sentence });
});
