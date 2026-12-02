import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import { fixtureSemanticDigest } from "../../test/anfra-fixture.js";
import { person } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { migrator, pool } from "../../test/service-account.js";
import { createAuthorizer } from "../access/authorize.js";
import type { CatalogRecordType, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { deployRecordTypes } from "../db/migrate.js";
import { createGoalsService } from "../services/goals.js";
import type { GoalPlan } from "../services/goals-shapes.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createRecordStore } from "../services/record-store.js";
import { createRecordService } from "../services/records.js";

// The goals service reads budget records only through the record service's
// listByAttachment, which maps a reader's row rules onto split keys through
// the catalog's breakdowns. Its entered_by and budgeted answers therefore
// follow the same rows the records route shows: a DK-limited reader's budget
// is DK's split alone, never SE's split or the total.

const GROSS = "ecommerce_sales.total_gross_sales_excl_vat";
const SALES = "ecommerce_sales.total_net_sales_excl_vat";
const METRIC = "total_gross_sales_excl_vat";
const COUNTRY = "fct_orders_base__orders.shipping_country_code";
const authorizer = createAuthorizer(cerbosUrl());
let fixture: Awaited<ReturnType<typeof alertFixture>>;

// No role deletes a record, so each test reads budgets of a year of its own.
const now = new Date();
let year = now.getUTCFullYear() + 30;
const month = (offset: number) => {
  const start = new Date(Date.UTC(year, offset, 1));
  const end = new Date(Date.UTC(year, offset + 1, 0));
  return [start, end].map((day) => day.toISOString().slice(0, 10));
};
const budget: CatalogRecordType = {
  name: "budget",
  attach: {
    date: "period",
    metrics: [{ dataset: "ecommerce_sales", metric: METRIC }],
  },
  fields: [{ name: "value", type: "number", required: true, scale: 2 }],
  edit: "owner",
  owners_from: ["budget"],
  split_by: { [METRIC]: ["country"] },
};
const plan = (): GoalPlan => ({
  year,
  team: null,
  title: "Plan",
  objective: "Grow",
  root: GROSS,
  file: `goals/${String(year)}.yml`,
  tree: {
    metric: GROSS,
    direction: "higher_is_better",
    target: { kind: "budget", value: null },
    children: [],
  },
  guardrails: [],
  status: {
    at_risk: "0.98",
    off_track: "0.93",
    band: { on_track: "0.03", at_risk: "0.08" },
  },
});
const pages: PageCatalog = {
  shell: { groups: [], filters: [], exports: [], csv: true },
  pages: [],
  actions: [],
  record_types: [budget],
  connections: [],
  alert_rules: [],
  goals: [],
};

beforeAll(async () => {
  fixture = await alertFixture();
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets,attrs) values($1,'dimension','semantic','shipping_country_code','{ecommerce_sales}','{}') on conflict(id) do nothing",
    [`dimension:${COUNTRY}`],
  );
  // Gross sales is one sum over order lines joined to the orders that carry
  // the country rule, so a row-scoped read of it is proved, not refused.
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
      select $1,'metric','semantic',$2,dataset,datasets,attrs || $4::jsonb from catalog_node where id=$3
      on conflict (id) do update set attrs=excluded.attrs`,
    [
      `metric:${GROSS}`,
      METRIC,
      `metric:${SALES}`,
      JSON.stringify({
        tags: ["rollup:sum", "direction:higher_is_better", "unit:money"],
        values: {
          date: "fct_orders_base__orders.order_created_date",
          periods: ["28d"],
          period: "28d",
          compare: "none",
          grain: "day",
          breakdowns: { country: COUNTRY },
          breakdown: "none",
          matures_after_days: 0,
        },
      }),
    ],
  );
  await deployRecordTypes(roleUrl("migrator"), [budget]);
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where id=any($1::text[])", [
    [`metric:${GROSS}`, `dimension:${COUNTRY}`],
  ]);
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id='dataset:ecommerce_sales'",
  );
  await fixture.close();
});
beforeEach(async () => {
  year += 1;
  pages.goals = [plan()];
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id='dataset:ecommerce_sales'",
  );
});

/** Stores a budget record for one month of this year directly. */
async function budgetRecord(offset: number, narrow: Record<string, string>) {
  const [from, to] = month(offset);
  await migrator.query(
    `with inserted as (
      insert into record(type,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
      values('budget',$1,$2,$3,'month',$4::jsonb,'goals-splits-test','person') returning id
    ) insert into record_version(record_id,version,fields,author)
      select id,1,'{"value":1000}'::jsonb,'goals-splits-test' from inserted`,
    [METRIC, from, to, JSON.stringify(narrow)],
  );
}

/** The country rule on ecommerce_sales, published as the API image bakes it. */
async function countryRule() {
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
  );
  return {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    rowRules: (dataset: string) =>
      dataset === "ecommerce_sales"
        ? [
            {
              field: COUNTRY,
              attribute: "markets",
              table: "marts.fct_orders_base__orders",
              column: "shipping_country_code",
            },
          ]
        : [],
    rowJoins: () => [
      {
        from_table: "marts.fct_orders_base__order_lines",
        from_column: "order_id",
        to_table: "marts.fct_orders_base__orders",
        to_column: "order_id",
      },
    ],
  };
}

/**
 * Reads goals as `principal` and returns the answer with every budget record
 * narrow the goals service received from listByAttachment, its only record read.
 */
async function goalsWithBudgets(
  serving: typeof fixture.datasets,
  principal: Principal,
) {
  const runtime = fixture.withAuthorizer(authorizer, [], undefined, serving);
  const records = createRecordService({
    pool,
    authorizer,
    catalog: serving,
    audit: fixture.audit,
    recordTypes: pages.record_types,
    store: createRecordStore(pool, authorizer, pages),
    queries: runtime.queries,
  });
  const received: { metric: string; narrows: unknown[] }[] = [];
  const goals = createGoalsService({
    pages,
    catalog: runtime.catalog,
    datasets: serving,
    authorizer,
    audit: fixture.audit,
    queries: runtime.queries,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    records: {
      listByAttachment: async (...call) => {
        const answer = await records.listByAttachment(...call);
        received.push({
          metric: call[2].metric,
          narrows: answer.records.map((record) => record.narrow),
        });
        return answer;
      },
    },
    now: () => now,
  });
  const answer = await goals(
    principal,
    { year, period: String(year), split: [`${GROSS}:country`] },
    randomUUID(),
  );
  return { answer, received };
}

const denmark = (): Principal => ({
  ...person(["viewer"]),
  attributes: { markets: ["DK"] },
});

it("gives a DK-limited reader DK's split budget only, never SE's or the total", async () => {
  await budgetRecord(0, {});
  await budgetRecord(1, { country: "DK" });
  await budgetRecord(1, { country: "SE" });

  // Without a row rule the reader receives every level, and a total beside
  // the splits means the budget was not entered by one split.
  const all = await goalsWithBudgets(fixture.datasets, person(["viewer"]));
  expect(all.received).toEqual([
    {
      metric: METRIC,
      narrows: [{}, { country: "DK" }, { country: "SE" }],
    },
  ]);
  expect(all.answer.tree[0]?.split).toEqual({
    dimensions: ["country"],
    entered_by: null,
  });
  expect(all.answer.splits[0]?.budgeted).toBe(false);

  const limited = await goalsWithBudgets(await countryRule(), denmark());
  expect(limited.received).toEqual([
    { metric: METRIC, narrows: [{ country: "DK" }] },
  ]);
  expect(limited.answer.tree[0]?.split).toEqual({
    dimensions: ["country"],
    entered_by: "country",
  });
  expect(limited.answer.splits[0]?.budgeted).toBe(true);
  expect(JSON.stringify(limited.answer)).not.toContain('"SE"');
});

it("never shows a DK-limited reader a budget entered only for SE, which a reader with no row rule sees", async () => {
  await budgetRecord(1, { country: "SE" });

  const all = await goalsWithBudgets(fixture.datasets, person(["viewer"]));
  expect(all.received).toEqual([
    { metric: METRIC, narrows: [{ country: "SE" }] },
  ]);
  expect(all.answer.tree[0]?.split?.entered_by).toBe("country");
  expect(all.answer.splits[0]?.budgeted).toBe(true);

  const limited = await goalsWithBudgets(await countryRule(), denmark());
  expect(limited.received).toEqual([{ metric: METRIC, narrows: [] }]);
  expect(limited.answer.tree[0]?.split?.entered_by).toBeNull();
  expect(limited.answer.splits[0]?.budgeted).toBe(false);
});

it("never shows a DK-limited reader a total budget", async () => {
  await budgetRecord(0, {});
  const limited = await goalsWithBudgets(await countryRule(), denmark());
  expect(limited.received).toEqual([{ metric: METRIC, narrows: [] }]);
  expect(limited.answer.tree[0]?.split?.entered_by).toBeNull();
});

it("marks only the conflicted goal's budget unavailable with the code, for a row-limited reader and never for one with no rule", async () => {
  await budgetRecord(1, { country: "DK" });
  // A template copy of the metric binds the key to another field. It sits in
  // ecommerce_sales because the record read first needs the reader to query
  // every dataset holding the metric: a copy in a dataset the reader may not
  // query hides the budget before the binding is looked at.
  const copy = `template:ecommerce@1/metric:${METRIC}`;
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
      values ($1,'metric','semantic',$2,'ecommerce_sales',array['ecommerce_sales'],$3::jsonb)`,
    [
      copy,
      METRIC,
      JSON.stringify({
        values: {
          breakdowns: {
            country: "fct_orders_base__orders.billing_country_code",
          },
        },
      }),
    ],
  );
  try {
    // A reader with no row rule reads the goal as before. It reads first,
    // because the country rule marks ecommerce_sales row scoped.
    const all = await goalsWithBudgets(fixture.datasets, person(["viewer"]));
    expect(all.answer.tree[0]).toMatchObject({ unavailable: false });
    expect(all.answer.tree[0]).not.toHaveProperty("unavailable_code");
    expect(all.answer.tree[0]?.split?.entered_by).toBe("country");
    expect(all.answer.splits[0]).toMatchObject({ unavailable: false });
    expect(all.answer.splits[0]).not.toHaveProperty("unavailable_code");

    // The refusal reaches only a row-limited reader, who gets the goal back
    // with no numbers and the code, not a failed read.
    const limited = await goalsWithBudgets(await countryRule(), denmark());
    expect(limited.received).toEqual([]);
    expect(limited.answer.tree[0]).toMatchObject({
      unavailable: true,
      unavailable_code: "records.split_binding_conflict",
      so_far: null,
      target_to_date: null,
      full_target: null,
      status: null,
      split: { dimensions: ["country"], entered_by: null },
    });
    expect(limited.answer.splits[0]).toMatchObject({
      unavailable: true,
      unavailable_code: "records.split_binding_conflict",
      rows: [],
    });
    expect(JSON.stringify(limited.answer)).not.toContain('"SE"');
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [copy]);
  }
});
