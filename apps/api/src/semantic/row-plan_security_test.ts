import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "../services/ui.js";
import pg from "pg";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type AnfraFixture,
  fixtureSemanticDigest,
  SOURCE_READER,
  createSourceReader,
  startPostgresWarehouseAnfraFixture,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  BASE,
  pool,
  authorizer,
  migrator,
} from "../../test/service-account.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import type { Principal } from "../access/principal.js";
import {
  visibleEntityKeys,
  type RowRule,
  type RowJoin,
} from "../services/row-scope.js";
import { verifyRowPlan } from "./row-plan.js";
let fixture: Awaited<ReturnType<typeof alertFixture>>;
let closeFixture: (() => Promise<void>) | undefined;
beforeAll(async () => {
  fixture = await alertFixture();
  closeFixture = () => fixture.close();
}, 180_000);
afterAll(async () => {
  await closeFixture?.();
});
const order = "fct_orders_base__orders";
const line = "fct_orders_base__order_lines";
const dataset = "ecommerce_sales";
const joins = [
  {
    from_table: "marts." + line,
    from_column: "order_id",
    to_table: "marts." + order,
    to_column: "order_id",
  },
];
const country = {
  field: order + ".shipping_country_code",
  attribute: "markets",
  table: "marts." + order,
  column: "shipping_country_code",
};
const channel = {
  field: order + ".channel",
  attribute: "channels",
  table: "marts." + order,
  column: "channel",
};
const reader = (attributes: Principal["attributes"]): Principal => ({
  kind: "person",
  id: "same-row-policy-reader",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes,
});
async function services(
  rules: RowRule[],
  serving?: Awaited<ReturnType<typeof warmAnfraFixture>>,
  relationships: RowJoin[] = joins,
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
    rowJoins: () => relationships,
  };
  return {
    catalog,
    queries: createQueryService({
      ui: DEFAULT_UI,
      pool,
      results: createQueryResultStore(pool),
      catalog,
      authorizer,
      audit: fixture.audit,
      engine,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      publicBaseUrl: new URL(BASE),
    }),
  };
}
it("binds two countries to the same user and refuses its prior result handle after reassignment", async () => {
  const { queries } = await services([country]);
  const aql = `explore { dimensions { country: ${country.field} } }`;
  const dk = await queries.queryDataset(reader({ markets: ["DK"] }), {
    dataset,
    aql,
  });
  const se = await queries.queryDataset(reader({ markets: ["SE"] }), {
    dataset,
    aql,
  });
  expect(dk.result.records).toEqual([["DK"]]);
  expect(se.result.records).toEqual([["SE"]]);
  await expect(
    queries.readQueryPage(reader({ markets: ["SE"] }), dk.result_id, {}),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    queries.queryDataset(reader({}), { dataset, aql }),
  ).rejects.toMatchObject({ status: 404 });
});
it("limits a nongeographic sales channel and applies assigned scope to numeric entity keys", async () => {
  const aql = `explore { dimensions { channel: ${channel.field}, id: ${order}.order_id } }`;
  const unrestricted = await (
    await services([])
  ).queries.queryDataset(reader({}), {
    dataset,
    aql,
    limit: 1000,
    page_size: 1000,
  });
  const first = unrestricted.result.records[0];
  const other = unrestricted.result.records.find(
    ([value]) => value !== first?.[0],
  );
  if (!first || !other || typeof first[0] !== "string")
    throw new Error("Missing two fixture channels");
  const keys = [first[1], other[1]].map((value: unknown) => {
    if (
      typeof value !== "string" &&
      !(typeof value === "number" && Number.isSafeInteger(value))
    )
      throw new Error("Missing numeric fixture key");
    return typeof value === "number" ? value.toString() : value;
  });
  const { queries, catalog } = await services([channel]);
  const allowed = await visibleEntityKeys(
    queries,
    catalog,
    reader({ channels: [first[0]] }),
    [dataset],
    order + ".order_id",
    keys,
  );
  expect([...allowed]).toEqual([keys[0]]);
});
it("requires the published and API row declarations to agree before any scoped read", async () => {
  const { queries } = await services([country]);
  const principal = reader({ markets: ["DK"] });
  const input = {
    dataset,
    aql: `explore { dimensions { country: ${country.field} } }`,
  };
  const first = await queries.queryDataset(principal, input);
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{semantic_source_digest}',to_jsonb($1::text)) where id=$2",
    ["0".repeat(64), `dataset:${dataset}`],
  );
  try {
    await expect(queries.queryDataset(principal, input)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      queries.readQueryPage(principal, first.result_id, {}),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{semantic_source_digest}',to_jsonb($1::text)) where id=$2",
      [fixtureSemanticDigest(), `dataset:${dataset}`],
    );
  }
});
it("checks a declared relationship before aggregating order lines for an assigned order field", async () => {
  const { queries } = await services([country]);
  const aql = `explore { dimensions { country: ${country.field} } measures { amount: sum(${line}.quantity) } }`;
  const both = await queries.queryDataset(reader({ markets: ["DK", "SE"] }), {
    dataset,
    aql,
  });
  const dk = await queries.queryDataset(reader({ markets: ["DK"] }), {
    dataset,
    aql,
  });
  expect(both.result.records.map(([value]) => value).sort()).toEqual([
    "DK",
    "SE",
  ]);
  expect(dk.result.records).toEqual(
    both.result.records.filter(([value]) => value === "DK"),
  );
});
it("holds a table's opened rows to the assigned rows, and refuses them over a one-to-many join it cannot prove", async () => {
  const { queries } = await services([country]);
  const parts = `channel: ${channel.field}, type: ${order}.customer_type`;
  const measures = `measures { orders: count(${order}.order_id) }`;
  const both = await queries.queryDataset(reader({ markets: ["DK", "SE"] }), {
    dataset,
    aql: `explore { dimensions { country: ${country.field}, ${parts} } ${measures} }`,
  });
  const dk = await queries.queryDataset(reader({ markets: ["DK"] }), {
    dataset,
    aql: `explore { dimensions { ${parts} } ${measures} }`,
  });
  const sorted = (rows: unknown[][]) =>
    rows.map((row) => JSON.stringify(row)).sort();
  expect(dk.result.records.length).toBeGreaterThan(0);
  expect(sorted(dk.result.records)).toEqual(
    sorted(
      both.result.records
        .filter(([value]) => value === "DK")
        .map((row) => row.slice(1)),
    ),
  );
  // Each order can hold several quantities: the finer level is on the many side.
  await expect(
    queries.queryDataset(reader({ markets: ["DK"] }), {
      dataset,
      aql: `explore { dimensions { channel: ${channel.field}, quantity: ${line}.quantity } ${measures} }`,
    }),
  ).rejects.toMatchObject({
    status: 403,
    code: "forbidden",
    // A file with an open row knows the refusal of its parts by this field.
    field: "row_rules",
    message: "The semantic query could not prove every row restriction.",
  });
});
it("filters related facts before independent and grouped measures in a real PostgreSQL warehouse", async () => {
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
    await owner.query(createSourceReader);
    await owner.query(
      `do $$ begin execute format('grant connect on database %I to ${SOURCE_READER}', current_database()); end $$`,
    );
    await owner.query("create schema marts");
    await owner.query(
      "create table marts.fct_orders_base__orders (order_id int primary key, shipping_country_code text, is_cancelled_order boolean default false)",
    );
    await owner.query(
      "create table marts.fct_orders_base__order_lines (order_id int, quantity integer)",
    );
    await owner.query(
      "insert into marts.fct_orders_base__orders values (1,'DK'),(2,'SE')",
    );
    await owner.query(
      "insert into marts.fct_orders_base__order_lines values (1,5),(1,7),(2,3)",
    );
    await owner.query(
      "alter table marts.fct_orders_base__orders add column order_created_date date default '2027-01-01', add column channel text default 'paid_search'",
    );
    await owner.query(
      "create table marts.dim_ecommerce_high_level__countries (shipping_country_code text primary key)",
    );
    await owner.query(
      "insert into marts.dim_ecommerce_high_level__countries values ('DK'),('SE')",
    );
    await owner.query(
      "create table marts.dim_ecommerce_high_level__channels (channel text primary key)",
    );
    await owner.query(
      "insert into marts.dim_ecommerce_high_level__channels values ('paid_search')",
    );
    await owner.query(
      "create table marts.dim_ecommerce_high_level__dates (calendar_date date primary key, is_within_order_history boolean)",
    );
    await owner.query(
      "insert into marts.dim_ecommerce_high_level__dates values ('2027-01-01',true)",
    );
    await owner.query(
      "create table marts.fct_planning_base__daily_targets (daily_target_sk text primary key, metric_name text, series text, target_date date, shipping_country_code text, channel text, target_value decimal(18,4), dimension_name text, dimension_value text)",
    );
    await owner.query(
      "insert into marts.fct_planning_base__daily_targets values ('dk','number_of_orders','budget','2027-01-01','DK',null,100,'country','DK'),('se','number_of_orders','budget','2027-01-01','SE',null,200,'country','SE'),('unallocated','number_of_orders','budget','2027-01-01',null,'paid_search',300,'channel','paid_search')",
    );
    await owner.query(`grant usage on schema marts to ${SOURCE_READER}`);
    await owner.query(
      `grant select on all tables in schema marts to ${SOURCE_READER}`,
    );
    serving = await startPostgresWarehouseAnfraFixture(dbname);
    const { queries } = await services([country], serving);
    const amount = `amount: sum(${line}.quantity)`;
    const count = `line_count: count(${line}.quantity)`;
    for (const [market, otherMarket, total, lines] of [
      ["DK", "SE", "12", "2"],
      ["SE", "DK", "3", "1"],
    ] as const) {
      const principal = reader({ markets: [market] });
      const byCountry = await queries.queryDataset(principal, {
        dataset,
        aql: `explore { dimensions { country: ${country.field} } measures { ${amount} } }`,
      });
      expect(byCountry.result.records).toEqual([[market, total]]);
      const query = (measures: string) =>
        queries.queryDataset(principal, {
          dataset,
          aql: `explore { measures { ${measures} } }`,
        });
      const singleAmount = await query(amount);
      const singleCount = await query(count);
      const grouped = await query(`${amount}, ${count}`);
      expect(grouped.result.fields).toEqual(["amount", "line_count"]);
      expect(grouped.result.records.map((row) => row.map(String))).toEqual([
        [total, lines],
      ]);
      expect(grouped.result.records).toEqual([
        [
          singleAmount.result.records[0]?.[0],
          singleCount.result.records[0]?.[0],
        ],
      ]);
      await expect(
        queries.readQueryPage(
          reader({ markets: [otherMarket] }),
          grouped.result_id,
          {},
        ),
      ).rejects.toMatchObject({ status: 404 });
    }
    const countryModel = "dim_ecommerce_high_level__countries";
    const planModel = "fct_planning_base__daily_targets";
    const sharedRule = {
      ...country,
      field: `${countryModel}.shipping_country_code`,
      table: `marts.${countryModel}`,
    };
    const scoped = await services([sharedRule], serving, [
      ...joins,
      ...[order, planModel].map((model) => ({
        from_table: `marts.${model}`,
        from_column: "shipping_country_code",
        to_table: `marts.${countryModel}`,
        to_column: "shipping_country_code",
      })),
      ...[order, planModel].map((model) => ({
        from_table: `marts.${model}`,
        from_column: model === order ? "order_created_date" : "target_date",
        to_table: "marts.dim_ecommerce_high_level__dates",
        to_column: "calendar_date",
      })),
      {
        from_table: `marts.${planModel}`,
        from_column: "channel",
        to_table: "marts.dim_ecommerce_high_level__channels",
        to_column: "channel",
      },
    ]);
    const principal = reader({ markets: ["DK"] });
    // The conformed country rule proves actuals read through the dimension.
    const actualByCountry = await scoped.queries.queryDataset(principal, {
      dataset,
      aql: `explore { dimensions { country: ${sharedRule.field} } measures { n: count(${order}.order_id) } }`,
    });
    expect(
      actualByCountry.result.records.map((row) => row.map(String)),
    ).toEqual([["DK", "1"]]);
    // An undated plan scans only daily targets, which reach the country
    // dimension, so the verifier proves it. SE's plan (200) and the plan
    // with no country (300) never reach the DK reader, in total or by country.
    const planByCountry = await scoped.queries.queryDataset(principal, {
      dataset,
      aql: `explore { dimensions { country: ${sharedRule.field} } measures { plan_number_of_orders } }`,
    });
    expect(
      planByCountry.result.records.map(([key, value]) => [key, Number(value)]),
    ).toEqual([["DK", 100]]);
    const planTotal = await scoped.queries.queryDataset(principal, {
      dataset,
      aql: "explore { measures { plan_number_of_orders } }",
    });
    expect(planTotal.result.records.map(([value]) => Number(value))).toEqual([
      100,
    ]);
    // Three more accepted shapes are pinned, because a compile change in anfra
    // or the verifier would otherwise go unseen. Each stays inside the DK scope.
    const plan = planModel;
    const planNullCountry = await scoped.queries.queryDataset(principal, {
      dataset,
      aql: `explore { measures { n: sum(${plan}.target_value) | where(${plan}.shipping_country_code is null) } }`,
    });
    // The 300 plan has no country, so a DK reader gets 0 or nothing, never it.
    expect(
      planNullCountry.result.records.map(([value]) => Number(value ?? 0)),
    ).not.toContain(300);
    expect(
      planNullCountry.result.records.every(
        ([value]) => Number(value ?? 0) === 0,
      ),
    ).toBe(true);
    const planByValue = await scoped.queries.queryDataset(principal, {
      dataset,
      aql: `explore { dimensions { value: ${plan}.dimension_value } measures { plan_number_of_orders } }`,
    });
    expect(
      planByValue.result.records.map(([key, value]) => [key, Number(value)]),
    ).toEqual([["DK", 100]]);
    const planByTargetDate = await scoped.queries.queryDataset(principal, {
      dataset,
      aql: `explore { dimensions { day: ${plan}.target_date } measures { plan_number_of_orders } }`,
    });
    expect(
      planByTargetDate.result.records.map(([key, value]) => [
        (key as string).slice(0, 10),
        Number(value),
      ]),
    ).toEqual([["2027-01-01", 100]]);
    // The calendar and channel dimensions do not reach the country dimension,
    // and actual and plan aggregates in one plan are unproven, so the verifier
    // refuses these before any row is read. Widening it needs its own review.
    for (const aql of [
      `explore { dimensions { country: ${sharedRule.field} } measures { number_of_orders, plan_number_of_orders } }`,
      "explore { dimensions { channel: dim_ecommerce_high_level__channels.channel } measures { plan_number_of_orders } }",
      "explore { dimensions { day: dim_ecommerce_high_level__dates.calendar_date } measures { plan_number_of_orders } }",
      "explore { dimensions { day: dim_ecommerce_high_level__dates.calendar_date } measures { number_of_orders } }",
    ])
      await expect(
        scoped.queries.queryDataset(principal, { dataset, aql }),
      ).rejects.toMatchObject({ status: 403 });
  } finally {
    try {
      serving?.close();
    } finally {
      await owner.end();
    }
  }
}, 120_000);
it("refuses plans whose scan or join is outside the declared rule", async () => {
  const r = { ...country, values: ["DK"] };
  const from = `from marts.${order} o where `;
  await expect(
    verifyRowPlan(
      `select count(*) ${from} o.shipping_country_code='DK'`,
      [r],
      joins,
    ),
  ).resolves.toBeUndefined();
  const inner = `select count(*) as n ${from} o.shipping_country_code='DK'`;
  await expect(
    verifyRowPlan(
      `with scoped as (${inner}) select scoped.n,1 as source_check from scoped`,
      [r],
      joins,
    ),
  ).resolves.toBeUndefined();
  for (const sql of [
    `with scoped as (${inner}) select scoped.n from scoped, marts.${line}`,
    `with scoped as (select count(*) as n from marts.${order}) select scoped.n from scoped`,
    `select count(*) ${from} o.shipping_country_code='DK' or o.channel='web'`,
    `select (select count(*) from marts.${line}) ${from} o.shipping_country_code='DK'`,
    `select count(*) from marts.${order} o join marts.${line} l on o.order_id=l.product_id where o.shipping_country_code='DK'`,
    `select count(*) from marts.${"a".repeat(64)} o where o.shipping_country_code='DK'`,
    `select count(*) ${from} o.shipping_country_code in ('DK','SE')`,
  ])
    await expect(verifyRowPlan(sql, [r], joins)).rejects.toMatchObject({
      status: 403,
    });
});

it("proves a country scope on plan totals and breakdowns without allowing another country's plan", async () => {
  const plans = "marts.fct_planning_base__daily_targets";
  const countries = "marts.dim_ecommerce_high_level__countries";
  const rule = {
    field: "dim_ecommerce_high_level__countries.shipping_country_code",
    attribute: "markets",
    table: countries,
    column: "shipping_country_code",
    values: ["DK"],
  };
  const relationships = [
    {
      from_table: plans,
      from_column: "shipping_country_code",
      to_table: countries,
      to_column: "shipping_country_code",
    },
    {
      from_table: plans,
      from_column: "target_date",
      to_table: "marts.dim_ecommerce_high_level__dates",
      to_column: "calendar_date",
    },
  ];
  const joined = `from ${plans} p left join ${countries} c on p.shipping_country_code=c.shipping_country_code`;
  for (const sql of [
    `select sum(p.target_value) ${joined} where c.shipping_country_code='DK'`,
    `select c.shipping_country_code,sum(p.target_value) ${joined} where c.shipping_country_code='DK' group by c.shipping_country_code`,
    `select p.channel,sum(p.target_value) ${joined} where c.shipping_country_code='DK' group by p.channel`,
  ])
    await expect(
      verifyRowPlan(sql, [rule], relationships),
    ).resolves.toBeUndefined();
  for (const sql of [
    `select sum(p.target_value) from ${plans} p`,
    `select sum(p.target_value) ${joined} where c.shipping_country_code in ('DK','SE')`,
    `select sum(p.target_value) ${joined} where c.shipping_country_code='DK' or p.shipping_country_code is null`,
    // A dated plan joins the calendar, which does not reach the country
    // dimension: not provable yet.
    `select sum(p.target_value) ${joined} left join marts.dim_ecommerce_high_level__dates d on p.target_date=d.calendar_date where c.shipping_country_code='DK' and d.calendar_date is not null`,
  ])
    await expect(
      verifyRowPlan(sql, [rule], relationships),
    ).rejects.toMatchObject({ status: 403 });
});

it("proves a kept answer's plan again for each row-scoped ask, before any row leaves", async () => {
  const serving = await warmAnfraFixture();
  let runs = 0;
  const counted = {
    ...serving,
    engine: eachRun(serving.engine, (run, ...args) => {
      runs++;
      return run(...args);
    }),
  };
  const rule = { ...country };
  const { queries } = await services([rule], counted);
  const aql = `explore { dimensions { country: ${country.field} } }`;
  const dk = reader({ markets: ["DK"] });
  expect(
    (await queries.queryDataset(dk, { dataset, aql })).result.records,
  ).toEqual([["DK"]]);
  // The same scope again is a hit: the kept answer serves, anfra runs nothing.
  expect(
    (await queries.queryDataset(dk, { dataset, aql })).result.records,
  ).toEqual([["DK"]]);
  expect(runs).toBe(1);
  // The rule now names a column the kept plan never filters. The joined
  // input is the same, so the ask is a hit, and its own row-plan proof
  // refuses the kept SQL before any row leaves.
  rule.column = "channel";
  await expect(
    queries.queryDataset(dk, { dataset, aql }),
  ).rejects.toMatchObject({
    status: 403,
    code: "forbidden",
    message: "The semantic query could not prove every row restriction.",
  });
  expect(runs).toBe(1);
});
