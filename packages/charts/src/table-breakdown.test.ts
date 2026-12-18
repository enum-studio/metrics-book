import { expect, it } from "vitest";
import { tablePartsGap } from "./table-breakdown.js";

it.each([
  [[1, 2, null], 3, null],
  [[1, 2], 4, 3],
  // Decimals add exactly, however large the row is.
  [["1000000000000.10", "0.02"], "1000000000000.12", null],
  [["1000000000000.10", "0.02"], "1000000000000.13", "1000000000000.12"],
  // A floating-point sum may be off by its own rounding and no more.
  [[0.1, 0.2], 0.30000000000000004, null],
  [[0.1, 0.2], 0.31, "0.3"],
  [["-0.04", "0.01"], "0.00", "-0.03"],
  // No number to compare with.
  [[1], null, null],
  [[], 5, 0],
])("compares the parts %j with the row %j", (parts, row, gap) => {
  expect(tablePartsGap(parts, row)).toBe(gap);
});
