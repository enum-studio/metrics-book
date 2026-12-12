import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AnfraFixture,
  startPostgresWarehouseAnfraFixture,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { roleUrl, superuserUrl } from "../../test/database.js";
import {
  BOUND_PLAN_FUNCTIONS,
  PLAN_MAX_BYTES,
  planFunctionOffList,
  readsBeyondArguments,
} from "./masked-plan.js";
import { governedPassthroughNatives } from "./passthrough.js";
import type { SemanticEngine } from "./engine.js";

it("keeps aggregate results but runs clock, sampling and governed volatile plans each time", async () => {
  const governed = new Set(["now", "random"]);
  const ordinary =
    "select sum(amount) from marts.orders where day >= date '2026-01-01'";
  expect(
    await planFunctionOffList(ordinary, governed, "replay"),
  ).toBeUndefined();
  for (const sql of [
    "select current_timestamp",
    "select localtimestamp(2)",
    "select now()",
    "select random()",
    "select 'now'::timestamptz",
    "select cast('n' || 'ow' as timestamp)",
    "select date(value) from marts.orders",
    "select lower('[now,infinity)'::tstzrange)",
    "select value::custom.date from marts.orders",
    "select count(*) from marts.orders tablesample system (10)",
  ]) {
    expect(await planFunctionOffList(sql, governed)).toBeUndefined();
    expect(await planFunctionOffList(sql, governed, "replay")).toBeDefined();
  }
});

it("runs implicit calendar conversions in range and array inputs for each reader", async () => {
  for (const sql of [
    "select lower(coalesce(validity, '[now,infinity)'))::text from marts.x",
    "select (coalesce(nullif(array[timestamp '2020-01-01'], array[timestamp '2020-01-01']), '{now}'))[1]",
    `select coalesce(validity, '["YESTERDAY","tomorrow")') from marts.x`,
    String.raw`select coalesce(dates, '{"to\day"}') from marts.x`,
    // Postgres reads the word beside an underscore, and joins two strings
    // with only a line break between them, before any cast.
    "select greatest(date '2001-02-03', '_now')",
    "select 1 from marts.x where day >= 'today_'",
    "select least(timestamptz '2091-02-03', 'Tomorrow_')",
    "select 1 from marts.x where day >= 'yester'\n  'day'",
    "select cast(U&'n!006Fw' UESCAPE '!' as timestamp)",
    "select cast(('to') || ('day') as date)",
  ]) {
    expect(await planFunctionOffList(sql)).toBeUndefined();
    expect(await planFunctionOffList(sql, undefined, "replay")).toBeDefined();
  }
  expect(
    await planFunctionOffList("select 'snow' as name", undefined, "replay"),
  ).toBeUndefined();
});

// anfra's week grain casts a column to date beside an EXTRACT of the same
// column. EXTRACT binds no text on DuckDB or Postgres (the Postgres test
// below proves it on a warehouse), so that cast reads no clock word and its
// answer replays. Any other column cast to a date or time still runs each
// time.
it("replays anfra's week grain and runs every other column cast to a date each time", async () => {
  const week = (cast: string, extract: string) =>
    `cast(${cast} as date) + ((-mod(cast(extract(dow from ${extract}) as integer) - 1 + 7, 7)) * interval '1' day)`;
  for (const sql of [
    `select ${week('"d"."day"', '"d"."day"')} as w, sum("d"."amount") from marts.d as "d" group by 1`,
    `select ${week('"aql__1"."day"', '"aql__1"."day"')} as w from "aql__1"`,
    `select ((-mod(cast(extract(dow from "d"."day") as integer) - 1 + 7, 7)) * interval '1' day) + cast("d"."day" as date) as w from marts.d as "d"`,
    "select interval '7' day as w",
    "select interval '1 day' as w, interval '2 weeks' as v",
  ])
    expect(await planFunctionOffList(sql, undefined, "replay")).toBeUndefined();
  for (const sql of [
    `select cast("d"."day" as date) as w from marts.d as "d"`,
    `select cast("d"."day" as date) as w, extract(dow from "d"."day") as x from marts.d as "d"`,
    `select ${week('"d"."label"', '"d"."day"')} as w from marts.d as "d"`,
    `select ${week('"d"."day"', '"day"')} as w from marts.d as "d"`,
    `select cast("d"."day" as timestamp) + ((-mod(cast(extract(dow from "d"."day") as integer) - 1 + 7, 7)) * interval '1' day) as w from marts.d as "d"`,
    `select cast("d"."day" as date) + (select extract(dow from "d"."day") from marts.e limit 1) * interval '1' day as w from marts.d as "d"`,
    `select cast("d"."day" as date[]) + extract(dow from "d"."day") as w from marts.d as "d"`,
    `select cast(custom."day" as custom.date) + extract(dow from custom."day") as w from custom`,
    "select interval '1 day 2 hours' as w",
    "select interval '1 fortnight' as w",
    "select interval '1day' as w",
    "select interval 'now' as w",
    "select cast('1' || '' as interval) as w",
    // Beside the week grain's EXTRACT, a clock still never replays: the
    // clock itself, a clock word cast to a date, or a text column cast to a
    // timestamp.
    `select ${week("current_date", '"d"."day"')} as w from marts.d as "d"`,
    `select ${week("'now'", '"d"."day"')} as w from marts.d as "d"`,
    `select ${week("now()", '"d"."day"')} as w from marts.d as "d"`,
    `select cast(current_timestamp as date) + extract(dow from "d"."day") as w from marts.d as "d"`,
    `select cast("d"."label" as timestamp) + ((-mod(cast(extract(dow from "d"."label") as integer) - 1 + 7, 7)) * interval '1' day) as w from marts.d as "d"`,
  ])
    expect(await planFunctionOffList(sql, undefined, "replay")).toBeDefined();
});

// Postgres ends a word at any character but a letter, so 'today10:00' and
// '10:00today' read the clock as '_now' does (security review, 12 December
// 2026). Every spelling the source check's security test runs on Postgres
// (apps/cli/tests/semantic_source_clock_security_test.py), in an implicit
// comparison and in greatest(), is refused here before an answer is kept.
it("refuses every spelling of a clock word beside a character that is not a letter", async () => {
  const letters = /^[A-Za-z]$/u;
  const beside = [...Array(95).keys()]
    .map((code) => String.fromCharCode(code + 32))
    .concat(["\t", "\n", "\r", "\v", "\f"])
    .filter((character) => !letters.test(character));
  const spellings: string[] = [];
  for (const word of ["now", "today", "tomorrow", "yesterday"]) {
    const title = word.charAt(0).toUpperCase() + word.slice(1);
    spellings.push(word, word.toUpperCase(), title);
    for (const time of ["10:00", " 10:00", "1:00"]) {
      spellings.push(word + time, time.trim() + word);
    }
    for (const character of beside) {
      spellings.push(character + word, word + character);
    }
  }
  const kept: string[] = [];
  for (const spelling of spellings) {
    const quoted = `'${spelling.replaceAll("'", "''")}'`;
    for (const sql of [
      `select 1 from marts.x where day >= ${quoted}`,
      `select greatest(date '2001-02-03', ${quoted})`,
    ]) {
      if ((await planFunctionOffList(sql, undefined, "replay")) === undefined) {
        kept.push(sql);
      }
    }
  }
  expect(spellings.length).toBeGreaterThan(400);
  expect(kept).toEqual([]);
});

// The second wall on its own (security review, 6 December 2026): every
// off-list case of the caller tests is stopped first by passthroughOffList,
// so a broken planFunctionOffList would stay green there. Each branch is
// proved here on SQL, and every plan anfra 0.24.0 compiles for AQL's built-in
// functions and for every metric of every template dataset, plain, by month
// and by a text dimension, passes on DuckDB and on Postgres, which is how
// BOUND_PLAN_FUNCTIONS' coverage is checked. The same metric queries run
// through the query service on both warehouses in
// stack/e2e/test_semantic_filters.py.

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
    // Security recheck, 6 December 2026: each reading construct by name.
    [
      "select xmlserialize(content '<a/>' as text) as x from marts.t",
      "XmlSerialize",
    ],
    [
      `select j.a from json_table('{"a": 1}', '$' columns (a int path '$.a')) as j`,
      "JsonTable",
    ],
    ["select a::xml as x from marts.t", "a cast to xml"],
    // An array type is refused as its element type is.
    ["select '{pg_class}'::_regclass as r from marts.t", "a cast to _regclass"],
    ["select _regclass '{pg_class}' as r from marts.t", "a cast to _regclass"],
    [
      "select cast('{pg_authid}' as pg_catalog._regclass) as r from marts.t",
      "a cast to _regclass",
    ],
    ["select a::_xml as x from marts.t", "a cast to _xml"],
    ["select cast(a as pg_catalog.xml) as x from marts.t", "a cast to xml"],
    [
      "select x from unnest(query_to_xml('select 1', false, true, '')) as x",
      "query_to_xml",
    ],
    ["select x from generate_series(1, nextval('s')) as x", "nextval"],
    // pg_catalog is the only schema a call may name, and it adds nothing.
    [
      "select pg_catalog.query_to_xml('select 1', false, true, '') as x",
      "pg_catalog.query_to_xml",
    ],
    [
      "select pg_catalog.pg_read_file('/etc/passwd') as x",
      "pg_catalog.pg_read_file",
    ],
    [
      "select information_schema._pg_truetypid(a, b) from marts.t",
      "information_schema._pg_truetypid",
    ],
    // Recheck L2: a write or a lock anywhere, not only at the top.
    [
      "with d as (delete from marts.t returning a) select a from d",
      "DeleteStmt",
    ],
    [
      "with d as (insert into marts.t (a) values (1) returning a) select a from d",
      "InsertStmt",
    ],
    [
      "with d as (update marts.t set a = 1 returning a) select a from d",
      "UpdateStmt",
    ],
    [
      "select a from (select a from marts.t for update) as s",
      "a locking clause",
    ],
    [
      "select a from marts.t where a in (select a from marts.u for share)",
      "a locking clause",
    ],
    ["select a from marts.t for update", "a locking clause"],
  ])("refuses %s", async (sql, name) => {
    expect(await planFunctionOffList(sql)).toBe(name);
  });

  it("refuses a plan past the depth limit or the size limit", async () => {
    // 200 nested calls walk past depth 400.
    const deep = `select ${"lower(".repeat(200)}a${")".repeat(200)} as x from marts.t`;
    expect(await planFunctionOffList(deep)).toBe("the plan");
    // A shallow plan of the same calls passes: the depth refused, not the call.
    const shallow = `select ${"lower(".repeat(20)}a${")".repeat(20)} as x from marts.t`;
    expect(await planFunctionOffList(shallow)).toBeUndefined();
    // Past what query_execution records (256 KiB), before parsing. Every
    // plan the evidence store can record is read: a 200 KB plan of bound
    // calls passes, as the plan wall reads every plan, not only masked ones.
    expect(PLAN_MAX_BYTES).toBe(262_144);
    const plan = (bytes: number) => {
      const head = "select a from marts.t where a = '";
      return `${head}${"x".repeat(bytes - head.length - 1)}'`;
    };
    expect(await planFunctionOffList(plan(PLAN_MAX_BYTES + 1))).toBe(
      "the plan",
    );
    expect(await planFunctionOffList(plan(PLAN_MAX_BYTES))).toBeUndefined();
    const columns = Array.from(
      { length: 4000 },
      (_, index) => `sum(lower(a) = 'paid search')::int as s_${String(index)}`,
    ).join(", ");
    const wide = `select ${columns} from marts.t`;
    expect(Buffer.byteLength(wide)).toBeGreaterThan(120_000);
    expect(Buffer.byteLength(wide)).toBeLessThan(PLAN_MAX_BYTES);
    expect(await planFunctionOffList(wide)).toBeUndefined();
  });

  it("refuses a governed native that reads beyond its arguments", async () => {
    // Security recheck M1: a definition's passthrough never adds one.
    const governed = governedPassthroughNatives([
      "sql_text('read_csv', 'x')",
      "sql_text('query_to_xml', 'select 1', false, true, '')",
      "sql_number('nextval', 's')",
      "sql_text('pg_read_file', '/etc/passwd')",
      "sql_text('current_setting', 'is_superuser')",
      "sql_text('getvariable', 'x')",
      "sql_text('table_to_xml', 't', false, true, '')",
      "sql_text('lo_get', 1)",
      "sql_text('dblink', 'c', 'select 1')",
      "sql_text('glob', '*')",
      "sql_text('columns', '.*')",
      "sql_text('regexp_replace', orders.channel, '-', ' ')",
    ]);
    for (const fn of [
      "read_csv",
      "query_to_xml",
      "nextval",
      "pg_read_file",
      "current_setting",
      "getvariable",
      "table_to_xml",
      "lo_get",
      "dblink",
      "glob",
      "columns",
    ]) {
      expect(governed.has(fn), fn).toBe(true);
      expect(readsBeyondArguments(fn), fn).toBe(true);
      expect(
        await planFunctionOffList(
          `select ${fn}('x') as v from marts.t`,
          governed,
        ),
        fn,
      ).toBe(fn);
      expect(
        await planFunctionOffList(
          `select pg_catalog.${fn}('x') as v from marts.t`,
          governed,
        ),
        fn,
      ).toBe(`pg_catalog.${fn}`);
    }
    // A governed native off the list still passes in its dataset's plans.
    expect(
      await planFunctionOffList(
        "select regexp_replace(channel, '-', ' ') as c from marts.t",
        governed,
      ),
    ).toBeUndefined();
  });

  it("keeps BOUND_PLAN_FUNCTIONS off the list of functions that read beyond their arguments", () => {
    const both = [...BOUND_PLAN_FUNCTIONS].filter(readsBeyondArguments);
    expect(both).toEqual([]);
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

type Shape = "plain" | "date" | "text";
type Candidate = { dataset: string; metric: string; shape: Shape; aql: string };

/**
 * Every metric of a template dataset, plain, by month of a date and by a text
 * dimension: the queries a person or agent asks of the template first. Each
 * breakdown lists the dimensions of the metric's own models first, then the
 * dataset's other models; the first anfra compiles is the one checked.
 */
async function metricCandidates(engine: SemanticEngine) {
  const { object } = await engine.show({});
  if (object.kind !== "repo") throw new Error("not the repo");
  const candidates: Candidate[][] = [];
  for (const shown of object.datasets) {
    const { object: full } = await engine.show({ dataset: shown.name });
    if (full.kind !== "dataset") throw new Error("not a dataset");
    const models = full.models ?? [];
    for (const metric of full.metrics ?? []) {
      const named = new Set(
        [...(metric.definition ?? "").matchAll(/\b(\w+)\.\w+/gu)].map(
          (match) => match[1],
        ),
      );
      const ordered = [
        ...models.filter((model) => named.has(model.name)),
        ...models.filter((model) => !named.has(model.name)),
      ];
      const dimensions = (types: string[]) =>
        ordered.flatMap((model) =>
          model.fields
            .filter(
              (field) =>
                field.role === "dimension" &&
                !field.hidden &&
                types.includes(field.type),
            )
            .map((field) => `${model.name}.${field.name}`),
        );
      const ask = (shape: Shape, body: string): Candidate => ({
        dataset: full.name,
        metric: metric.name,
        shape,
        aql: `explore { ${body}measures { ${metric.name} } }`,
      });
      candidates.push(
        [ask("plain", "")],
        dimensions(["date", "datetime"]).map((field) =>
          ask("date", `dimensions { d: ${field} | month() } `),
        ),
        dimensions(["text"]).map((field) =>
          ask("text", `dimensions { c: ${field} } `),
        ),
      );
    }
  }
  return candidates;
}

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
  const check = async (query: { dataset: string; aql: string }) => {
    let sql: string;
    try {
      ({ sql } = await engine.compile(query));
    } catch {
      return false;
    }
    compiled += 1;
    const off = await planFunctionOffList(sql);
    if (off !== undefined)
      refused.push(`${off}: ${query.dataset}: ${query.aql}`);
    return true;
  };
  for (const aql of queries)
    if (!(await check({ dataset, aql }))) uncompiled.push(aql);
  // Every metric of every dataset, each shape once.
  const shapes = await metricCandidates(engine);
  const metricCount = shapes.length / 3;
  const unasked: string[] = [];
  for (const candidates of shapes) {
    let asked = false;
    for (const candidate of candidates)
      if (await check(candidate)) {
        asked = true;
        break;
      }
    const first = candidates[0];
    if (!asked && first !== undefined)
      unasked.push(`${first.dataset}.${first.metric} ${first.shape}`);
  }
  expect(refused).toEqual([]);
  // Every metric of ecommerce_sales and every built-in compiles, so each
  // plan was checked.
  expect(uncompiled).toEqual([]);
  // anfra 0.24.0 compiles every metric of the 116 in all three shapes.
  expect(metricCount).toBeGreaterThan(100);
  expect(unasked).toEqual([]);
  expect(compiled).toBe(queries.length + shapes.length);
  // The week grain anfra compiles in this dialect is kept for replay.
  const { sql: week } = await engine.compile({
    dataset,
    aql: `explore { dimensions { w: ${order}.order_created_date | week() } measures { ${metrics[0] ?? ""} } }`,
  });
  expect(week).toMatch(/extract\s*\(\s*dow/iu);
  expect(
    await planFunctionOffList(week, undefined, "replay"),
    week,
  ).toBeUndefined();
}

describe("every plan anfra compiles for the template passes", () => {
  let duckdb: AnfraFixture;
  let postgres: AnfraFixture | undefined;
  beforeAll(async () => {
    duckdb = await warmAnfraFixture();
  }, 180_000);
  afterAll(() => postgres?.close());

  it("on DuckDB", async () => {
    await everyPlanPasses(duckdb.engine);
  }, 240_000);

  // Compiling reads no table: the one table the fixture's first answer
  // counts gives anfra's Postgres dialect, the plans every Postgres project
  // of the template runs.
  it("on Postgres", async () => {
    const owner = new pg.Client({ connectionString: superuserUrl() });
    const dbname = new URL(roleUrl("api_rw")).pathname.slice(1);
    await owner.connect();
    try {
      const connected = await owner.query<{ name: string }>(
        "select current_database() as name",
      );
      if (
        !/^api_[a-f0-9]{32}_worker_\d+$/u.test(dbname) ||
        connected.rows[0]?.name !== dbname
      )
        throw new Error("Requires the isolated API worker database");
      // Why the week grain replays: EXTRACT binds no text column, not even
      // one an untyped literal of a subquery or a CTE gave, so a clock word
      // can never reach the cast beside it.
      for (const sql of [
        "select extract(dow from s) from (values ('today'::text)) as v(s)",
        "select extract(dow from s) from (select 'today' as s) as v",
        "with v as (select 'now' as s) select extract(dow from s) from v",
      ])
        await expect(owner.query(sql)).rejects.toThrow(/does not exist/u);
      await owner.query(
        "do $$ begin execute format('grant connect on database %I to warehouse_reader', current_database()); end $$",
      );
      await owner.query("create schema marts");
      await owner.query(
        "create table marts.fct_orders_base__orders (order_id int primary key, is_cancelled_order boolean default false, order_created_date date default '2027-01-01')",
      );
      await owner.query(
        "insert into marts.fct_orders_base__orders (order_id) values (1)",
      );
      await owner.query("grant usage on schema marts to warehouse_reader");
      await owner.query(
        "grant select on all tables in schema marts to warehouse_reader",
      );
    } finally {
      await owner.end();
    }
    postgres = await startPostgresWarehouseAnfraFixture(dbname);
    await everyPlanPasses(postgres.engine);
  }, 420_000);
});
