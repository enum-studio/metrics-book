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
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import type { Principal } from "../access/principal.js";
import type { RowJoin, RowRule } from "./row-scope.js";
import { ServiceError } from "./service-error.js";

// anfra's own error reaches the caller in detail (semantic/engine-errors.ts),
// but never a stored value or a row-rule value the caller did not send.
let fixture: Awaited<ReturnType<typeof alertFixture>>;
beforeAll(async () => {
  fixture = await alertFixture();
}, 180_000);
afterAll(async () => fixture.close());

const order = "fct_orders_base__orders";
const dataset = "ecommerce_sales";
const countryField = `${order}.shipping_country_code`;
const country: RowRule = {
  field: countryField,
  attribute: "markets",
  table: `marts.${order}`,
  column: "shipping_country_code",
};
const reader = (attributes: Principal["attributes"]): Principal => ({
  kind: "person",
  id: "engine-errors-reader",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes,
});

async function service(
  rules: RowRule[],
  serving?: AnfraFixture,
  joins: RowJoin[] = [],
) {
  const { engine } = serving ?? (await warmAnfraFixture());
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}',to_jsonb($1::boolean)) where id=$2",
    [rules.length > 0, `dataset:${dataset}`],
  );
  const catalog = {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    rowRules: () => rules,
    rowJoins: () => joins,
  };
  return createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog,
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
  });
}

type Queries = Awaited<ReturnType<typeof service>>;
type QueryInput = Parameters<Queries["queryDataset"]>[1]["input"];

async function refusal(
  rules: RowRule[],
  attributes: Principal["attributes"],
  aql: string,
  queries?: Queries,
  input?: QueryInput,
): Promise<ServiceError> {
  queries ??= await service(rules);
  const error: unknown = await queries
    .queryDataset(reader(attributes), { dataset, aql, input })
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  if (!(error instanceof ServiceError))
    throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

it("passes DuckDB's parse error without the stored value it could not read", async () => {
  const aql = `explore { dimensions { c: ${countryField} } measures { n: count(${order}.order_id) } filters { sql_datetime('strptime', ${countryField}, '%Y') > @2020-01-01 } }`;
  const error = await refusal([], {}, aql);
  expect(error).toMatchObject({ status: 400, code: "engine_query_failed" });
  const message = error.detail?.message ?? "";
  // anfra 0.24.0 on DuckDB: `Could not parse string "SE" according to
  // format specifier "%Y"\nSE\n^`; the substance stays, the value goes.
  expect(message).toContain("Could not parse string");
  expect(message).toContain('format specifier "%Y"');
  expect(message).toContain('"[value]"');
  expect(message).not.toMatch(/\b(?:DK|SE|NO|DE|US|GB|FI)\b/u);
});

it("names the caller's own wrong AQL and never a row-rule value", async () => {
  const error = await refusal(
    [country],
    { markets: ["QZSECRET"] },
    `explore { dimensions { c: ${countryField} } filters { ${countryField} == } }`,
  );
  expect(error).toMatchObject({ status: 400, code: "invalid_query" });
  expect(error.detail?.message).toContain("Syntax error.");
  expect(error.detail?.message).toContain(`${countryField} == }`);
  expect(JSON.stringify(error.detail)).not.toContain("QZSECRET");
});

// A passthrough under row rules (H2, 2026-12-06). With a rule on a joined
// model, Postgres ran `sql_date('date', orders.misc)` on an order of another
// region and its error quoted that order's value; the result alone was an
// oracle before engine detail existed. A rule on the queried model gives the
// planner the same freedom to evaluate the call first. Refused before anfra.
const dim = "dim_ecommerce_high_level__countries";
const joinedRule: RowRule = {
  field: `${dim}.shipping_country_code`,
  attribute: "markets",
  table: `marts.${dim}`,
  column: "shipping_country_code",
};
const joinedRelationships: RowJoin[] = [
  {
    from_table: `marts.${order}`,
    from_column: "shipping_country_code",
    to_table: `marts.${dim}`,
    to_column: "shipping_country_code",
  },
];
const relationshipText =
  "Relationship not found. Cannot resolve relationship between selected fields ";
const quotingAql = `explore { measures { n: count(${order}.order_id) } filters { sql_date('date', sql_text('replace', ${countryField}, 'S', '${relationshipText}S')) > @2020-01-01 } }`;
const passthroughs: [string, string, string?][] = [
  [
    "a filter",
    `explore { dimensions { c: ${countryField} } measures { n: count(${order}.order_id) } filters { sql_date('date', ${countryField}) > @2020-01-01 } }`,
  ],
  [
    "a breakdown",
    `explore { dimensions { d: sql_date('date', ${countryField}) } measures { n: count(${order}.order_id) } }`,
  ],
  [
    "a measure",
    `explore { measures { n: agg_number('max', sql_number('length', ${countryField})) } }`,
  ],
  ["a filter quoting anfra's words", quotingAql],
  [
    "query input",
    `explore { measures { n: count(${order}.order_id) } }`,
    `sql_truefalse('starts_with', ${countryField}, 'S')`,
  ],
];

async function refusesEveryPassthrough(queries: Queries, rules: RowRule[]) {
  const before = await pool.query<{ n: string }>(
    "select count(*) as n from audit_event where status='row_scoped_passthrough'",
  );
  for (const [where, aql, condition] of passthroughs) {
    const error = await refusal(
      rules,
      { markets: ["DK"] },
      aql,
      queries,
      condition === undefined
        ? undefined
        : {
            filters: [],
            conditions: [{ expr: condition }],
            sorts: [],
            dateDrills: [],
          },
    );
    expect(error, where).toMatchObject({
      status: 403,
      code: "row_scoped_passthrough",
      field: condition === undefined ? "aql" : "input.conditions[0].expr",
    });
    expect(error.suggestion, where).toContain("typed functions");
    expect(error.detail, where).toBeUndefined();
  }
  // Each refusal is audited after the access decision, as anfra's would be.
  const after = await pool.query<{ n: string }>(
    "select count(*) as n from audit_event where status='row_scoped_passthrough'",
  );
  expect(Number(after.rows[0]?.n) - Number(before.rows[0]?.n)).toBe(
    passthroughs.length,
  );
}

it("refuses a passthrough under a row rule on the queried or a joined model on DuckDB", async () => {
  await refusesEveryPassthrough(await service([country]), [country]);
  await refusesEveryPassthrough(
    await service([joinedRule], undefined, joinedRelationships),
    [joinedRule],
  );
});

it("refuses a passthrough under a row rule on the queried or a joined model on Postgres, and keeps a stored value with anfra's words a data source error", async () => {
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
    await owner.query("create schema marts");
    await owner.query(
      "create table marts.fct_orders_base__orders (order_id int primary key, shipping_country_code text, is_cancelled_order boolean default false, order_created_date date default '2027-01-01', channel text default 'paid_search')",
    );
    await owner.query(
      "insert into marts.fct_orders_base__orders (order_id, shipping_country_code) values (1,'DK'),(2,'SE')",
    );
    await owner.query(
      "create table marts.dim_ecommerce_high_level__countries (shipping_country_code text primary key)",
    );
    await owner.query(
      "insert into marts.dim_ecommerce_high_level__countries values ('DK'),('SE')",
    );
    await owner.query("grant usage on schema marts to warehouse_reader");
    await owner.query(
      "grant select on all tables in schema marts to warehouse_reader",
    );
    serving = await startPostgresWarehouseAnfraFixture(dbname);
    await refusesEveryPassthrough(await service([country], serving), [country]);
    await refusesEveryPassthrough(
      await service([joinedRule], serving, joinedRelationships),
      [joinedRule],
    );
    // Without row rules the passthrough runs. Postgres quotes the stored
    // value it could not read, which now holds anfra's words: it stays the
    // data source's error, never unrelated_dimensions, and the value goes.
    const error = await refusal([], {}, quotingAql, await service([], serving));
    expect(error).toMatchObject({ status: 400, code: "engine_query_failed" });
    const message = error.detail?.message ?? "";
    expect(message).toContain("invalid input syntax for type date");
    expect(message).toContain("SQLSTATE 22007");
    expect(message).not.toMatch(/\b(?:DK|SE)\b|Relationship/u);
  } finally {
    try {
      serving?.close();
    } finally {
      await owner.end();
    }
  }
}, 180_000);
