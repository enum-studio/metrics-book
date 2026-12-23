import { expect, it } from "vitest";
import type { PlainLimit } from "../access/plan-limits.js";
import { byReach } from "./action-rights.js";
import {
  limitWords,
  mostWords,
  personText,
  spanWords,
} from "./action-words.js";

const line = (role: string, limits: PlainLimit[], more = false) => ({
  role,
  reading: { conditions: limits, more },
});
const amount = (value: number): PlainLimit => ({
  subject: "fields.amount",
  op: "<=",
  value,
});
const total: PlainLimit = {
  subject: "totals.refunded",
  op: "<=",
  value: 5000,
};
const open: PlainLimit = { subject: "row.status", op: "==", value: "open" };
const order = (lines: Parameters<typeof byReach>[0]) =>
  byReach(lines).map(({ role }) => role);

it("puts the role that may do the most first", () => {
  expect(
    order([
      line("a", [amount(200), open]),
      line("b", [amount(1000), open]),
      line("c", [open]),
      line("d", []),
    ]),
  ).toEqual(["d", "c", "b", "a"]);
});

it("goes by name where neither may do more", () => {
  // One may more at once, the other more in total.
  expect(
    order([
      line("b", [amount(1000), total]),
      line("a", [amount(200)]),
      line("d", [amount(1000)], true),
      line("c", [amount(50)], true),
    ]),
  ).toEqual(["a", "b", "c", "d"]);
  expect(order([line("b", [open]), line("a", [open])])).toEqual(["a", "b"]);
});

it("writes a size, a span and a person's sentences", () => {
  const unit = { unit: "DKK", column: null };
  expect(mostWords({ op: "<=", value: 1000, ...unit })).toBe("1,000 DKK");
  expect(mostWords({ op: "<", value: 1000, ...unit })).toBe("under 1,000 DKK");
  expect(mostWords({ op: ">=", value: 1000, ...unit })).toBeUndefined();
  expect(
    mostWords({ op: "<=", value: 9, unit: null, column: "currency_code" }),
  ).toBe("9 (in the currency code of the row)");
  expect(["1d", "7d", "1h", "24h"].map(spanWords)).toEqual([
    "a day",
    "in 7 days",
    "an hour",
    "in 24 hours",
  ]);
  const none = { on: [], each: [], total: [] };
  expect(personText(none, false)).toBe("No limit.");
  expect(personText(none, true)).toBe("More rules apply.");
  expect(
    personText({ ...none, on: ["status is open", "status is open"] }, true),
  ).toBe("Only where status is open. More rules apply.");
  expect(
    personText(
      {
        each: ["up to 1,000 DKK each time"],
        total: ["640 of 5,000 DKK left in 7 days"],
        on: ["status is open", "country is DK"],
      },
      false,
    ),
  ).toBe(
    "Up to 1,000 DKK each time, 640 of 5,000 DKK left in 7 days. Only where status is open and country is DK.",
  );
});

it("ends a list so that what follows is not read as one more of it", () => {
  const listed = (value: string[]) =>
    limitWords("country", { op: "in", value, unit: null, column: null });
  expect(listed(["DK", "SE"])).toBe("country is one of DK or SE");
  expect(listed(["DK", "SE", "NO"])).toBe("country is one of DK, SE or NO");
});
