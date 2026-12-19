import { expect, it } from "vitest";
import { changeSentence } from "./alert-change";
import type { TeamAlert } from "./team-alert-data";
const snapshot: NonNullable<NonNullable<TeamAlert["latest_change"]>["after"]> =
  {
    label: "Watch sales",
    metric: "shop.sales",
    grain: "week",
    severity: "warning",
    filters: [],
    by: null,
    max_messages: null,
    condition: { change: "-8%", against: "prior_period" },
    enabled: true,
  };
const change: NonNullable<TeamAlert["latest_change"]> = {
  actor: { id: "ana", name: "Ana" },
  action: "update",
  at: "2026-11-28T12:00:00Z",
  before: snapshot,
  after: { ...snapshot, condition: { change: "-5%", against: "prior_period" } },
  withheld: false,
};
it("describes a new and a removed limit on messages", () => {
  const limited = {
    ...change,
    before: snapshot,
    after: { ...snapshot, max_messages: { count: 3, per: "week" as const } },
  };
  const now = Date.parse("2026-11-30T12:00:00Z");
  expect(changeSentence(limited, now)).toBe(
    "Ana limited it to 3 messages a week, 2 days ago",
  );
  expect(
    changeSentence(
      { ...limited, before: limited.after, after: limited.before },
      now,
    ),
  ).toBe("Ana removed its limit on messages, 2 days ago");
});
it("names only the actor when the metric is withheld", () => {
  const hidden = {
    ...change,
    action: "pause" as const,
    before: { ...snapshot, condition: null, metric: null, label: null },
    after: { ...snapshot, condition: null, metric: null, label: null },
    withheld: true,
  };
  expect(changeSentence(hidden, Date.parse("2026-11-30T12:00:00Z"))).toBe(
    "Ana changed it, 2 days ago",
  );
});
it("describes a threshold-only change and when it happened", () => {
  expect(changeSentence(change, Date.parse("2026-11-30T12:00:00Z"))).toBe(
    "Ana changed the threshold from 8% to 5%, 2 days ago",
  );
});
it.each([
  ["pause", "paused it"],
  ["resume", "resumed it"],
  ["create", "created it"],
  ["delete", "deleted it"],
] as const)("describes %s", (action, sentence) => {
  expect(changeSentence({ ...change, action }, Date.parse(change.at))).toBe(
    `Ana ${sentence}, just now`,
  );
});
it("uses a general sentence for several changes and a deleted actor", () => {
  expect(
    changeSentence(
      {
        ...change,
        actor: { id: "deleted", name: null },
        after: { ...snapshot, label: "Renamed", enabled: false },
      },
      Date.parse(change.at),
    ),
  ).toBe("Someone changed it, just now");
});
it("recognizes a rename in an update", () => {
  expect(
    changeSentence(
      { ...change, after: { ...snapshot, label: "Renamed" } },
      Date.parse(change.at),
    ),
  ).toBe("Ana renamed it, just now");
});
it("writes a changed above or below threshold with the given format", () => {
  const threshold = (value: number) => ({
    ...snapshot,
    condition: { above: value },
  });
  const money = (value: number | string) => `€${String(value)}!`;
  expect(
    changeSentence(
      { ...change, before: threshold(8), after: threshold(5) },
      Date.parse(change.at),
      money,
    ),
  ).toBe("Ana changed the threshold from €8! to €5!, just now");
  expect(
    changeSentence(
      { ...change, before: threshold(8000), after: threshold(5000) },
      Date.parse(change.at),
    ),
  ).toBe("Ana changed the threshold from 8,000 to 5,000, just now");
});

it("names a range when its bounds change", () => {
  const range = (above: number, at_most: number) => ({
    ...snapshot,
    condition: { above, at_most },
  });
  expect(
    changeSentence(
      { ...change, before: range(50, 100), after: range(50, 120) },
      Date.parse(change.at),
    ),
  ).toBe(
    "Ana changed the threshold from 50 and at most 100 to 50 and at most 120, just now",
  );
});
