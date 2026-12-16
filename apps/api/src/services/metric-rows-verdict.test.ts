import { describe, expect, it } from "vitest";
import { isNumber, judge, sameNumber, shareOf } from "./metric-rows-verdict.js";

describe("whether the rows come to the number", () => {
  const tally = {
    rows: 3,
    keys: 3,
    adding: 3,
    sum: "60",
    average: "20",
    median: "10",
    lowest: "5",
    highest: "45",
  };
  const part = (how: Parameters<typeof judge>[0]["how"]) => ({
    how,
    aql: "x",
    number: "x",
  });

  it("says they add up only when they do", () => {
    expect(judge(part("sum"), "60", tally, false)).toEqual({
      status: "adds_up",
      reason: null,
    });
    expect(judge(part("sum"), "61", tally, false)).toMatchObject({
      status: "differs",
      reason: { code: "does_not_add_up" },
    });
  });

  it.each([
    ["average", "20"],
    ["median", "10"],
    ["lowest", "5"],
    ["highest", "45"],
  ] as const)("calls a checked %s what it is, not a sum", (how, value) => {
    expect(judge(part(how), value, tally, false).status).toBe("summary");
    expect(judge(part(how), "60", tally, false).status).toBe("differs");
  });

  it("never hides a join that repeats rows, not even past the cap", () => {
    for (const capped of [false, true])
      expect(
        judge(part("sum"), "60", { ...tally, rows: 4 }, capped),
      ).toMatchObject({ status: "differs", reason: { code: "rows_repeat" } });
    // Each row adds 2, so the sum agrees and the count of rows does not.
    expect(
      judge(part("count"), "6", { ...tally, sum: "6" }, false),
    ).toMatchObject({ status: "differs", reason: { code: "rows_repeat" } });
  });

  it("says a number covers more than its rows when it ignores filters", () => {
    expect(
      judge({ how: "sum", aql: "x", number: "y" }, "90", tally, false),
    ).toMatchObject({ reason: { code: "ignores_filters" } });
  });

  it("says so past the cap too, where nothing is left to check it with", () => {
    expect(
      judge({ how: "sum", aql: "x", number: "y" }, "900", tally, true),
    ).toMatchObject({ status: "differs", reason: { code: "ignores_filters" } });
  });

  it("counts the rows that add something, not the one that stands for no value", () => {
    const counted = { ...tally, sum: "2", adding: 2 };
    expect(judge(part("distinct"), "2", counted, false).status).toBe("adds_up");
    expect(judge(part("distinct"), "3", counted, false).status).toBe("differs");
  });

  it("gives a share of a sum only, and only within the whole", () => {
    expect(shareOf("sum", "200", "150")).toBe(0.75);
    expect(shareOf("sum", "-200", "-150")).toBe(0.75);
    for (const [how, value, sum] of [
      // Rows below 0 past the cap: these come to more than the number.
      ["sum", "100", "150"],
      ["sum", "-100", "150"],
      ["sum", "0", "150"],
      ["sum", "0", "0"],
      ["sum", null, null],
      ["count", "200", "150"],
      ["highest", "200", "150"],
    ] as const)
      expect(shareOf(how, value, sum)).toBeNull();
  });

  it("knows a first day or a last name from an amount", () => {
    for (const value of ["-12.50", "0", "1e-7", null])
      expect(isNumber(value, "number")).toBe(true);
    expect(isNumber("2026-08-01", undefined)).toBe(false);
    expect(isNumber("h_0f3a", "number")).toBe(false);
    // Digits that are a text: another row may hold letters.
    expect(isNumber("12", "text")).toBe(false);
  });

  it("calls a list that stops at the cap a part of the number", () => {
    expect(judge(part("sum"), "900", tally, true)).toEqual({
      status: "capped",
      reason: null,
    });
  });

  it("forgives only what adding floating points loses", () => {
    expect(sameNumber("34680.03630000001", "34680.0363")).toBe(true);
    expect(sameNumber("34680.04", "34680.0363")).toBe(false);
    expect(sameNumber(null, "0")).toBe(true);
    expect(sameNumber("0.00001", "0")).toBe(false);
  });
});
