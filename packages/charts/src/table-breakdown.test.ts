import { describe, expect, it } from "vitest";
import {
  offeredOpenRows,
  openRowsOf,
  openRowsPlace,
  partsText,
  rowIsOpen,
  tableBreakdown,
  tableBreakdownQueries,
  tablePartsGaps,
  tablePartsNotes,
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

describe("what a table says of a row's parts", () => {
  const several = { by: sub, kind: "several" } as const;
  const tags: Record<string, string[]> = {
    net_sales: ["rollup:sum"],
    orders: ["rollup:distinct"],
    rating: ["rollup:average"],
    margin: ["unit:money"],
  };
  const tagsOf = (name: string) => tags[name] ?? [];
  const columns = (...names: string[]) => ({
    columns: names.map((metric) => ({ metric, dataset: "sales" })),
  });
  const gaps = (
    row: unknown,
    parts: unknown[],
    column = "net_sales",
    level: typeof several | typeof breakdown = breakdown,
  ) =>
    tablePartsGaps(
      columns(column),
      level,
      { [column]: row },
      parts.map((value) => ({ [column]: value })),
      tagsOf,
    );

  it.each([
    ["whole numbers that add up", 9870, [8000, 1870], undefined],
    ["a part without a number", 5, [5, null], undefined],
    ["a difference", 9870, [8000, 558], 8558],
    ["decimals as their digits", "8558.10", ["8000.01", "558.00"], "8558.01"],
    ["what adding floating points loses", 0.3, [0.1, 0.2], undefined],
    ["amounts that cancel out", 1e-9, [1e6, -1e6], undefined],
    ["a number and no part", 8, [], 0],
    ["no number and no part", null, [], undefined],
  ])("checks a sum: %s", (_, row, parts, sum) => {
    expect(gaps(row, parts)).toEqual(
      sum === undefined ? [] : [{ column: "net_sales", sum }],
    );
  });

  it("checks no rate, no overlap and no level with several values", () => {
    expect(gaps(4, [5, 5], "rating")).toEqual([]);
    expect(gaps(4, [3, 3], "orders")).toEqual([]);
    // Every order is in one part, so none at all is a miss.
    expect(gaps(4, [], "orders")).toEqual([{ column: "orders", sum: 0 }]);
    expect(gaps(4, [5, 5], "net_sales", several)).toEqual([]);
  });

  it("names the columns that overlap and the ones it cannot check", () => {
    const inputs = columns("net_sales", "orders", "rating", "margin");
    const row = { net_sales: 2, orders: 2, rating: 4, margin: 1 };
    const notes = (level: typeof several | typeof breakdown, parts: number) =>
      tablePartsNotes(inputs, level, row, Array(parts).fill(row), tagsOf);
    expect(notes(breakdown, 2)).toEqual([
      { kind: "overlap", columns: ["orders"] },
      { kind: "unchecked", columns: ["margin"] },
    ]);
    expect(notes(breakdown, 1)).toEqual([
      { kind: "unchecked", columns: ["margin"] },
    ]);
    expect(notes(breakdown, 0)).toEqual([]);
    expect(notes(several, 2)).toEqual([{ kind: "overlap", columns: null }]);
    expect(notes(several, 1)).toEqual([]);
  });
});

describe("the open rows in an address", () => {
  const prefix = "table.0.1.";
  it("are those named, or every row but those", () => {
    const some = openRowsOf(prefix, { "table.0.1.open": ["DK", ""] });
    expect(some).toEqual({ all: false, named: ["DK"] });
    expect([rowIsOpen(some, "DK"), rowIsOpen(some, "SE")]).toEqual([
      true,
      false,
    ]);
    const all = openRowsOf(prefix, {
      "table.0.1.openall": ["1"],
      "table.0.1.closed": "DK",
      "table.0.1.open": "SE",
    });
    expect([rowIsOpen(all, "DK"), rowIsOpen(all, "SE")]).toEqual([false, true]);
    expect(openRowsOf(prefix, { "table.0.2.open": "DK" }).named).toEqual([]);
  });

  it("go to an export for the tables that fold out, and no other key does", () => {
    const search = {
      "table.0.1.open": "DK",
      "table.0.0.open": "SE",
      "table.4.4.openall": 1,
      "table.0.1.search": "a",
      country: ["DK"],
    };
    expect(openRowsPlace("table.0.1.search")).toBeUndefined();
    expect(
      offeredOpenRows([{ blocks: [{ table: {} }, { table: inputs }] }], search),
    ).toEqual({ "table.0.1.open": ["DK"] });
  });

  it("go to an export as the screen reads them, at most as many as a filter holds", () => {
    const offered = (search: Record<string, unknown>) =>
      offeredOpenRows([{ blocks: [{ table: inputs }] }], search);
    expect(offered({ "table.0.0.openall": "true" })).toEqual({});
    expect(
      offered({
        "table.0.0.openall": 1,
        "table.0.0.open": "SE",
        "table.0.0.closed": ["DK"],
      }),
    ).toEqual({ "table.0.0.openall": ["1"], "table.0.0.closed": ["DK"] });
    const many = Array.from({ length: 120 }, (_, index) => `k${String(index)}`);
    expect(offered({ "table.0.0.open": many })).toEqual({
      "table.0.0.open": many.slice(20),
    });
    expect(
      offered({ "table.0.0.openall": 1, "table.0.0.closed": many }),
    ).toMatchObject({ "table.0.0.closed": many });
  });
});

it("speaks of the period only where the table's rows follow it", () => {
  expect(partsText.none("city", false)).toBe(
    "No parts by city in this period.",
  );
  expect(partsText.none("city", true)).toBe(
    "No parts by city across all dates.",
  );
  expect(partsText.cut("city", false)).toBe(
    "There are too many parts by city to read at once. Narrow the period or a filter.",
  );
  expect(partsText.cut("city", true)).toBe(
    "There are too many parts by city to read at once. Narrow a filter.",
  );
});

it("says in a file which parts it leaves out, and nothing where it leaves out none", () => {
  const left = (closed: number, shown: number, missing: number) =>
    partsText.left("city", { closed, shown, missing });
  expect(left(0, 3, 0)).toBeUndefined();
  expect(left(3, 3, 0)).toBe("Parts by city are not shown.");
  expect(left(1, 3, 2)).toBe(
    "Parts by city are not shown for 1 of 3 rows. 2 open rows are not among the rows shown.",
  );
});
