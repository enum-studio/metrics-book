import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "./ui.js";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AnfraFixture,
  fixtureSemanticDigest,
  startPostgresWarehouseAnfraFixture,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { alertFixture } from "../../test/alerts-fixture.js";
import { roleUrl, superuserUrl } from "../../test/database.js";
import {
  BASE,
  pool,
  authorizer,
  migrator,
} from "../../test/service-account.js";
import { type CompiledColumn, RunnableSql } from "../semantic/runnable-sql.js";
import type { CompiledSql } from "./compiled-sql.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import type { Principal } from "../access/principal.js";
import type { RowJoin, RowRule } from "./row-scope.js";
import { ServiceError } from "./service-error.js";

// Security review, 6 December 2026, reproduced on pinned anfra 0.24.0 over
// Postgres 18 through queryDataset:
// 1. A passthrough ran any SQL the warehouse reader could: query_to_xml read
//    a relation of another dataset for a caller with no rule and no mask.
// 2. Under a rule on a joined model's non-key column, a plain AQL division
//    failed only when a row outside the rule held the guessed value.
let fixture: Awaited<ReturnType<typeof alertFixture>>;
beforeAll(async () => {
  fixture = await alertFixture();
}, 180_000);
afterAll(async () => fixture.close());

const order = "fct_orders_base__orders";
const lines = "fct_orders_base__order_lines";
const products = "dim_products_base__products";
const dataset = "ecommerce_sales";
const reader = (attributes: Principal["attributes"]): Principal => ({
  kind: "person",
  id: "caller-sql-reader",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes,
});

async function service(
  rules: RowRule[],
  serving?: AnfraFixture,
  joins: RowJoin[] = [],
  compiledSql?: CompiledSql,
) {
  const { engine } = serving ?? (await warmAnfraFixture());
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}',to_jsonb($1::boolean)) where id=$2",
    [rules.length > 0, `dataset:${dataset}`],
  );
  return createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: () => rules,
      rowJoins: () => joins,
    },
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    ...(compiledSql && { compiledSql }),
  });
}
type Queries = Awaited<ReturnType<typeof service>>;

/** The answer as text, or the refusal's status, code, field and value. */
async function ask(
  queries: Queries,
  aql: string,
  attributes: Principal["attributes"] = {},
): Promise<{
  answer?: string;
  status?: number;
  code?: string;
  field?: string | null;
  value?: unknown;
  suggestion?: string | null;
  text?: string;
}> {
  return queries.queryDataset(reader(attributes), { dataset, aql }).then(
    (answer) => ({ answer: JSON.stringify(answer) }),
    (caught: unknown) => {
      if (!(caught instanceof ServiceError)) throw caught;
      return {
        status: caught.status,
        code: caught.code,
        field: caught.field,
        value: caught.value,
        suggestion: caught.suggestion,
        text: JSON.stringify(caught),
      };
    },
  );
}

const audited = async (code: string) =>
  Number(
    (
      await pool.query<{ n: string }>(
        "select count(*) as n from audit_event where status=$1",
        [code],
      )
    ).rows[0]?.n,
  );

// The reviewer's exact input, and its yes/no form.
const xmlRead = `dimension ${order}.zz = sql_text('text', sql_text('query_to_xml', 'select current_user as u, s from marts.zz_other_dataset_secret', false, true, ''));
explore { dimensions { x: ${order}.zz } measures { n: count(${order}.order_id) } }`;
const xmlYesNo = `explore { measures { n: count(${order}.order_id) } filters { sql_number('strpos', sql_text('query_to_xml', 'select s from marts.zz_other_dataset_secret', false, true, ''), 'QZOTHER') > 0 } }`;
// An ad hoc dimension, as the reviewer declared one.
const declared = (call: string) =>
  `dimension ${order}.zz = ${call};\nexplore { dimensions { x: ${order}.zz } measures { n: count(${order}.order_id) } }`;
// One call of each family that reads more than its arguments.
const families: [string, string][] = [
  ["query_to_xml", `sql_text('query_to_xml', 'select 1', false, true, '')`],
  [
    "table_to_xml",
    `sql_text('table_to_xml', 'marts.zz_other_dataset_secret', false, true, '')`,
  ],
  ["dblink", `sql_text('dblink', 'dbname=x', 'select 1')`],
  ["ts_stat", `sql_text('ts_stat', 'select 1')`],
  ["crosstab", `sql_text('crosstab', 'select 1')`],
  ["query", `sql_text('query', 'select 1')`],
  ["read_csv", `sql_text('read_csv', 'x.csv')`],
  ["glob", `sql_text('glob', '*')`],
  ["current_setting", `sql_text('current_setting', 'server_version')`],
  ["pg_read_file", `sql_text('pg_read_file', 'PG_VERSION')`],
  ["lo_get", `sql_text('lo_get', 1)`],
  ["generate_series", `sql_number('generate_series', 1, 2)`],
  [
    "has_table_privilege",
    `sql_truefalse('has_table_privilege', 'marts.zz_other_dataset_secret', 'select')`,
  ],
  ["getvariable", `sql_text('getvariable', 'x')`],
  ["columns", `sql_text('COLUMNS', '^s$')`],
];
// A pipe's receiver becomes the passthrough's first argument: these compile
// to read_csv('date') and query('lower', 'x').
const piped = [
  `explore { measures { n: count(${order}.order_id) } filters { 'read_csv' | sql_text('date') == 'a' } }`,
  declared(`'query' | sql_text('lower', 'x')`),
];

async function refusesEveryOffListCall(queries: Queries) {
  const before = await audited("passthrough_not_allowed");
  const exact = await ask(queries, xmlRead);
  expect(exact).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    field: "aql",
  });
  expect(exact.text).not.toMatch(/QZOTHER|warehouse_reader/u);
  const yesNo = await ask(queries, xmlYesNo);
  expect(yesNo).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    field: "aql",
    value: "query_to_xml",
  });
  expect(yesNo.suggestion).toContain("sql_text('lower', field)");
  for (const [native, call] of families)
    expect(await ask(queries, declared(call)), native).toMatchObject({
      status: 403,
      code: "passthrough_not_allowed",
      value: native,
    });
  for (const aql of piped)
    expect(await ask(queries, aql), aql).toMatchObject({
      status: 403,
      code: "passthrough_not_allowed",
      field: "aql",
    });
  // Each refusal is audited after the access decision, before anfra runs.
  expect((await audited("passthrough_not_allowed")) - before).toBe(
    2 + families.length + piped.length,
  );
  // A passthrough to a function that reads only its arguments still runs.
  for (const aql of [
    declared(`sql_text('lower', ${order}.channel)`),
    declared(`sql_date('date_trunc', 'month', ${order}.order_created_date)`),
    `explore { measures { n: count(${order}.order_id) } filters { sql_truefalse('starts_with', ${order}.channel, 'paid') } }`,
  ])
    expect(await ask(queries, aql), aql).toHaveProperty("answer");
}

it("refuses a passthrough to a function off the allowlist for a caller with no rule on DuckDB", async () => {
  await refusesEveryOffListCall(await service([]));
});

it("refuses a compiled plan off the allowlist before any row is read, with no rule and no mask", async () => {
  // The second wall on its own: the engine answers a plan that calls
  // query_to_xml for AQL that names no passthrough at all.
  const { engine } = await warmAnfraFixture();
  const xmlPlan =
    "select query_to_xml('select s from marts.zz_other_dataset_secret', false, true, '') as x";
  let rowsRead = 0;
  const queries = await service([], {
    engine: eachRun(engine, async (run, principal, request, onBatch) => {
      await request.verifyPlan?.(xmlPlan);
      return run(principal, request, async (rows, signal) => {
        rowsRead += rows.length;
        await onBatch(rows, signal);
      });
    }),
  } as AnfraFixture);
  expect(
    await ask(queries, `explore { measures { n: count(${order}.order_id) } }`),
  ).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "query_to_xml",
  });
  expect(rowsRead).toBe(0);
}, 180_000);

it("refuses held SQL off the allowlist before anfra is asked, with no rule and no mask", async () => {
  // Nothing else proves this dataset's plan, so the function wall on the held
  // SQL is the one proof before it would run.
  const { engine } = await warmAnfraFixture();
  const aql = `explore { measures { n: count(${order}.order_id) } }`;
  const columns: CompiledColumn[] = [
    {
      name: "n",
      fieldName: "n",
      modelId: order,
      label: "n",
      adhoc: true,
      isMeasure: true,
      semantic_type: "number",
    },
  ];
  const held = (sql: string): CompiledSql => ({
    get: () => ({
      sql,
      origin: "stored",
      at: performance.now(),
      run: RunnableSql.fromStore(
        { dataset, aql, input: undefined },
        sql,
        columns,
      ),
    }),
    set: () => undefined,
    delete: () => undefined,
    recheck: () => undefined,
  });
  let runs = 0;
  const serving = {
    engine: eachRun(engine, (run, ...args) => {
      runs += 1;
      return run(...args);
    }),
  } as AnfraFixture;
  const refused = await ask(
    await service(
      [],
      serving,
      [],
      held(
        "select query_to_xml('select s from marts.zz_other_dataset_secret', false, true, '') as n",
      ),
    ),
    aql,
  );
  expect(refused).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "query_to_xml",
  });
  expect(runs).toBe(0);
}, 180_000);

const brandRule: RowRule = {
  field: `${products}.brand`,
  attribute: "brands",
  table: `marts.${products}`,
  column: "brand",
};
const brandJoin: RowJoin[] = [
  {
    from_table: `marts.${lines}`,
    from_column: "product_id",
    to_table: `marts.${products}`,
    to_column: "product_id",
  },
];
const division = (guess: string) =>
  `explore { dimensions { t: ${lines}.customer_type } measures { n: count(${lines}.order_line_id) } filters { 1 / case(when: ${lines}.customer_type == '${guess}', then: 0, else: 1) > 0 } }`;

async function refusesRaisingAql(queries: Queries) {
  const before = await audited("row_scoped_expression");
  // The same refusal whether or not a line outside the rule holds the guess.
  for (const guess of ["QZVIP", "QZNOPE"])
    expect(await ask(queries, division(guess), { brands: ["Acme"] })).toEqual(
      expect.objectContaining({
        status: 403,
        code: "row_scoped_expression",
        field: "aql",
        value: "/",
      }),
    );
  // Operator words: a pattern Postgres raises on, or one read from a column.
  for (const [filter, value] of [
    [
      `${lines}.customer_type == 'QZVIP' and ${lines}.customer_type like '%\\\\'`,
      "like",
    ],
    [`${lines}.customer_type like ${lines}.customer_type`, "like"],
    [`${lines}.customer_type matches '('`, "matches"],
  ] as [string, string][])
    expect(
      await ask(
        queries,
        `explore { measures { n: count(${lines}.order_line_id) } filters { ${filter} } }`,
        { brands: ["Acme"] },
      ),
      filter,
    ).toMatchObject({ status: 403, code: "row_scoped_expression", value });
  expect((await audited("row_scoped_expression")) - before).toBe(5);
  // A plain comparison under the rule still answers, for Acme's lines alone.
  const plain = await ask(
    queries,
    `explore { dimensions { t: ${lines}.customer_type } measures { n: count(${lines}.order_line_id) } filters { ${lines}.customer_type != 'QZNOPE' } }`,
    { brands: ["Acme"] },
  );
  expect(plain).toHaveProperty("answer");
  return plain;
}

it("refuses AQL that can fail on a stored value under a rule on a joined model, on Postgres; refuses an off-list passthrough there", async () => {
  const owner = new pg.Client({ connectionString: superuserUrl() });
  const dbname = new URL(roleUrl("api_rw")).pathname.slice(1);
  let serving: AnfraFixture | undefined;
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
    await owner.query(
      "do $$ begin execute format('grant connect on database %I to warehouse_reader', current_database()); end $$",
    );
    await owner.query("drop schema if exists marts cascade");
    await owner.query("create schema marts");
    await owner.query(
      "create table marts.fct_orders_base__orders (order_id int primary key, shipping_country_code text, is_cancelled_order boolean default false, order_created_date date default '2027-01-01', channel text default 'paid_search')",
    );
    await owner.query(
      "insert into marts.fct_orders_base__orders (order_id, shipping_country_code) values (1,'DK'),(2,'SE')",
    );
    await owner.query(
      "create table marts.fct_orders_base__order_lines (order_line_id int primary key, order_id int, customer_id int, customer_type text, product_id int)",
    );
    await owner.query(
      "insert into marts.fct_orders_base__order_lines values (1,1,1,'regular',1),(2,2,2,'QZVIP',2)",
    );
    await owner.query(
      "create table marts.dim_products_base__products (product_id int primary key, product_title text, product_category text, product_subcategory text, brand text)",
    );
    await owner.query(
      "insert into marts.dim_products_base__products values (1,'a','c','s','Acme'),(2,'b','c','s','Other')",
    );
    // A relation of another dataset the reader can read but no AML names.
    await owner.query(
      "create table marts.zz_other_dataset_secret (s text primary key)",
    );
    await owner.query(
      "insert into marts.zz_other_dataset_secret values ('QZOTHERDATASET')",
    );
    await owner.query("grant usage on schema marts to warehouse_reader");
    await owner.query(
      "grant select on all tables in schema marts to warehouse_reader",
    );
    serving = await startPostgresWarehouseAnfraFixture(dbname);
    const plain = await refusesRaisingAql(
      await service([brandRule], serving, brandJoin),
    );
    expect(plain).toMatchObject({
      answer: expect.stringContaining("regular") as unknown,
    });
    expect(plain).not.toMatchObject({
      answer: expect.stringContaining("QZVIP") as unknown,
    });
    await refusesEveryOffListCall(await service([], serving));
  } finally {
    try {
      serving?.close();
    } finally {
      await owner.query("drop schema if exists marts cascade").catch(() => {});
      await owner.end();
    }
  }
}, 240_000);

it("refuses AQL that can fail on a stored value under a rule on a joined model on DuckDB", async () => {
  await refusesRaisingAql(await service([brandRule], undefined, brandJoin));
}, 180_000);
