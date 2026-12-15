import { expect, it } from "vitest";
import { sumOf } from "./model";
import {
  daysOf,
  decimal,
  entryOf,
  foldsOf,
  isClosed,
  parsePaste,
  periodsOf,
  runsOf,
  shareOf,
  turned,
  typedValue,
  variance,
} from "./periods";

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

it("lists a month's days, each a period of one day", () => {
  const days = daysOf(2028, 2);
  expect(days).toHaveLength(29);
  expect(days[28]).toEqual({
    grain: "day",
    from: "2028-02-29",
    to: "2028-02-29",
    label: "Tue 29 Feb",
  });
});

it("shares an amount exactly, the last part taking what does not divide", () => {
  expect(shareOf("900000", 30, 2)).toEqual(
    Array.from({ length: 30 }, () => "30000"),
  );
  expect(shareOf("100", 3, 2)).toEqual(["33.33", "33.33", "33.34"]);
  // Zeros a file wrote after the amount add no decimals to its parts.
  expect(shareOf("100.0000", 3, 2)).toEqual(["33.33", "33.33", "33.34"]);
  expect(shareOf("-100", 3, 2)).toEqual(["-33.33", "-33.33", "-33.34"]);
  expect(shareOf("1", 31, 0)[30]).toBe("1");
  for (const amount of ["900001.01", "0.05", "12345678901234567890.1234"])
    expect(Number(sumOf(shareOf(amount, 31, 2)))).toBe(Number(amount));
  expect(sumOf(shareOf("12345678901234567890.1234", 31, 2))).toBe(
    "12345678901234567890.1234",
  );
});

it("names days as runs", () => {
  const days = daysOf(2027, 6);
  expect(
    runsOf(
      days,
      new Set(["2027-06-01", "2027-06-02", "2027-06-03", "2027-06-20"]),
    ),
  ).toBe("1 Jun to 3 Jun, 20 Jun");
  expect(runsOf(days, new Set())).toBe("");
});

it("turns a pasted block over, filling a short row with blanks", () => {
  expect(turned([["1", "2"], ["3"]])).toEqual([
    ["1", "3"],
    ["2", ""],
  ]);
});

it("turns a percentage between what is typed and what is stored, exactly", () => {
  for (const [stored, typed] of [
    ["0.62", "62"],
    ["0.625", "62.5"],
    ["0.0725", "7.25"],
    ["0.005", "0.5"],
    ["1", "100"],
    ["12.5", "1250"],
    ["-0.03", "-3"],
    ["0", "0"],
  ] as const) {
    expect(entryOf(stored, true)).toBe(typed);
    expect(typedValue(typed, true)).toBe(stored);
  }
  expect(typedValue("62.50 %", true)).toBe("0.625");
  expect(typedValue("abc", true)).toBeNull();
  expect(typedValue("", true)).toBeNull();
  expect(typedValue("62%", false)).toBeNull();
  expect(entryOf("1000.50", false)).toBe("1000.50");
});

it("folds a year's months by quarter and a month's days by week", () => {
  expect(
    foldsOf(periodsOf(2027, "month")).map(({ columns }) => columns),
  ).toEqual([
    [0, 1, 2],
    [3, 4, 5],
    [6, 7, 8],
    [9, 10, 11],
  ]);
  // June 2027 begins on a Tuesday.
  const weeks = foldsOf(daysOf(2027, 6));
  expect(weeks.map(({ label }) => label)).toEqual([
    "1 Jun to 6 Jun",
    "7 Jun to 13 Jun",
    "14 Jun to 20 Jun",
    "21 Jun to 27 Jun",
    "28 Jun to 30 Jun",
  ]);
  expect(weeks.flatMap(({ columns }) => columns)).toHaveLength(30);
});
