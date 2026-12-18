import { describe, expect, it } from "vitest";
import {
  tableBreakdown,
  tableBreakdownQueries,
  tablePartsWhole,
} from "./table-breakdown.js";

const category = "products.category";
const sub = "products.sub_category";
const inputs = {
  rows: category,
  breakdown: { by: sub, kind: "one" },
  columns: [
    { metric: "net_sales", dataset: "sales", change: "percent" },
    { metric: "orders", dataset: "sales" },
  ],
};
const breakdown = { by: sub, kind: "one" } as const;
const table = { dataset: "sales", key: category, date: "dates.day" };
const range = { start: "2026-10-01", end: "2026-10-31" };
const comparison = { start: "2025-10-01", end: "2025-10-31" };

it.each([
  [{ breakdown: { by: sub, kind: "several" } }, { by: sub, kind: "several" }],
  [{ breakdown: { by: sub, kind: "many" } }, undefined],
  // The page file's own form, which `mb build` has not read yet.
  [{ breakdown: sub }, undefined],
  [{}, undefined],
])("reads the breakdown of %j", (written, read) => {
  expect(tableBreakdown(written)).toEqual(read);
});

describe("the queries of a table's parts", () => {
  it("read every metric by row and part, and the changing ones a period back, in no order", () => {
    for (const anonymous of [true, false]) {
      const queries = tableBreakdownQueries(inputs, breakdown, table, {
        anonymous,
        range,
        comparison,
      });
      expect(queries.map(({ part, metrics }) => [part, metrics])).toEqual([
        ["table_breakdown", ["net_sales", "orders"]],
        ["table_breakdown_comparison", ["net_sales"]],
      ]);
      for (const { aql, limit } of queries) {
        expect(aql).toContain(category);
        expect(aql).toContain(sub);
        expect(aql).not.toContain("sorts");
        expect(limit).toBe(anonymous ? 2_001 : 50_000);
      }
      expect(queries[0]?.aql).toContain("@2026-10-01");
      expect(queries[1]?.aql).toContain("@2025-10-01");
    }
  });

  it("leave the comparison out without a period to compare, and everything without a metric", () => {
    const options = { anonymous: false, range, comparison: null };
    expect(
      tableBreakdownQueries(inputs, breakdown, table, options).map(
        ({ part }) => part,
      ),
    ).toEqual(["table_breakdown"]);
    expect(
      tableBreakdownQueries(
        { ...inputs, columns: [] },
        breakdown,
        table,
        options,
      ),
    ).toEqual([]);
  });
});

describe("the answers of a table's parts", () => {
  const read = (answer = {}, rows = 2) => ({
    limit: 3,
    rows: Array.from({ length: rows }, () => ({})),
    fields: [
      { name: category, alias: "category" },
      { name: sub, alias: "sub_category" },
    ],
    answer: { total_rows: rows, ...answer },
  });
  const masked = (field: string, mask: string) => ({
    masked_fields: [{ field, mask }],
  });
  const whole = (...reads: ReturnType<typeof read>[]) =>
    tablePartsWhole(inputs, breakdown, category, reads);

  it("are shown whole, and not at all when one of them was cut", () => {
    expect(whole(read(), read())).toBe(true);
    expect(whole(read({}, 3))).toBe(false);
    expect(whole(read(), read({}, 3))).toBe(false);
    // One page of an answer that has more.
    expect(whole(read({ total_rows: 5 }))).toBe(false);
  });

  it("are refused under a row key a mask merges, and kept under a hashed one", () => {
    expect(whole(read(masked("category", "sha256")))).toBe(true);
    expect(() => whole(read(masked("category", "last4")))).toThrow();
    // Two answers are matched on the part too.
    const part = read(masked("sub_category", "last4"));
    expect(() => whole(part, part)).toThrow();
  });

  it("are refused when a metric was not grouped", () => {
    const warnings = [
      { code: "breakdown_not_applied", metric: "net_sales", field: sub },
    ];
    expect(() => whole(read({ warnings }))).toThrow("cannot group net_sales");
  });
});
