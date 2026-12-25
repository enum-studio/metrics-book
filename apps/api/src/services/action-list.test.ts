import { describe, expect, it } from "vitest";
import { givenEach } from "../access/action-decide.js";
import { typedValue } from "../access/action-question.js";
import type { CatalogAction } from "../access/page-catalog.js";
import {
  checkLimits,
  declaredForDatabase,
  inOptionOrder,
  listBounds,
} from "./action-limits.js";
import { ServiceError } from "./service-error.js";

const days = { name: "days", type: "list", options: ["mon", "tue", "wed"] };
const action = (field: object) =>
  ({
    name: "plan",
    label: "Plan",
    fields: [field],
  }) as unknown as CatalogAction;

const refused = (field: object, value: unknown) => {
  try {
    checkLimits(action(field), undefined, { days: value }, false);
    return null;
  } catch (error) {
    if (error instanceof ServiceError) return error.code;
    throw error;
  }
};

describe("a field of several choices", () => {
  it.each([
    [days, ["wed", "mon"], null],
    [days, [], null],
    [days, "mon", "records.field_type"],
    [days, ["mon", 1], "records.field_type"],
    [{ ...days, required: true }, [], "records.choice_count"],
    [{ ...days, max: 1 }, ["mon", "tue"], "records.choice_count"],
    [days, ["mon", "mon"], "records.choice_repeated"],
    [days, ["mon", "sun"], "records.choice_unknown"],
  ])("holds %j to %j", (field, value, code) => {
    expect(refused(field, value)).toBe(code);
  });

  it("takes at most 50, however many its options", () => {
    const options = Array.from({ length: 60 }, (_, at) => String(at));
    expect(listBounds({ name: "days", type: "list", options })).toEqual({
      min: 0,
      max: 50,
    });
  });

  it("puts the choices in the order of the options and drops none", () => {
    expect(
      inOptionOrder(action(days), { days: ["wed", "mon", "wed"], other: 1 }),
    ).toEqual({ days: ["mon", "wed", "wed"], other: 1 });
    expect(inOptionOrder(action(days), { days: "wed" })).toEqual({
      days: "wed",
    });
  });

  it("stays a list for the database, with choices from a read too", () => {
    const fetched = {
      name: "days",
      type: "list" as const,
      options_from: {
        action: "read_days",
        value: "day",
        label: "day",
        table: "days",
        row: false,
      },
    };
    expect(declaredForDatabase([fetched])).toEqual([fetched]);
  });

  it("is within only where every choice is one the person was given", () => {
    expect(givenEach(["DK", "SE"], ["DK", "SE"])).toBe(true);
    expect(givenEach(["DK"], ["DK", "SE"])).toBe(false);
    expect(givenEach(["DK"], [])).toBe(false);
    expect(givenEach(["DK"], "DK")).toBe(true);
  });

  it("reaches a policy as a list", () => {
    expect(typedValue("list", ["mon"])).toEqual(["mon"]);
    expect(typedValue("list", "mon")).toBeUndefined();
  });
});
