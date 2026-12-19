import { describe, expect, it } from "vitest";
import { rowSieve } from "./row-sieve.js";

const rows = (...values: (string | null)[]) =>
  values.map((value, index) => [`k${String(index)}`, value]);
const sieve = (leaveOut: "empty" | "zero") =>
  rowSieve({ value: "value", key: "id", leaveOut }, ["id", "value"]);

describe("the rows that add nothing", () => {
  it("are those of 0, however it is written, and those without a value", () => {
    const zero = sieve("zero");
    expect(
      zero.keep(rows("0", "0.00", "-0", "0E-10", null, "5", "-5", "1e-400")),
    ).toEqual([
      ["k5", "5"],
      ["k6", "-5"],
      ["k7", "1e-400"],
    ]);
    expect(zero.left()).toEqual({ rows: 5, keys: 5 });
  });

  it("are only those without a value where a 0 counts", () => {
    const empty = sieve("empty");
    expect(empty.keep(rows("0", null, "2"))).toEqual([
      ["k0", "0"],
      ["k2", "2"],
    ]);
    expect(empty.left()).toEqual({ rows: 1, keys: 1 });
  });

  it("count a key once, over every batch, and not where another row has it", () => {
    const zero = sieve("zero");
    zero.keep([
      ["a", "0"],
      ["b", "0"],
    ]);
    zero.keep([
      ["a", "3"],
      ["b", "0"],
    ]);
    expect(zero.left()).toEqual({ rows: 3, keys: 1 });
  });

  it("cannot be told apart without the value and the key", () => {
    expect(() =>
      rowSieve({ value: "value", key: "id", leaveOut: "zero" }, ["id"]),
    ).toThrow();
  });
});
