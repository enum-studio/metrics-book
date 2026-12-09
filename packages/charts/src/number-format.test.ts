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
