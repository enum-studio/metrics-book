import { beforeAll, describe, expect, it } from "vitest";
import {
  type AnfraFixture,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { planFunctionOffList } from "./masked-plan.js";
import { governedPassthroughNatives } from "./passthrough.js";
import type { SemanticEngine } from "./engine.js";

// The second wall on its own (security review, 6 December 2026): every
// off-list case of the caller tests is stopped first by passthroughOffList,
// so a broken planFunctionOffList would stay green there. Each branch is
// proved here on SQL, and every plan anfra 0.24.0 compiles for the ecommerce
// template's metrics and for AQL's built-in functions passes on DuckDB, which
// is how BOUND_PLAN_FUNCTIONS' coverage is checked. Postgres plans of the same
// queries are checked by query-caller-sql_security_test.ts's allowed calls.

describe("planFunctionOffList refuses each construct that reads more than its arguments", () => {
  it.each([
    [
      "select * from xmltable('/a' passing xml '<a/>' columns b text) as x",
      "RangeTableFunc",
    ],
    ["select 'pg_authid'::regclass as r from marts.t", "a cast to regclass"],
    ["select cast(a as regproc) from marts.t", "a cast to regproc"],
    ["select marts.f(a) from marts.t", "marts.f"],
    ["select other.lower(a) from marts.t", "other.lower"],
    ["select * from read_csv('/etc/passwd')", "read_csv in FROM"],
    ["select a from marts.t, read_parquet('x') as p", "read_parquet in FROM"],
    ["select current_user as u from marts.t", "SVFOP_CURRENT_USER"],
    ["select session_user from marts.t", "SVFOP_SESSION_USER"],
    ["select query_to_xml('select 1', false, true, '')", "query_to_xml"],
    ["select a from marts.t where a = 'unterminated", "the plan"],
    ["select 1; select 2", "more than one statement"],
    ["copy (select 1) to stdout", "CopyStmt"],
    ["set role postgres", "VariableSetStmt"],
    ["explain select 1", "ExplainStmt"],
  ])("refuses %s", async (sql, name) => {
    expect(await planFunctionOffList(sql)).toBe(name);
  });

  it("accepts what the dataset's own definitions name through a passthrough, and only for that plan", async () => {
    const governed = governedPassthroughNatives([
      "sql_text('regexp_replace', orders.channel, '-', ' ')",
      "count(orders.id)",
      "SQL_NUMBER( 'Strpos' , orders.channel, 'x')",
      "sql_text(orders.channel)",
      "ai_complete('m', orders.channel)",
    ]);
    expect([...governed].sort()).toEqual(["regexp_replace", "strpos"]);
    const sql =
      "select regexp_replace(channel, '-', ' ') as c from marts.fct_orders";
    expect(await planFunctionOffList(sql)).toBe("regexp_replace");
    expect(await planFunctionOffList(sql, governed)).toBeUndefined();
    // A governed name is still only a builtin: no schema-qualified call.
    expect(
      await planFunctionOffList(
        "select marts.regexp_replace(channel) from marts.fct_orders",
        governed,
      ),
    ).toBe("marts.regexp_replace");
  });
});

const dataset = "ecommerce_sales";
const order = "fct_orders_base__orders";
// A scalar function needs an ad hoc dimension; `explore` reads only references.
let declaredCount = 0;
const declared = (expression: string) => {
  declaredCount += 1;
  const name = `zz_d${String(declaredCount)}`;
  return `dimension ${order}.${name} = ${expression};\nexplore { dimensions { d: ${order}.${name} } measures { n: count(${order}.order_number) } }`;
};
// AQL's built-in functions, each in one typed expression over the template.
const BUILTINS: string[] = [
  `measures { v: count(${order}.order_number) }`,
  `measures { v: count_distinct(${order}.order_number) }`,
  `measures { v: sum(${order}.order_number) }`,
  `measures { v: avg(${order}.order_number) }`,
  `measures { v: min(${order}.order_created_date) }`,
  `measures { v: max(${order}.order_created_date) }`,
  `measures { v: median(${order}.order_number) }`,
  `measures { v: stdev(${order}.order_number) }`,
  `measures { v: stdevp(${order}.order_number) }`,
  `measures { v: var(${order}.order_number) }`,
  `measures { v: varp(${order}.order_number) }`,
  `measures { v: string_agg(${order}.channel) }`,
  `measures { v: safe_divide(sum(${order}.order_number), count(${order}.order_number)) }`,
  `measures { v: sum(${order}.order_number) / count(${order}.order_number) * 2 - 1 }`,
  ...["year", "quarter", "month", "week", "day", "hour", "minute"].map(
    (grain) =>
      `dimensions { d: ${order}.order_created_timestamp | ${grain}() } measures { n: count(${order}.order_number) }`,
  ),
  declared(`date_trunc(${order}.order_created_date, 'month')`),
  declared(`date_diff('day', ${order}.order_created_date, @2027-01-01)`),
  declared(`date_part('year', ${order}.order_created_date)`),
  declared(`epoch(${order}.order_created_date)`),
  declared(`from_unixtime(${order}.order_number)`),
  declared(`lower(${order}.channel)`),
  declared(`upper(${order}.channel)`),
  declared(`trim(${order}.channel)`),
  declared(`ltrim(${order}.channel)`),
  declared(`rtrim(${order}.channel)`),
  declared(`concat(${order}.channel, '-x')`),
  declared(`left(${order}.channel, 2)`),
  declared(`right(${order}.channel, 2)`),
  declared(`len(${order}.channel)`),
  declared(`replace(${order}.channel, 'a', 'b')`),
  declared(`split_part(${order}.channel, '_', 1)`),
  declared(`abs(${order}.order_number)`),
  declared(`round(${order}.order_number, 1)`),
  declared(`ceil(${order}.order_number)`),
  declared(`floor(${order}.order_number)`),
  declared(`sqrt(${order}.order_number)`),
  declared(`pow(${order}.order_number, 2)`),
  declared(`exp(${order}.order_number)`),
  declared(`ln(${order}.order_number)`),
  declared(`log10(${order}.order_number)`),
  declared(`mod(${order}.order_number, 2)`),
  declared(`sign(${order}.order_number)`),
  declared(`cast(${order}.order_number, 'text')`),
  declared(`coalesce(${order}.channel, 'none')`),
  declared(`nullif(${order}.channel, 'none')`),
  declared(`case(when: ${order}.channel == 'x', then: 1, else: 0)`),
  `measures { n: count(${order}.order_number) } filters { ${order}.channel like 'paid%', ${order}.channel ilike 'P%' }`,
  `measures { n: count(${order}.order_number) } filters { ${order}.channel in ['a', 'b'], ${order}.channel is not null }`,
  `dimensions { d: ${order}.order_created_date | month() } measures { v: count(${order}.order_number) | relative_period(${order}.order_created_date, interval(-1 year)) }`,
  `dimensions { c: ${order}.channel } measures { v: count(${order}.order_number) | of_all(${order}.channel) }`,
  `dimensions { c: ${order}.channel } measures { v: count(${order}.order_number) | where(${order}.channel == 'x') }`,
  `dimensions { d: ${order}.order_created_date | month() } measures { v: running_total(count(${order}.order_number)) }`,
  `dimensions { c: ${order}.channel } measures { v: rank(order: count(${order}.order_number) | desc()) }`,
  `dimensions { d: ${order}.order_created_date | month() } measures { v: previous(count(${order}.order_number), order: ${order}.order_created_date | month()) }`,
];

/**
 * Every plan anfra compiles for the template's metrics and the built-in
 * functions: each that compiles must pass the second wall. An expression
 * anfra does not compile is not a function it emits, and is reported.
 */
async function everyPlanPasses(engine: SemanticEngine) {
  const { object } = await engine.show({ dataset });
  if (object.kind !== "dataset") throw new Error("not a dataset");
  const metrics = (object.metrics ?? []).map((metric) => metric.name);
  expect(metrics.length).toBeGreaterThan(10);
  const queries = [
    ...metrics.map((metric) => `explore { measures { ${metric} } }`),
    ...metrics.map(
      (metric) =>
        `explore { dimensions { d: ${order}.order_created_date | month(), c: ${order}.channel } measures { ${metric} } }`,
    ),
    ...BUILTINS.map((body) =>
      body.startsWith("dimension ") ? body : `explore { ${body} }`,
    ),
  ];
  const refused: string[] = [];
  const uncompiled: string[] = [];
  let compiled = 0;
  for (const aql of queries) {
    let sql: string;
    try {
      ({ sql } = await engine.compile({ dataset, aql }));
    } catch {
      uncompiled.push(aql);
      continue;
    }
    compiled += 1;
    const off = await planFunctionOffList(sql);
    if (off !== undefined) refused.push(`${off}: ${aql}`);
  }
  expect(refused).toEqual([]);
  // Every metric and every built-in compiles, so each plan was checked.
  expect(uncompiled).toEqual([]);
  expect(compiled).toBe(queries.length);
}

describe("every plan anfra compiles for the template passes", () => {
  let duckdb: AnfraFixture;
  beforeAll(async () => {
    duckdb = await warmAnfraFixture();
  }, 180_000);

  it("on DuckDB", async () => {
    await everyPlanPasses(duckdb.engine);
  }, 240_000);
});
