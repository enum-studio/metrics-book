import { describe, expect, it } from "vitest";
import type { RowList } from "./metric-rows-plan.js";
import {
  isNumber,
  judge,
  leavesOut,
  sameNumber,
  shareOf,
} from "./metric-rows-verdict.js";

describe("whether the rows come to the number", () => {
  const tally = {
    rows: 3,
    keys: 3,
    sum: "60",
    size: "60",
    average: "20",
    median: "10",
    lowest: "5",
    highest: "45",
  };

  it("says they add up only when they do", () => {
    expect(judge("sum", "60", tally)).toEqual({
      status: "adds_up",
      reason: null,
    });
    expect(judge("sum", "61", tally)).toMatchObject({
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
    expect(judge(how, value, tally).status).toBe("summary");
    expect(judge(how, "60", tally).status).toBe("differs");
  });

  it("never hides a join that repeats rows, not even past the cap", () => {
    for (const capped of [false, true])
      expect(
        judge("sum", "60", { ...tally, rows: 4 }, { capped }),
      ).toMatchObject({ status: "differs", reason: { code: "rows_repeat" } });
    // Each row adds 2, so the sum agrees and the count of rows does not.
    expect(judge("count", "6", { ...tally, sum: "6" })).toMatchObject({
      status: "differs",
      reason: { code: "rows_repeat" },
    });
  });

  it("says a number covers more than its rows when it ignores filters", () => {
    expect(judge("sum", "90", tally, { ignores: true })).toMatchObject({
      reason: { code: "ignores_filters" },
    });
  });

  it("says so past the cap too, where nothing is left to check it with", () => {
    expect(
      judge("sum", "900", tally, { capped: true, ignores: true }),
    ).toMatchObject({ status: "differs", reason: { code: "ignores_filters" } });
  });

  it("holds the number to every row, those left out as they add nothing among them", () => {
    const left = { left: { rows: 2, keys: 2 } };
    expect(judge("sum", "60", tally, left).status).toBe("adds_up");
    expect(judge("sum", "61", tally, left).status).toBe("differs");
    expect(judge("average", "20", tally, left).status).toBe("summary");
    // Two rows of 0 for one key are a join that repeats it all the same.
    expect(
      judge("sum", "60", tally, { left: { rows: 2, keys: 1 } }),
    ).toMatchObject({
      status: "differs",
      reason: {
        code: "rows_repeat",
        message: expect.stringContaining("5 rows hold 4") as string,
      },
    });
    // Every row added 0, or none had a value.
    const none = { ...tally, rows: 0, keys: 0, sum: null, size: null };
    for (const value of ["0", "0.00", null])
      expect(judge("sum", value, none, left).status).toBe("adds_up");
    expect(judge("sum", "1", none, left).status).toBe("differs");
  });

  it("names the part its rows are compared with", () => {
    const called = { called: "Average of Discount" };
    expect(judge("average", "3", tally, called).reason?.message).toBe(
      "The average of these rows is not Average of Discount. Average of Discount is worked out over the whole period at once, and these rows one at a time.",
    );
  });

  it("leaves out only a filter that was sent, or that it sets itself", () => {
    const left = (
      ignores: string[] | null,
      filtered: string[] = [],
      conditions: string[] = [],
    ) =>
      leavesOut(
        { number: "x | of_all", aql: "x", ignores, conditions } as RowList,
        filtered.map((field) => ({ field })),
      );
    expect(left(["orders.channel"])).toBe(false);
    expect(left(["orders.channel"], ["orders.store"])).toBe(false);
    expect(left(["orders.channel"], ["orders.channel"])).toBe(true);
    // The period is a filter, and so are a pin and any other condition.
    expect(left(["dates.day"], ["dates.day"])).toBe(true);
    expect(left(["stock.day"], [], ["stock.day"])).toBe(true);
    // All filters, or it is not known which.
    expect(left(null)).toBe(false);
    expect(left(null, ["orders.store"])).toBe(true);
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
    expect(judge("sum", "900", tally, { capped: true })).toEqual({
      status: "capped",
      reason: null,
    });
  });

  it("forgives only what adding floating points loses", () => {
    expect(sameNumber("34680.03630000001", "34680.0363")).toBe(true);
    expect(sameNumber("34680.04", "34680.0363")).toBe(false);
    expect(sameNumber(null, "0")).toBe(true);
    expect(sameNumber("0.00001", "0")).toBe(false);
    // 0.1 + 0.2 - 0.3: what is lost is of the rows' size, not of their sum.
    const cancelling = {
      ...tally,
      sum: "0.00000000000000005551115123125783",
      size: "0.6",
      average: "0.00000000000000001850371707708594",
    };
    for (const how of ["sum", "average"] as const)
      expect(judge(how, "0", cancelling).reason).toBeNull();
    expect(judge("sum", "0.001", cancelling).status).toBe("differs");
    // A median adds nothing up, so it has no such loss to forgive.
    expect(judge("median", "10.001", { ...tally, size: "1e12" }).status).toBe(
      "differs",
    );
  });
});
