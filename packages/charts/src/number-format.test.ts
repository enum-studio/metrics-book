import { describe, expect, it } from "vitest";
import cases from "./number-format-cases.json" with { type: "json" };
import {
  DEFAULT_NUMBER_BRAND,
  formatDifference,
  formatStatus,
  formatValue,
} from "./index.js";
import { formatProblem } from "./number-format.js";

type Case = {
  format: string;
  sections?: number;
  problem?: string;
  section?: number;
  values?: {
    value: string | number | null;
    text?: string;
    status?: string | null;
    throws?: boolean;
  }[];
};

// The same file is read by apps/cli/tests/semantic_rules/test_number_format.py.
describe.each(cases as Case[])("the format $format", (each) => {
  it("parses as mb check reads it", () => {
    expect(formatProblem(each.format)).toEqual(
      each.problem === undefined
        ? null
        : { problem: each.problem, section: each.section },
    );
  });

  it.each(each.values ?? [])("renders $value", (entry) => {
    const value =
      typeof entry.value === "number" ? String(entry.value) : entry.value;
    if (entry.throws === true) {
      expect(() =>
        formatValue(value, each.format, DEFAULT_NUMBER_BRAND),
      ).toThrow("A metric value is not decimal text");
      return;
    }
    expect(formatValue(value, each.format, DEFAULT_NUMBER_BRAND)).toBe(
      entry.text,
    );
    expect(formatStatus(value, each.format)).toBe(entry.status ?? null);
  });
});

it("renders a format no renderer reads as a plain number, never a label", () => {
  expect(
    formatValue("2", '[>=2][status:danger]"At risk"', DEFAULT_NUMBER_BRAND),
  ).toBe("2");
  expect(formatStatus("2", '[>=2][status:danger]"At risk"')).toBeNull();
});

it("keeps a label whole in compact notation", () => {
  expect(
    formatValue(2, '[>=2]"At risk";"Healthy"', {
      ...DEFAULT_NUMBER_BRAND,
      notation: "compact",
    }),
  ).toBe("At risk");
});

it("writes a difference through the first plain number section, never a label", () => {
  const difference = (value: number, format: string | null) =>
    formatDifference(value, format, DEFAULT_NUMBER_BRAND);
  expect(difference(1, '[>=2]"At risk";[>=1]"Watch";"Healthy"')).toBe("1");
  expect(difference(1, "[<0][status:worse]0.0;[status:better]0.0")).toBe("1.0");
  expect(difference(-5, "#,##0;(#,##0)")).toBe("-5");
  expect(difference(1234, '"say";#,##0')).toBe("1,234");
  expect(difference(2.5, "[$€]#,##0.00")).toBe("€2.50");
  expect(difference(2.5, "[Red]0")).toBe("2.5");
  expect(difference(2.5, null)).toBe("2.5");
});

it("writes a signed difference with one sign, the format's or the caller's", () => {
  const difference = (
    value: number,
    format: string,
    signDisplay?: "never" | "exceptZero",
  ) =>
    formatDifference(
      value,
      format,
      signDisplay === undefined
        ? DEFAULT_NUMBER_BRAND
        : { ...DEFAULT_NUMBER_BRAND, signDisplay },
    );
  const signed = "+0.0%;-0.0%;0.0%";
  expect(difference(0.05, signed)).toBe("+5.0%");
  expect(difference(-0.05, signed)).toBe("-5.0%");
  expect(difference(0, signed)).toBe("0.0%");
  // Beside an arrow the caller owns the sign: the format writes none.
  expect(difference(-0.05, signed, "never")).toBe("5.0%");
  expect(difference(-5, "+#,##0", "never")).toBe("5");
  expect(difference(-5, "0;-0", "never")).toBe("5");
  expect(difference(-5, "+#,##0", "exceptZero")).toBe("-5");
  expect(difference(5, "-#,##0", "exceptZero")).toBe("+5");
});

const ADJACENT_SIGNS = /[+-]{2}|[+-]\s*[+-]/;

it("never writes two signs together, for any shared format and value", () => {
  const formats = (cases as Case[])
    .filter((each) => each.problem === undefined)
    .map((each) => each.format);
  const shown: string[] = [];
  for (const format of formats)
    for (const value of [-5, -0.05, 0, 0.05, 5])
      for (const options of [
        DEFAULT_NUMBER_BRAND,
        { ...DEFAULT_NUMBER_BRAND, notation: "compact" as const },
        { ...DEFAULT_NUMBER_BRAND, signDisplay: "never" as const },
        { ...DEFAULT_NUMBER_BRAND, signDisplay: "exceptZero" as const },
      ])
        shown.push(
          formatValue(value, format, options),
          formatValue(String(value), format, options),
          formatDifference(value, format, options),
        );
  expect(shown.filter((text) => ADJACENT_SIGNS.test(text))).toEqual([]);
});
