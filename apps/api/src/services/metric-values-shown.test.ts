import { describe, expect, it } from "vitest";
import { aqlLiteral } from "@metrics-book/charts/page-queries";
import { memberFilter, valuesAql } from "./metric-values-data.js";
import { ruledRows, ruledViewAql } from "./metric-values-ruled.js";
import LITERALS from "../../test/aql-literals.json" with { type: "json" };

const DATE = "orders.order_date";
const COUNTRY = "orders.country";
const view = {
  metric: "net",
  date: DATE,
  field: COUNTRY,
  grain: "month",
  start: "2026-08-01",
  end: "2026-09-30",
} as const;
const lastYear = { shift: "-1 year", rowShift: "-1 year" };

describe("the query a values answer shows", () => {
  it("writes a member as the AQL literal of its type", () => {
    expect(memberFilter(COUNTRY, "DK")).toBe(`${COUNTRY} == 'DK'`);
    expect(memberFilter(COUNTRY, 3)).toBe(`${COUNTRY} == 3`);
    expect(memberFilter(COUNTRY, false)).toBe(`${COUNTRY} == false`);
    expect(memberFilter(COUNTRY, null)).toBe(`${COUNTRY} is null`);
  });

  it("writes exactly the pinned literal AML's tokenizer reads back as the value", () => {
    // apps/cli/tests/semantic_rules/test_aql_literals.py reads each literal with
    // AML's tokenizer: one string token, its escapes reading back as the value.
    for (const { value, literal } of LITERALS)
      expect(aqlLiteral(value), JSON.stringify(value)).toBe(literal);
    const held = LITERALS.map(({ value }) => value).join("");
    for (const character of ["\\", "'", "$", "\n", "\r", "\t"])
      expect(held).toContain(character);
  });

  it.each([
    ["ESC [201~, which ends a bracketed paste", "x\u001b[201~; echo pasted\n"],
    ["Ctrl-C", "stop\u0003"],
    ["NUL", "a\u0000b"],
    ["a vertical tab", "a\u000bb"],
    ["DEL", "a\u007fb"],
    ["a C1 control (CSI)", "a\u009b201~"],
  ])("withholds a member holding %s from the shown query", (_, value) => {
    expect(aqlLiteral(value)).toBeNull();
    expect(memberFilter(COUNTRY, value)).toBeNull();
  });

  it("writes a newline, a return and a tab as escapes, never as themselves", () => {
    const written = aqlLiteral("a\nb\rc\td") ?? "";
    expect(written).toBe(String.raw`'a\nb\rc\td'`);
    expect(/[\u0000-\u001f\u007f-\u009f]/u.test(written)).toBe(false);
  });

  it("filters the one values query by the picked member, beside its dates", () => {
    const filter = memberFilter(COUNTRY, "DK");
    const shown = valuesAql({ ...view, ...lastYear, filter });
    expect(shown).toContain(
      `filters { ${DATE} >= @2026-08-01, ${DATE} <= @2026-09-30, ${COUNTRY} == 'DK' }`,
    );
    // Without a member it is the query the service sends.
    expect(valuesAql({ ...view, ...lastYear })).toBe(
      valuesAql({ ...view, ...lastYear, filter: null }),
    );
    expect(valuesAql({ ...view, shift: null, rowShift: null })).not.toContain(
      "== 'DK'",
    );
  });

  it("shows under row rules the plain query ruledRows asks first, member and all", async () => {
    const asked: string[] = [];
    await ruledRows({
      ...view,
      ask: (aql) => {
        asked.push(aql);
        return Promise.resolve({ fields: [], records: [] });
      },
      weekStart: 1,
      buckets: ["2026-08-01", "2026-09-01"],
      dateOf: () => null,
      shifted: null,
      rowShifted: null,
      periodTotals: true,
    });
    expect(ruledViewAql(view)).toBe(asked[0]);
    const shown = ruledViewAql({
      ...view,
      filter: memberFilter(COUNTRY, "DK"),
    });
    expect(shown).toBe(
      `explore { dimensions { period: ${DATE} | month(), member: ${COUNTRY} } measures { value: net } filters { ${DATE} >= @2026-08-01, ${DATE} <= @2026-09-30, ${COUNTRY} == 'DK' } sorts { period asc } }`,
    );
    for (const aql of [shown, ruledViewAql({ ...view, field: null })]) {
      expect(aql).not.toContain("of_all");
      expect(aql).not.toContain("relative_period");
    }
  });

  it("shows a plain query under row rules when the range holds no data", () => {
    // The service asks nothing then; the shown query still runs for the reader.
    const empty = ruledViewAql({
      ...view,
      start: "2026-10-01",
      end: "2026-09-30",
    });
    expect(empty).toContain(`${DATE} >= @2026-10-01, ${DATE} <= @2026-09-30`);
    expect(empty).not.toContain("of_all");
  });
});
