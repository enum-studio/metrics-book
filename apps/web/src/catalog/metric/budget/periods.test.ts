import { expect, it } from "vitest";
import { sumOf } from "./model";
import { decimal, isClosed, parsePaste, periodsOf, variance } from "./periods";

it("lists a year's periods with their first and last day", () => {
  const months = periodsOf(2028, "month");
  expect(months).toHaveLength(12);
  expect(months[1]).toMatchObject({ from: "2028-02-01", to: "2028-02-29" });
  const quarters = periodsOf(2027, "quarter");
  expect(quarters.map((period) => period.to)).toEqual([
    "2027-03-31",
    "2027-06-30",
    "2027-09-30",
    "2027-12-31",
  ]);
  expect(periodsOf(2027, "year")).toMatchObject([
    { from: "2027-01-01", to: "2027-12-31", label: "2027" },
  ]);
});

it("closes a period that starts before the current UTC month", () => {
  const now = new Date("2026-11-30T23:59:59Z");
  expect(isClosed({ from: "2026-10-01" }, now)).toBe(true);
  expect(isClosed({ from: "2026-11-01" }, now)).toBe(false);
  // A year that holds a closed day is closed.
  expect(isClosed({ from: "2026-01-01" }, now)).toBe(true);
});

it("keeps entries as exact decimal strings and refuses the rest", () => {
  expect(decimal(" 120 000.25 ")).toBe("120000.25");
  expect(decimal("0.1")).toBe("0.1");
  expect(decimal("12,5")).toBeNull();
  expect(decimal("1e3")).toBeNull();
  expect(decimal("")).toBeNull();
});

it("parses a spreadsheet block into rows of cells", () => {
  expect(parsePaste("1\t2\t3\r\n4\t5\t6\r\n")).toEqual([
    ["1", "2", "3"],
    ["4", "5", "6"],
  ]);
});

it("adds split values without rounding", () => {
  expect(sumOf(["0.1", "0.2"])).toBe("0.3");
  expect(sumOf(["100", "50.25"])).toBe("150.25");
  expect(sumOf(["9007199254740993", "1"])).toBe("9007199254740994");
  expect(sumOf([])).toBeNull();
});

it("measures the variance as actual minus budget", () => {
  expect(variance(120, "100")).toEqual({ amount: 20, percent: 0.2 });
  expect(variance(5, "0")).toEqual({ amount: 5, percent: null });
  expect(variance(null, "100")).toBeNull();
});
