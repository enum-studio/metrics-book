import {
  aqlLiteral,
  breakdownAql,
  figureAql,
  scalarAql,
  scalarsAql,
  seriesAql,
  tableColumnsQuery,
  tableQuery,
  tableTotalQuery,
} from "@metrics-book/charts/page-queries";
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

  const WEB = "a.channel";
  const where = (...values: (string | number | boolean)[]) => [
    { field: WEB, label: "", values },
  ];
  const web = figureAql({ metric: M, where: where("web") });
  const june = { start: "2026-06-01", end: "2026-06-30" };
  const limited = { metric: M, fields: [WEB, DATE] };
  const undated = { metric: M, fields: [WEB] };

  it("reads what each page block writes for a limited figure, beside whole ones", () => {
    const at = {
      block: "0.0",
      priority: 0,
      dataset: "sales",
      input: undefined,
    };
    const year = { start: "2025-06-01", end: "2025-06-30" };
    const planned = (asks: PageAsk[]) => {
      const [query, ...rest] = planPage(asks, { ruled: () => false });
      expect(rest).toEqual([]);
      return query?.aql ?? "";
    };
    // Beside the whole metric, each over both periods.
    const tiles = planned(
      [M, web].flatMap((metric) =>
        [june, year].map((range, part): PageAsk => ({
          ...at,
          kind: "scalar",
          part: `${metric}${String(part)}`,
          date: DATE,
          metric,
          range,
        })),
      ),
    );
    expect(read(tiles)).toEqual({
      m0: filtered,
      m1: filtered,
      m2: limited,
      m3: limited,
    });
    const trend = planned(
      [june, year].map((range, part): PageAsk => ({
        ...at,
        kind: "own",
        part: String(part),
        aql: "",
        limit: 1000,
        page_size: 1000,
        series: { metric: web, date: DATE, range, grain: "day" },
      })),
    );
    expect(read(trend)).toEqual({ m0: limited, m1: limited });
    expect(read(scalarAql(web, DATE, june))).toEqual({ value: limited });
    expect(read(seriesAql(web, DATE, june, "week"))).toEqual({
      value: limited,
    });
    expect(read(scalarsAql([M, web], DATE, june))).toEqual({
      value_1: limited,
    });
    const tile = { metric: M, where: where("web", "it's") };
    const group = { dataset: "sales", date: DATE, by: "a.country" };
    expect(
      read(breakdownAql({ ...group, tiles: [{ index: 2, ...tile }] }, june)),
    ).toEqual({ value_2: limited });
  });

  it("reads what a table and its Total row write", () => {
    const schema = {
      dimensions: [{ name: "region" }],
      models: [
        {
          name: "a",
          fields: [{ name: "country" }, { name: "id", primary_key: true }],
        },
      ],
    };
    const table = (
      inputs: object,
      {
        anonymous = false,
        date = DATE,
      }: { anonymous?: boolean; date?: string | null } = {},
    ) =>
      tableQuery(
        {
          rows: "a.country",
          columns: [
            { dataset: "sales", metric: M },
            { dataset: "sales", metric: M, label: "Web", where: where("web") },
          ],
          ...inputs,
        },
        schema,
        { entity: false, anonymous, date, range: june },
      )?.aql ?? "";
    const alias = `${M}_channel_web`;
    for (const aql of [
      table({}),
      table({ label: "a.name" }),
      table({ rows: "region" }),
      table({ link: "countries/[country]" }),
      table({ label: "a.name" }, { anonymous: true }),
      table({ segments: { "a.tier": { label: "Tier" } } }),
    ])
      expect(read(aql), aql).toEqual({ [alias]: limited });
    expect(table({ segments: { "a.tier": {} } })).toContain("page_segment_");
    for (const anonymous of [false, true])
      expect(read(table({}, { anonymous, date: null }))).toEqual({
        [alias]: undated,
      });
    for (const anonymous of [false, true]) {
      const options = { anonymous, range: june };
      for (const [date, expected] of [
        [DATE, limited],
        [null, undated],
      ] as const) {
        const { aql } = tableColumnsQuery("a.id", [web, M], {
          ...options,
          date,
        });
        expect(read(aql), aql).toEqual({ [alias]: expected });
        const total = tableTotalQuery([M, web], { date, range: june });
        expect(read(total.aql)).toEqual({ [alias]: expected });
      }
    }
    // The table page-markdown.ts writes names its columns by their place.
    const columns = `dimensions { column_0: a.country, record_key: a.id, row_label: a.name } measures { column_1: ${M}, column_2: ${web} }`;
    for (const [rest, expected] of [
      [` filters { ${RANGE} }`, limited],
      [` filters { ${RANGE} } sorts { column_2 desc }`, limited],
      [" ", undated],
      ["  sorts { column_0 asc }", undated],
    ] as const)
      expect(read(`explore { ${columns}${rest} }`), rest).toEqual({
        column_2: expected,
      });
  });

  it("reads each value figureAql writes and every field it limits", () => {
    for (const value of [
      "",
      "it's \\ $5 ${x}\n\r\t",
      `', m9: ${M} | where(x.y == 'z') }`,
      "a } filters { x.y == 1",
      "\ud800",
      true,
      false,
      0,
      -7,
      10.25,
      -0.5,
      1e20,
    ]) {
      expect(aqlLiteral(value)).not.toBeNull();
      for (const values of [[value], [value, "b"], ["b", value, 3]]) {
        const figure = figureAql({ metric: M, where: where(...values) });
        expect(read(scalarAql(figure, DATE, june)), figure).toEqual({
          value: limited,
        });
      }
    }
    // anfra would end the literal at a quote before one of these.
    for (const value of ["x' \u2028", "\u2029"])
      expect(aqlLiteral(value)).toBeNull();
    const both = figureAql({
      metric: M,
      where: [
        ...where("x", "c.d == 1"),
        { field: "b.c", label: "", values: [1] },
      ],
    });
    const fields = [WEB, "b.c", DATE];
    expect(read(scalarAql(both, DATE, june))).toEqual({
      value: { metric: M, fields },
    });
    expect(read(explore(`m0: ${both} | where(${RANGE})`))).toEqual({
      m0: { metric: M, fields },
    });
  });

  it.each([
    ["a number with an exponent", "a.b == 1e+21"],
    ["a zero before a number", "a.b == 01"],
    ["a negative zero", "a.b == -0"],
    ["a zero after a number", "a.b == 1.0"],
    ["an open decimal", "a.b == 1."],
    ["a sum", "a.b == 1 + 1"],
    ["null", "a.b == null"],
    ["a date", "a.b == @2026-06-01"],
    ["a field", "a.b == c.d"],
    ["a call", "a.b == lower('x')"],
    ["double quotes", 'a.b == "x"'],
    ["a heredoc", "a.b == @sql x ;;"],
    ["an interpolation", "a.b == '${c.d}'"],
    ["a bare dollar", "a.b == '$5'"],
    ["another escape", "a.b == '\\x41'"],
    ["an open escape", "a.b == 'x\\'"],
    ["a doubled quote", "a.b == 'it''s'"],
    ["a line break", "a.b == 'x\ny'"],
    ["a control character", "a.b == 'x\u009by'"],
    ["two texts", "a.b == 'x' 'y'"],
    ["is", "a.b is 'x'"],
    ["not equal", "a.b != 'x'"],
    ["a comparison", "a.b > 1"],
    ["a list of one", "a.b in ['x']"],
    ["an empty list", "a.b in []"],
    ["a list in parentheses", "a.b in ('x', 'y')"],
    ["a field in a list", "a.b in ['x', c.d]"],
    ["not in", "a.b not in ['x', 'y']"],
    ["an and", "a.b == 'x' and c.d == 'y'"],
    ["an or", "a.b == 'x' or c.d == 'y'"],
    ["no space", "a.b=='x'"],
    ["no field", ""],
    ["a bare field", "b == 'x'"],
    ["a longer path", "sales.a.b == 'x'"],
    ["a metric", `${M} == 1`],
    ["a piped field", "a.b | month() == 'x'"],
    ["a quoted field", "a.'b' == 'x'"],
    ["a comment", "a.b == 'x' /* y */"],
    ["a closed where", "a.b == 'x') | of_all(a"],
    ["a date beside the value", `a.b == 'x', ${RANGE}`],
  ])("reads nothing from a limit that holds %s", (_, limit) => {
    const figure = `${M} | where(${limit})`;
    expect(read(scalarAql(figure, DATE, june))).toEqual({});
    expect(read(explore(`m0: ${figure} | where(${RANGE})`))).toEqual({});
  });

  const tile = (measures: string, rest = ` filters { ${RANGE} }`) =>
    `explore { measures { ${measures} }${rest} }`;
  const table = (dimensions: string, measures: string, rest = "") =>
    `explore { dimensions { ${dimensions} } measures { ${measures} } filters { ${RANGE} }${rest} }`;
  it.each([
    ["two limits", tile(`value: ${web} | where(a.b == 'x')`)],
    ["a limit after the dates", explore(`${ONE} | where(a.b == 'x')`)],
    ["dates without a limit", tile(`value: ${M} | where(${RANGE})`)],
    ["another pipe", tile(`value: ${web} | of_all(a)`)],
    ["an expression", tile(`value: ${web} * 1`)],
    ["parentheses", tile(`value: (${web})`)],
    ["a model's measure", tile(`value: a.${web}`)],
    ["a function", tile(`value: sum(a.total) | where(a.b == 'x')`)],
    ["an ad hoc sum beside it", tile(`value: ${web}, n: sum(a.total)`)],
    ["a model's measure beside it", tile(`value: ${web}, n: a.total`)],
    ["a comment", `${tile(`value: ${web}`)} // x`],
    ["a newline after it", `${tile(`value: ${web}`)}\n`],
    ["a second query", `${tile(`value: ${web}`)};\n${tile(`value: ${web}`)}`],
    ["an alias used twice", tile(`value: ${M}, value: ${web}`)],
    ["a dimension's alias used twice", table("x: a.b", `x: ${web}`)],
    ["two dimensions of one alias", table("x: a.b, x: a.c", `value: ${web}`)],
    ["the metric named by another", tile(`${M}: other, value: ${web}`)],
    ["the metric named by a limited one", tile(`${M}: ${web}`)],
    ["the metric named by a dimension", table(`${M}: a.b`, `value: ${web}`)],
    ["an alias in upper case", tile(`Value: ${web}`)],
    ["a quoted alias", tile(`'value': ${web}`)],
    ["a filter by value", tile(`value: ${web}`, " filters { a.b == 'x' }")],
    [
      "a filter beside the dates",
      tile(`value: ${web}`, ` filters { ${RANGE}, a.b == 'x' }`),
    ],
    ["a filter on the output", tile(`value: ${web}`, " filters { value > 3 }")],
    ["a dimension of its own", table("x: lower(a.b)", `value: ${web}`)],
    [
      "a sort by no output",
      table("x: a.b", `value: ${web}`, " sorts { y asc }"),
    ],
    [
      "a sort by a field",
      table("x: a.b", `value: ${web}`, " sorts { a.b asc }"),
    ],
    [
      "a metric of the query's own",
      `metric ${M} = sum(a.total);\n${tile(`value: ${web}`)}`,
    ],
    [
      "a dimension that is no segment",
      `dimension a.channel = coalesce(a.b, '');\n${tile(`value: ${web}`)}`,
    ],
    [
      "a segment of another expression",
      `dimension a.page_segment_x = lower(a.b);\n${tile(`value: ${web}`)}`,
    ],
    [
      "a limit on a segment of its own",
      `dimension a.page_segment_x = coalesce(a.b, '');\n${tile(`value: ${M} | where(a.Page_segment_x == 'x')`)}`,
    ],
  ])("reads nothing from a block that holds %s", (_, aql) => {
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
    const input = { ...empty, filters: [country], conditions };
    expect(
      filteredMetrics(scalarAql(web, DATE, june), input).get("value"),
    ).toEqual({ metric: M, fields: [WEB, "a.country", "d.day", DATE] });
  });

  const filter = (each: object) => ({ filters: [{ ...country, ...each }] });
  const condition = (expr: string) => ({ conditions: [{ expr }] });
  it.each<[string, Partial<QueryTransforms>]>([
    ["is_null", filter({ operator: "is_null", values: [] })],
    ["is_not", filter({ operator: "is_not" })],
    ["an operator in another case", filter({ operator: "IS" })],
    ["a comparison", filter({ operator: "greater_than" })],
    ["no value", filter({ values: [] })],
    ["an or of groups", { filters: [{ or: [{ filters: [country] }] }] }],
    ["an or beside a plain filter", filter({ or: [{ filters: [country] }] })],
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
      tile(`value: ${M} | where(a.b == '${"x".repeat(size)}')`),
      tile(`value: ${M} | where(a.b == '${"\\'".repeat(size / 2)}`),
      tile(`value: ${M} | where(a.b == 0.${"0".repeat(size)}`),
      tile(`value: ${M} | where(a.b in [${"'x', ".repeat(size / 5)}`),
      tile(`value: ${M} | where(${"a.b == 'x', ".repeat(size / 12)}`),
      tile(`value: ${web}, `.repeat(size / 90)),
      table("x: a.b, ".repeat(size / 8), `value: ${web}`),
      "dimension a.page_segment_x = coalesce(a.b, '');\n".repeat(size / 48),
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
