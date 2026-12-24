import { expect, it } from "vitest";
import { fieldValues } from "./action-field";
import type { Action } from "./data";
import { fieldRows } from "./said-rows";

const FIELDS: Action["fields"] = [
  { name: "days", type: "list", options: ["mon", "tue", "wed"] },
];

it("sends every ticked choice of a list, and leaves out a list with none", () => {
  const data = new FormData();
  expect(fieldValues(FIELDS, data)).toEqual({});
  data.append("days", "mon");
  expect(fieldValues(FIELDS, data)).toEqual({ days: ["mon"] });
  data.append("days", "wed");
  expect(fieldValues(FIELDS, data)).toEqual({ days: ["mon", "wed"] });
});

it("writes a list as its choices with commas", () => {
  expect(
    fieldRows({ days: ["mon", "wed"] }, FIELDS, () => null)[0]?.slice(0, 2),
  ).toEqual(["Days", "Mon, Wed"]);
});
