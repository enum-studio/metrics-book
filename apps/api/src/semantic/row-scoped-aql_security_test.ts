import { figureAql } from "@metrics-book/charts/page-queries";
import { describe, expect, it } from "vitest";
import { planFunctionOffList } from "./masked-plan.js";
import { passthroughOffList } from "./passthrough.js";
import { raisingExpression, rowScopedExpression } from "./row-scoped-aql.js";

// Security review, 6 December 2026. Two scans of caller AQL that run before
// anfra compiles, and the plan check that runs on every compiled plan.
const lines = "fct_orders_base__order_lines";
const orders = "fct_orders_base__orders";

describe("the passthrough allowlist, for every caller", () => {
  const off = (aql: string) => passthroughOffList(aql, undefined);
  it("refuses the reproduced query_to_xml read and its yes/no form", () => {
    expect(
      off(
        `dimension ${orders}.zz = sql_text('text', sql_text('query_to_xml', 'select current_user as u, s from marts.zz_other_dataset_secret', false, true, ''));\nexplore { dimensions { x: ${orders}.zz } measures { n: count(${orders}.order_id) } }`,
      ),
    ).toEqual({ field: "aql", name: "sql_text", native: "text" });
    expect(
      off(
        `explore { measures { n: count(${orders}.order_id) } filters { sql_number('strpos', sql_text('query_to_xml', 'select s from marts.zz_other_dataset_secret', false, true, ''), 'QZOTHER') > 0 } }`,
      ),
    ).toEqual({ field: "aql", name: "sql_text", native: "query_to_xml" });
  });
  it.each([
    "query_to_xml",
    "query_to_xml_and_xmlschema",
    "table_to_xml",
    "cursor_to_xml",
    "database_to_xml",
    "schema_to_xml",
    "xpath",
    "dblink",
    "dblink_exec",
    "ts_stat",
    "crosstab",
    "crosstab2",
    "query",
    "query_table",
    "read_csv",
    "read_parquet",
    "read_json_auto",
    "glob",
    "current_setting",
    "pg_read_file",
    "pg_read_binary_file",
    "pg_ls_dir",
    "lo_get",
    "lo_import",
    "generate_series",
    "unnest",
    "pg_get_viewdef",
    "has_table_privilege",
    "to_regclass",
    "getvariable",
    "getenv",
    "columns",
    "row_to_json",
    "to_json",
    "struct_pack",
    "nextval",
    "set_config",
  ])("refuses a passthrough to %s", (native) => {
    expect(
      off(
        `explore { dimensions { d: sql_text('${native.toUpperCase()}', ${orders}.channel) } }`,
      ),
    ).toEqual({ field: "aql", name: "sql_text", native });
  });
  it("refuses a name it cannot read plainly, and every ai_ call", () => {
    for (const aql of [
      `explore { dimensions { d: sql_text('pg_catalog.query_to_xml', 'x') } }`,
      `explore { dimensions { d: sql_text("query_to_xml", 'x') } }`,
      `explore { dimensions { d: sql_text('lower(x)) --', 'x') } }`,
      `explore { dimensions { d: sql_text(${orders}.channel) } }`,
      `explore { filters { ${orders}.channel == 'sql_text' } }`,
    ])
      expect(off(aql)?.native, aql).toBeNull();
    expect(off(`explore { dimensions { d: ai_complete('m', 'x') } }`)).toEqual({
      field: "aql",
      name: "ai_complete",
      native: "ai_complete",
    });
  });
  it("refuses a passthrough that takes its receiver from a pipe", () => {
    // Security review, 6 December 2026: the pipe's receiver becomes the first
    // argument, so these compile to read_csv('date') and query('lower', 'x').
    for (const aql of [
      `explore { filters { 'read_csv' | sql_text('date') == 'a' } }`,
      `explore { dimensions { d: 'query' | sql_text('lower', 'x') } }`,
      `explore { dimensions { d: 'query' |\n  // a comment\n  sql_text('lower', 'x') } }`,
      `explore { dimensions { d: 'query' | /* c */ SQL_TEXT('lower', 'x') } }`,
      // Recheck M1: anfra compiles this to read_csv('date').
      `explore { dimensions { t.name } filters { t.name == ('read_csv' | (sql_text('date'))) } }`,
      `explore { dimensions { d: 'query' |( ( sql_text('lower', 'x')) ) } }`,
      `explore { dimensions { d: 'query' |\n (\n  sql_text('lower', 'x')) } }`,
    ])
      expect(off(aql), aql).toMatchObject({
        field: "aql",
        native: null,
        piped: true,
      });
    // A pipe that ends before the call is not its receiver.
    expect(
      off(
        `explore { dimensions { d: ${orders}.d | month(), e: sql_text('lower', ${orders}.channel) } }`,
      ),
    ).toBeUndefined();
  });
  it("finds one in query input", () => {
    expect(
      passthroughOffList("explore { measures { n: count(x.y) } }", {
        conditions: [{ expr: "sql_truefalse('pg_has_role', 'a', 'b')" }],
      }),
    ).toEqual({
      field: "input.conditions[0].expr",
      name: "sql_truefalse",
      native: "pg_has_role",
    });
  });
  it("lets a passthrough to a function that reads only its arguments run", () => {
    for (const aql of [
      `explore { dimensions { d: sql_text('lower', ${orders}.channel) } }`,
      `explore { dimensions { d: sql_date('date_trunc', 'month', ${orders}.order_created_date) } }`,
      `explore { measures { n: agg_number('max', sql_number('length', ${orders}.channel)) } }`,
      `explore { filters { sql_truefalse('Starts_With', ${orders}.channel, 'p') } }`,
    ])
      expect(off(aql), aql).toBeUndefined();
  });
});

describe("the compiled plan check, for every plan", () => {
  it.each([
    [
      "select query_to_xml('select 1', false, true, '') from marts.t",
      "query_to_xml",
    ],
    [
      "select pg_catalog.current_setting('x') from marts.t",
      "pg_catalog.current_setting",
    ],
    ["select marts.lower(a) from marts.t", "marts.lower"],
    ["select a from read_csv('x.csv') as a", "read_csv in FROM"],
    ["select * from query_table('marts.secret')", "query_table in FROM"],
    [
      "select a from unnest(xpath('/a', query_to_xml('select 1', false, true, ''))) as a",
      "xpath",
    ],
    ["select current_user from marts.t", "SVFOP_CURRENT_USER"],
    ["select 'pg_shadow'::regclass from marts.t", "a cast to regclass"],
    ["select xmlelement(name a, 1) from marts.t", "XmlExpr"],
    ["select from where", "the plan"],
    ["select 1 from marts.t; select 2", "more than one statement"],
    ["copy marts.t to stdout", "CopyStmt"],
    ["set search_path = marts", "VariableSetStmt"],
    ["select a into marts.copy from marts.t", "SELECT INTO"],
    ["select a from marts.t for update", "a locking clause"],
  ])("refuses %s", async (sql, name) => {
    expect(await planFunctionOffList(sql)).toBe(name);
  });
  it("passes a plan of typed AQL", async () => {
    expect(
      await planFunctionOffList(
        "with g as (select a from generate_series(1, 3) as a, unnest(array[1, 2]) as u), o as (select date_trunc('month', cast(created as timestamp)) as m, lower(channel) as c, count(*) as n, sum(amount) / nullif(count(order_id), 0) as aov, current_date as d from marts.fct_orders where coalesce(channel, '') = 'x' group by 1, 2) select * from o order by m",
      ),
    ).toBeUndefined();
  });
});

describe("caller AQL that names a hidden measure", () => {
  it("refuses a number a sum of could overflow, and what row rules refuse", () => {
    const refused = (value: string) =>
      raisingExpression(`explore { measures { n: ${value} } }`)?.construct;
    expect(refused("sum(o.a) - 5")).toBe("-");
    expect(refused("sqrt(o.total)")).toBe("sqrt(");
    expect(refused("o | group(o.k) | select(o.k, o.total)")).toBe(undefined);
    for (const number of ["1000000000000000", "9e37", "1e999"])
      expect(
        refused(`sum(case(when: o.total > 1, then: ${number}))`),
        number,
      ).toMatch(/^\d/u);
    expect(refused("case(when: o.total > 999999999999999, then: 1)")).toBe(
      undefined,
    );
    expect(refused("sum(o.a) > 0.0000001")).toBe("0.0000001");
  });
  it("lets a query declare a field first, and reads what it declares", () => {
    const refused = (declared: string) =>
      raisingExpression(`${declared} explore { measures { n: o.total } }`)
        ?.construct;
    for (const declared of [
      "dimension o.page_segment_x = coalesce(o.channel, '');",
      "dimension seg = coalesce(channel, ''); metric n = o.total;",
    ])
      expect(refused(declared), declared).toBe(undefined);
    expect(refused("metric z = sqrt(o.total);")).toBe("sqrt(");
    expect(refused("function z(o: model) = o.total;")).toBe(";");
    // Only declarations: anfra answers the last of two queries.
    expect(refused("explore { measures { n: o.k } };")).toBe(";");
    expect(refused("metric z = o.k; o | select(o.k);")).toBe(";");
    expect(refused("o.k == ';' metric matches = 'x'")).toBe("metric");
  });
});

describe("caller AQL under row rules", () => {
  const refused = (aql: string) => rowScopedExpression(aql)?.construct;
  it("refuses the reproduced division oracle", () => {
    expect(
      rowScopedExpression(
        `explore { dimensions { t: ${lines}.customer_type } measures { n: count(${lines}.order_line_id) } filters { 1 / case(when: ${lines}.customer_type == 'QZVIP', then: 0, else: 1) > 0 } }`,
      ),
    ).toEqual({ field: "aql", construct: "/" });
  });
  it.each([
    [`filters { ${lines}.qty % 2 == 0 }`, "%"],
    // anfra ends the string at its first line's last quote; the rest is code.
    [
      `filters { ${lines}.code != 'x\\', 1 / case(when: ${lines}.code == "Q", then: 0, else: 1) > 0\n// ' }`,
      "an unterminated string",
    ],
    // anfra decodes it, and writes it back as the line end it is.
    [`filters { ${lines}.code != 'a\\u2028b' }`, "an unterminated string"],
    // anfra takes the rest of each limit's line out before it reads the text.
    [
      `measures { m } limit: 5\n, filters { ${lines}.code != 'x\\', 1 / ${lines}.qty > 0 } limit: ' }`,
      "limit:",
    ],
    // DuckDB casts qty beside it to a decimal with no room for it.
    [`filters { ${lines}.qty > 0.0000001 }`, "0.0000001"],
    [`filters { ${lines}.qty > ${"9".repeat(20)} }`, "9".repeat(20)],
    [`filters { ${lines}.qty * 2147483647 > 0 }`, "*"],
    [`filters { ${lines}.qty + 2147483647 > 0 }`, "+"],
    [`filters { ${lines}.qty - 1 > 0 }`, "-"],
    [`filters { ${lines}.qty -2147483647 > 0 }`, "-"],
    [`filters { x.and -5 > 0 }`, "-"],
    [`filters { ${lines}.code::int > 0 }`, "::"],
    [`filters { cast(${lines}.code, 'int') > 0 }`, "cast("],
    [`filters { ${lines}.code | to_date() > @2020-01-01 }`, "to_date("],
    [`filters { ${lines}.code | contains('x') }`, "contains("],
    [`filters { sqrt(${lines}.qty) > 0 }`, "sqrt("],
    [`filters { ${lines}.d > @2026-01-01 - 7 }`, "-"],
    [`filters { ${lines}.d > @today }`, "@today"],
    [`filters { ${lines}.code = @sql (select s from marts.secret) }`, "@sql"],
    [`filters { ${lines}.d > @2020-01-01-5 }`, "@2020-01-01-5"],
    [`// a comment\nfilters { ${lines}.qty > 0 }`, "/"],
    [`filters { ${lines}.code == '\${x}' }`, "$"],
    [`filters { ${lines}.code == 'open }`, "an unterminated string"],
    [
      `measures { n: ${orders}.m | relative_period(${orders}.d, interval(-9999 year)) }`,
      "interval(",
    ],
    [
      `measures { n: ${orders}.m | relative_period(${orders}.d, interval(x year)) }`,
      "interval(",
    ],
    [`filters { ${lines}.qty > 1e }`, "1e"],
    [`filters { sql_date('date', ${lines}.code) > @2020-01-01 }`, "sql_date("],
    // Security review, 6 December 2026: operator words.
    [`filters { ${lines}.code like '%\\\\' }`, "like"],
    [`filters { ${lines}.code ilike 'a\\%' }`, "ilike"],
    [`filters { ${lines}.code not like '%\\\\' }`, "like"],
    [`filters { ${lines}.code like ${lines}.other_text }`, "like"],
    [`filters { ${lines}.code like @2020-01-01 }`, "like"],
    [`filters { ${lines}.code matches '(' }`, "matches"],
    [`filters { ${lines}.code ~ '(' }`, "~"],
    [`filters { ${lines}.code similar 'x' }`, "similar"],
    [`filters { ${lines}.code is distinct 'x' }`, "distinct"],
    // Recheck L1: a bare operator word read as an operand ends it.
    [`filters { first like '%\\\\' }`, "like"],
    [`filters { last ilike ${lines}.b }`, "ilike"],
    [`filters { desc matches '(' }`, "matches"],
    [`filters { asc like '%\\\\' }`, "like"],
    [`filters { nulls / 2 > 0 }`, "/"],
    [
      `measures { n: ${orders}.m | relative_period(${orders}.d, interval(-600 years)) | relative_period(${orders}.d, interval(-600 years)) }`,
      "interval(",
    ],
  ])("refuses %s", (body, construct) => {
    expect(refused(`explore { ${body} }`)).toBe(construct);
  });
  it("allows a structured filter's comparison and safe pattern operators only", () => {
    const filter = (operator: string, values: (string | boolean)[]) =>
      rowScopedExpression("explore { measures { m } }", {
        filters: [{ field: `${lines}.code`, operator, values }],
      });
    for (const [operator, values] of [
      ["is", ["a\\"]],
      ["greater_than", ["5"]],
      ["contains", ["a%b"]],
      ["starts_with", ["DK"]],
    ] as const)
      expect(filter(operator, [...values]), operator).toBeUndefined();
    for (const [operator, values] of [
      ["contains", ["%\\"]],
      ["like", ["a\\"]],
      ["matches", ["("]],
      ["regexp", ["("]],
      ["anything_else", ["a"]],
    ] as const)
      expect(filter(operator, [...values]), operator).toEqual({
        field: "input.filters[0].operator",
        construct: operator,
      });
  });
  it("reads every filter inside an or group as it reads one alone", () => {
    const plain = { field: `${lines}.code`, operator: "is", values: ["a/b"] };
    // anfra writes a number's value into the SQL as it stands.
    for (const [value, held] of [
      [`0.${"0".repeat(36)}1`, false],
      ["9".repeat(37), false],
      ["1e-37", false],
      // Read in one pass: this took seconds when it was not.
      [`${"9".repeat(99_999)}x`, true],
      [`${" ".repeat(99_999)}x`, true],
      ["1e3", true],
      [`0.${"0000000000_".repeat(3)}1`, false],
      ["12.5678901", true],
      ["9".repeat(22), true],
    ] as const)
      expect(
        rowScopedExpression("explore { measures { m } }", {
          filters: [{ ...plain, values: [value] }],
        })?.field,
        value,
      ).toBe(held ? undefined : "input.filters[0].values");
    const grouped = (filter: object) =>
      rowScopedExpression("explore { measures { m } }", {
        filters: [
          plain,
          {
            or: [
              { filters: [plain] },
              { filters: [plain, { ...plain, ...filter }] },
            ],
          },
        ],
      });
    const at = "input.filters[1].or[1].filters[1]";
    expect(grouped({})).toBeUndefined();
    expect(grouped({ operator: "is_null", values: [] })).toBeUndefined();
    for (const [filter, key, construct] of [
      [{ operator: "matches" }, "operator", "matches"],
      [{ operator: "like", values: ["a\\"] }, "operator", "like"],
      [{ field: `${lines}.qty / 0` }, "field", "/"],
      [{ modifier: "cast(a" }, "modifier", "cast("],
      [{ aggregation: "cast(a" }, "aggregation", "cast("],
    ] as const)
      expect(grouped(filter), key).toEqual({
        field: `${at}.${key}`,
        construct,
      });
  });
  it("names the input field that holds one, and reads filter values as data", () => {
    expect(
      rowScopedExpression("explore { measures { m } }", {
        filters: [{ field: `${lines}.code`, operator: "==", values: ["a/b"] }],
        conditions: [{ expr: `${lines}.qty / 0 > 1` }],
        sorts: [],
        dateDrills: [],
      }),
    ).toEqual({ field: "input.conditions[0].expr", construct: "/" });
    expect(
      rowScopedExpression("explore { measures { m } }", {
        filters: [
          { field: `${lines}.code`, operator: "in", values: ["a/b", "c*d"] },
        ],
        conditions: [],
        sorts: [{ field: `${lines}.code`, direction: "asc" }],
        dateDrills: [{ field: `${lines}.d`, grain: "month" }],
      } as never),
    ).toBeUndefined();
  });
  it("keeps governed queries, pages and the core's own AQL", () => {
    for (const aql of [
      "explore { measures { total_net_sales_excl_vat, number_of_orders, average_order_value_excl_vat } }",
      "explore { measures { number_of_orders } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-09-01 } }",
      "explore { measures { return_rate_items, return_rate_value } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01, fct_orders_base__returns.return_reason == 'size_too_small' } sorts { c asc } }",
      `explore {\n  dimensions {\n    period: d.date | week(),\n    member: c.country\n  }\n  measures {\n    value: net_sales,\n    comparison: net_sales | of_all(c.country, keep_filters: true) | relative_period(d.date, interval(-1 year)),\n    p: net_sales | relative_period(d.date, interval(-30 day))\n  }\n  filters { d.date >= @2026-01-01, d.date <= @2026-03-31, c.country == 'it\\'s' }\n  sorts { period asc }\n}`,
      "explore { measures { through: max(o.freshness), since: min(o.freshness), n: count(*) } }",
      "explore { measures { a: net_sales | where(d.date >= @2026-01-01, d.date <= @2026-01-31) } filters { d.date >= @2026-01-01 } }",
      // A page figure limited by where, whole, beside the metric and in a period.
      ...[
        { field: "o.channel", label: "Channel", values: ["it's"] },
        { field: "o.channel", label: "Channel", values: ["web", "a\\b"] },
        { field: "o.is_gift", label: "Gift", values: [true] },
        { field: "o.shelf", label: "Shelf", values: [1, -2.5] },
      ].map(
        (filter) =>
          `explore { measures { a: net_sales, b: ${figureAql({ metric: "net_sales", where: [filter] })} | where(d.date >= @2026-01-01) } }`,
      ),
      "explore { dimensions { c: o.country } filters { o.country in ('DK', 'SE'), not (o.amount > -5), o.flag is null, o.n between -3 and 5 } }",
      "explore { dimensions { c: case(when: o.country == 'DK', then: 'home', else: 'away') } }",
      "explore { dimensions { c: o.country } filters { o.country like 'D%', o.name not ilike '%ltd', o.flag is not null, o.ok is true } sorts { c desc nulls last } }",
      "explore { measures { n: m | relative_period(d.date, interval(-500 years)) | relative_period(d.date, interval(-500 years)) } }",
    ])
      expect(rowScopedExpression(aql), aql).toBeUndefined();
  });
});
