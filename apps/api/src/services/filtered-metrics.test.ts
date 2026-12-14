import { describe, expect, it } from "vitest";
import { filteredMetrics } from "./filtered-metrics.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import { pageExportPeriods } from "./page-export-periods.js";
import { planPage, type PageAsk } from "./page-plan.js";

const M = "total_net_sales_excl_vat";
const DATE = "fct_orders_base__orders.order_created_date";
const RANGE = `${DATE} >= @2026-06-01, ${DATE} <= @2026-06-30`;
const PRIOR = `${DATE} >= @2025-06-01, ${DATE} <= @2025-06-30`;
const ONE = `m0: ${M} | where(${RANGE})`;
const explore = (measures: string) => `explore { measures { ${measures} } }`;
const read = (aql: string) =>
  Object.fromEntries(filteredMetrics(aql, undefined));
const filtered = { metric: M, fields: [DATE] };

describe("the filtered metrics of a query", () => {
  it("reads what the page planner writes for a tile and a trend with a comparison", () => {
    const at = {
      block: "0.0",
      priority: 0,
      dataset: "sales",
      input: undefined,
    };
    const ranges = [
      { start: "2026-06-01", end: "2026-06-30" },
      { start: "2025-06-01", end: "2025-06-30" },
    ];
    const tile = ranges.map((range, part): PageAsk => ({
      ...at,
      kind: "scalar",
      part: String(part),
      date: DATE,
      metric: M,
      range,
    }));
    const trend = ranges.map((range, part): PageAsk => ({
      ...at,
      kind: "own",
      part: String(part),
      aql: "",
      limit: 1000,
      page_size: 1000,
      series: { metric: M, date: DATE, range, grain: "day" },
    }));
    for (const asks of [tile, trend]) {
      const [query, ...rest] = planPage(asks, { ruled: () => false });
      expect(rest).toEqual([]);
      expect(query?.aql).toContain("| where(");
      expect(read(query?.aql ?? "")).toEqual({ m0: filtered, m1: filtered });
    }
  });

  it("reads what goals write, with a probe or a split", () => {
    const measures = `w0m0: ${M} | where(${RANGE}), w1m0: ${M} | where(${PRIOR})`;
    for (const aql of [
      explore(measures),
      explore(`through: max(${DATE}), ${measures}`),
      `explore { dimensions { member: orders.country } measures { ${measures} } filters { ${RANGE} } }`,
    ])
      expect(read(aql), aql).toEqual({ w0m0: filtered, w1m0: filtered });
  });

  it("names every field the conditions read", () => {
    expect(
      read(explore(`m0: ${M} | where(a.b >= @2026-06-01, c.d <= @2026-06-30)`)),
    ).toEqual({ m0: { metric: M, fields: ["a.b", "c.d"] } });
  });

  it("names every field the query's own filters read", () => {
    for (const filters of [
      "a.b >= @2026-06-01, c.d <= @2026-06-30",
      `(${DATE} >= @2025-06-01 and a.b <= @2025-06-30) or (c.d >= @2026-06-01 and ${DATE} <= @2026-06-30)`,
    ])
      expect(
        read(`explore { measures { ${ONE} } filters { ${filters} } }`),
      ).toEqual({ m0: { metric: M, fields: [DATE, "a.b", "c.d"] } });
  });

  it.each([
    ["the metric alone", `m0: ${M}`],
    ["a chained where", `${ONE} | where(${PRIOR})`],
    ["a where inside a where", `m0: ${M} | where(${M} | where(${RANGE}))`],
    ["a metric in the where", `m0: ${M} | where(${M} >= @2026-06-01)`],
    ["another condition", `m0: ${M} | where(${RANGE}, a.b is 'x')`],
    ["an or", `m0: ${M} | where(${RANGE.replace(",", " or")})`],
    ["an expression as a bound", `m0: ${M} | where(${RANGE} - 1)`],
    ["a relative date", `m0: ${M} | where(${DATE} matches @(last month))`],
    ["an expression", `m0: ${M} * 1 | where(${RANGE})`],
    ["parentheses", `m0: (${M}) | where(${RANGE})`],
    ["a model's measure", `m0: orders.${M} | where(${RANGE})`],
    ["a function", `m0: sum(orders.total) | where(${RANGE})`],
    ["another pipe", `${ONE} | of_all(orders)`],
    ["a block comment", `m0: ${M} /* a */ | where(${RANGE})`],
    ["a quoted name", `m0: "${M}" | where(${RANGE})`],
    ["an escaped name", `m0: total\\u005fsales | where(${RANGE})`],
    ["a quoted alias", `'m0': ${M} | where(${RANGE})`],
    ["another alias", `total: ${M} | where(${RANGE})`],
    ["an alias in upper case", `M0: ${M} | where(${RANGE})`],
    ["a letter that folds to k", `m0: Kpis | where(${RANGE})`],
    ["an alias used twice", `${ONE}, ${ONE}`],
    ["an alias read as the metric", `${ONE}, m1: m0 | where(${RANGE})`],
    ["an alias read before it", `m1: M0 | where(${RANGE}), ${ONE}`],
    [
      "the probe read as the metric",
      `through: max(${DATE}), m0: through | where(${RANGE})`,
    ],
    ["another measure beside it", `${ONE}, n: sum(orders.total)`],
    ["no space", `m0:${M} | where(${RANGE})`],
  ])("reads nothing from %s", (_, measures) => {
    expect(read(explore(measures))).toEqual({});
  });

  it.each([
    [
      "a measure of the query's own",
      `measure ${M} = sum(orders.total);\n${explore(ONE)}`,
    ],
    [
      "a name of the query's own",
      `const ${M} = sum(orders.total);\n${explore(ONE)}`,
    ],
    ["two explores", `${explore(ONE)};\n${explore(ONE)}`],
    ["a line comment after it", `${explore(ONE)} // a`],
    ["a newline after it", `${explore(ONE)}\n`],
    ["a directive before it", `limit: 5\n${explore(ONE)}`],
    ["a select", `orders | select(${ONE})`],
    [
      "the bucket read as the metric",
      `explore { dimensions { bucket: ${DATE} } measures { m0: bucket | where(${RANGE}) } }`,
    ],
    [
      "another dimension",
      `explore { dimensions { a: orders.a, b: orders.b } measures { ${ONE} } }`,
    ],
    [
      "a filter on anything else",
      `explore { measures { ${ONE} } filters { orders.a is 'x' } }`,
    ],
    [
      "a sort by the measure",
      `explore { measures { ${ONE} } sorts { m0 asc } }`,
    ],
    [
      "a second measures clause",
      `explore { measures { ${ONE} } measures { m1: sum(orders.total) } }`,
    ],
  ])("reads nothing from %s", (_, aql) => {
    expect(read(aql)).toEqual({});
  });

  const empty = { filters: [], conditions: [], sorts: [], dateDrills: [] };
  const country = { field: "a.country", operator: "is", values: ["DK"] };
  const pinned = `(${DATE} >= @2026-06-01 and ${DATE} <= @2026-06-30)`;

  it("adds the field of each filter a page writes and of an export's pinned periods", () => {
    const fields = (input: QueryTransforms) =>
      filteredMetrics(explore(ONE), input).get("m0")?.fields;
    expect(fields(empty)).toEqual([DATE]);
    const filters = [country, { ...country, field: "c.id", values: [true] }];
    expect(fields({ ...empty, filters })).toEqual([DATE, "a.country", "c.id"]);
    expect(
      fields({
        ...empty,
        filters,
        conditions: [
          { expr: pinned },
          { expr: `${pinned} or ${pinned}`.replaceAll(DATE, "d.day") },
        ],
      }),
    ).toEqual([DATE, "a.country", "c.id", "d.day"]);
  });

  it("reads the condition an export writes for its periods", async () => {
    const ref = { dataset: "sales", metric: M };
    const [scope] = await pageExportPeriods(
      {
        kind: "person",
        id: "reader",
        client_id: null,
        via: "api",
        roles: [],
        attributes: {},
      },
      {
        getMetric: () => Promise.resolve({ values: { date: "d.day" } }),
        getDataset: () => Promise.reject(new Error("No custom block")),
      },
      [{ blocks: [{ kpi_tiles: { metrics: [ref] } }] }],
      [
        { start: "2026-06-01", end: "2026-06-30" },
        { start: "2025-06-01", end: "2025-06-30" },
      ],
      [],
    );
    const conditions = [{ expr: scope?.condition ?? "" }];
    expect(
      filteredMetrics(explore(ONE), { ...empty, conditions }).get("m0"),
    ).toEqual({ metric: M, fields: [DATE, "d.day"] });
  });

  const filter = (each: object) => ({ filters: [{ ...country, ...each }] });
  const condition = (expr: string) => ({ conditions: [{ expr }] });
  it.each<[string, Partial<QueryTransforms>]>([
    ["is_null", filter({ operator: "is_null", values: [] })],
    ["is_not", filter({ operator: "is_not" })],
    ["an operator in another case", filter({ operator: "IS" })],
    ["a comparison", filter({ operator: "greater_than" })],
    ["no value", filter({ values: [] })],
    ["a modifier", filter({ modifier: "day" })],
    ["an aggregation", filter({ aggregation: "sum" })],
    ["a bare name", filter({ field: "country" })],
    ["an output", filter({ field: "m0" })],
    ["a longer path", filter({ field: "sales.a.country" })],
    ["a grain on the field", filter({ field: "a.day | year()" })],
    ["a quoted field", filter({ field: 'a."country"' })],
    ["a newline after the field", filter({ field: "a.country\n" })],
    [
      "a plain filter beside another",
      { filters: [country, { ...country, operator: "contains" }] },
    ],
    ["another condition", condition("a.b is 'x'")],
    ["a condition on a metric", condition(`${M} > 3`)],
    ["a period without parentheses", condition(pinned.slice(1, -1))],
    [
      "periods of two fields",
      condition(`${pinned} or ${pinned.replace(DATE, "a.b")}`),
    ],
    [
      "periods of two fields, each whole",
      condition(`${pinned} or ${pinned.replaceAll(DATE, "a.b")}`),
    ],
    ["periods joined by and", condition(`${pinned} and ${pinned}`)],
    ["text after the period", condition(`${pinned} or ${M} > 3`)],
    ["a sort", { sorts: [{ field: "m0", direction: "asc" }] }],
    ["a date drill", { dateDrills: [{ field: "a.b", grain: "year" }] }],
    ["input this does not know", { pivots: [{}] } as object],
  ])("reads nothing beside input that holds %s", (_, input) => {
    expect(filteredMetrics(explore(ONE), { ...empty, ...input }).size).toBe(0);
  });

  it("reads 256 KB of hostile text in one pass", () => {
    const size = 256 * 1024;
    const many = Array.from(
      { length: Math.floor(size / (ONE.length + 8)) },
      (_, at) => ONE.replace("m0", `m${String(at)}`),
    ).join(", ");
    for (const aql of [
      explore(many),
      `explore { measures { ${many}, `,
      `explore { measures { m0: ${"a".repeat(size)}`,
      `explore { measures { m${"0".repeat(size)}`,
      `explore { measures { m0: ${M} | where(${"a.".repeat(size / 2)}`,
      `explore { measures { ${ONE} } filters { ${`(${RANGE.replace(",", " and")}) or `.repeat(size / 128)}`,
      " ".repeat(size),
    ]) {
      const from = performance.now();
      filteredMetrics(aql, undefined);
      expect(performance.now() - from).toBeLessThan(1000);
    }
    expect(filteredMetrics(explore(many), undefined).size).toBeGreaterThan(
      1000,
    );
    for (const expr of [
      `(${"a".repeat(100_000)}`,
      `${`${pinned} or `.repeat(1000)}x`,
    ]) {
      const from = performance.now();
      filteredMetrics(explore(ONE), { ...empty, conditions: [{ expr }] });
      expect(performance.now() - from).toBeLessThan(1000);
    }
  });
});
