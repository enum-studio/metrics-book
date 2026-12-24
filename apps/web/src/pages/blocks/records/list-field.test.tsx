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

const said = (
  value: string | string[],
  field: Partial<Action["fields"][number]> = FIELDS[0] ?? {},
  labels?: Parameters<typeof fieldRows>[4],
) =>
  fieldRows(
    { days: value },
    [{ name: "days", type: "list", ...field }],
    () => null,
    undefined,
    labels,
  )[0]?.[1];

it("writes a declared choice in words, each on its own line", () => {
  expect(said(["mon", "wed"])).toBe("Mon\nWed");
});

it("never writes one choice as it writes two", () => {
  const fetched = { options: undefined };
  expect(said(["a, b"], fetched)).toBe("a, b");
  expect(said(["a", "b"], fetched)).toBe("a\nb");
  expect(said(["a\nb"], fetched)).toBe("a<U+000A>b");
});

it("says what the service called a choice, and its value as it is", () => {
  const labels = new Map([[JSON.stringify(["days", "vip_list"]), "VIP list"]]);
  for (const type of ["list", "choice"] as const) {
    const value = type === "list" ? ["vip_list"] : "vip_list";
    const fetched = { type, options: undefined };
    expect(said(value, fetched, labels)).toBe("VIP list (vip_list)");
    expect(said(value, fetched)).toBe("vip_list");
  }
});

it("writes out what a service's choice would hide", () => {
  const labels = new Map([[JSON.stringify(["days", "a\u202eb"]), "x\u200b"]]);
  expect(said("a\u202eb", { type: "choice", options: undefined }, labels)).toBe(
    "x<U+200B> (a<U+202E>b)",
  );
});
