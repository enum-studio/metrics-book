import { expect, it } from "vitest";
import {
  CHANNEL_FAILURES,
  PERSON_FAILURES,
  readerFailure,
  type ChannelFailure,
} from "./channel-failures.js";

const UNCERTAIN = [
  "callback",
  "http",
  "network",
  "redirect",
  "sender_failed",
  "timeout",
];
const reasons = Object.keys(CHANNEL_FAILURES) as ChannelFailure[];
const uncertain = (failures: Readonly<Record<string, unknown>>) =>
  Object.entries(failures)
    .filter(([, failure]) => (failure as { uncertain?: true }).uncertain)
    .map(([reason]) => reason)
    .sort();

it("agrees for every reader on which failures nobody can be sure of", () => {
  expect(uncertain(CHANNEL_FAILURES)).toEqual(UNCERTAIN);
  expect(uncertain(PERSON_FAILURES)).toEqual(UNCERTAIN);
  expect(
    reasons.filter((reason) => readerFailure(reason).uncertain).sort(),
  ).toEqual(UNCERTAIN);
});

it("says that nothing was sent when the address was not found", () => {
  expect(CHANNEL_FAILURES.address.message).toContain("Nothing was sent");
  expect(PERSON_FAILURES.address?.message).toContain("nothing was sent");
  expect(readerFailure("address").uncertain).toBeUndefined();
});

it("gives who reads the alert no command, file or setting", () => {
  for (const reason of reasons)
    expect(readerFailure(reason).message).not.toMatch(
      /\bmb\b|\.yml|[a-z]:[a-z]|\//u,
    );
});
