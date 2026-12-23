import { describe, expect, it } from "vitest";
import {
  oneValueCondition,
  withOneValueConditions,
} from "./one-value-filter.js";
import { queryTransforms, type QueryTransforms } from "./query-input.js";

const text = (field: string) =>
  field === "partners.team" || field === "partners.manager";
const input = (
  filters: unknown[],
  conditions: string[] = [],
): QueryTransforms => ({
  filters: filters as QueryTransforms["filters"],
  conditions: conditions.map((expr) => ({ expr })),
  sorts: [{ field: "partners.team", direction: "asc" }],
  dateDrills: [],
});
const is = (field: string, ...values: (string | boolean)[]) => ({
  field,
  operator: "is",
  values,
});

describe("one value on a text field", () => {
  it("becomes a condition after the caller's own, and the rest stays", () => {
    const asked = input(
      [
        is("partners.team", "North"),
        is("partners.day", "2026-12-01"),
        is("partners.manager", "A. Smith"),
      ],
      ["orders.amount > 1"],
    );
    const before = structuredClone(asked);
    expect(withOneValueConditions(asked, text)).toEqual({
      ...asked,
      filters: [is("partners.day", "2026-12-01")],
      conditions: [
        { expr: "orders.amount > 1" },
        { expr: "partners.team == 'North'" },
        { expr: "partners.manager == 'A. Smith'" },
      ],
    });
    // Every check after this one still reads what was asked.
    expect(asked).toEqual(before);
  });

  it("leaves every other filter as it was asked", () => {
    for (const filter of [
      is("partners.team", "North", "South"),
      is("partners.team"),
      is("partners.team", true),
      is("partners.other", "North"),
      is("team", "North"),
      { ...is("partners.team", "North"), operator: "is_not" },
      { ...is("partners.team", "North"), operator: "contains" },
      { ...is("partners.team", "North"), modifier: "month" },
      { ...is("partners.team", "North"), aggregation: "max" },
      { or: [{ filters: [is("partners.team", "North")] }] },
    ]) {
      const asked = input([filter]);
      expect(withOneValueConditions(asked, text)).toBe(asked);
    }
    expect(withOneValueConditions(undefined, text)).toBeUndefined();
  });

  it("keeps a filter whose condition the gate would refuse", () => {
    const long = input([is("partners.team", "x".repeat(4100))]);
    expect(withOneValueConditions(long, text)).toBe(long);
    const full = input(
      [is("partners.team", "North")],
      Array.from({ length: 100 }, () => "orders.amount > 1"),
    );
    expect(withOneValueConditions(full, text)).toBe(full);
  });
});

describe("a value stays a value", () => {
  it.each([
    "' or 1 == 1 or partners.team == '",
    "\\' or true or '",
    "\\",
    "North\\",
    "${secret}",
    "$",
    "a\tb",
    "O'Brien (UK) // --",
    "/* x */ # y",
    "@(today)",
    "today",
    "Å 東京",
    "",
  ])("%j is one literal that reads back as itself", (value) => {
    const sent = withOneValueConditions(
      input([is("partners.team", value)]),
      text,
    );
    expect(sent?.filters).toEqual([]);
    const expr = sent?.conditions[0]?.expr ?? "";
    expect(oneValueCondition(expr)).toEqual({ field: "partners.team", value });
    // No quote or dollar inside the literal without its escape, no line end.
    expect(expr).toMatch(/^partners\.team == '(?:[^'\\$\n\r\t]|\\.)*'$/u);
  });

  it("a value no literal can hold stays a filter", () => {
    for (const value of ["a\u0000b", "a\u001b[201~", "a\u2028b", "a\u2029b"]) {
      const asked = input([is("partners.team", value)]);
      expect(withOneValueConditions(asked, text)).toBe(asked);
    }
  });

  it("a name the gate would read as a call stays a filter", () => {
    for (const value of [
      "Open space (large)",
      "The Space (Dubai)",
      "repeat (x)",
      "lpad(",
    ]) {
      const asked = input([is("partners.team", value)]);
      expect(withOneValueConditions(asked, text), value).toBe(asked);
    }
    // The word alone is no call.
    expect(
      withOneValueConditions(input([is("partners.team", "Open space")]), text)
        ?.filters,
    ).toEqual([]);
  });

  it("half of a pair and a line end stay a filter, which may hold them", () => {
    for (const value of ["a\ud800", "a\nb", "a\r\nb", "a\rb", "a\n"]) {
      const asked = input([is("partners.team", value)]);
      expect(withOneValueConditions(asked, text)).toBe(asked);
    }
  });

  it("what it writes is an input the gate takes, and it changes nothing twice", () => {
    const sent = withOneValueConditions(
      input([is("partners.team", "O'Brien \\ ${x}")]),
      text,
    );
    expect(queryTransforms.parse(sent)).toEqual(sent);
    expect(withOneValueConditions(sent, text)).toBe(sent);
  });

  it("a field that is not plainly named stays a filter", () => {
    for (const field of [
      "partners.team or true",
      "partners.team | upper()",
      "Partners.team",
      "partners.team.x",
      "partners.team\n",
    ]) {
      const asked = input([is(field, "North")]);
      expect(withOneValueConditions(asked, () => true)).toBe(asked);
    }
  });

  it("only a condition written here is read back", () => {
    for (const expr of [
      "partners.team == 'North' or true",
      "partners.team == 'a' or partners.team == 'b'",
      "partners.team  == 'North'",
      "partners.team == 'a\\b'",
      "partners.team == '$x'",
      "partners.team != 'North'",
      "partners.team == North",
      "partners.team == 'North'\n",
      "",
    ])
      expect(oneValueCondition(expr), expr).toBeUndefined();
  });
});
