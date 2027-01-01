import { z } from "zod";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { alertFixture, NOW } from "../../test/alerts-fixture.js";
import { fixtureSemanticDigest } from "../../test/anfra-fixture.js";
import { person } from "../../test/catalog-fixture.js";
import {
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import { createCatalogService } from "../services/catalog.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { deployRecordTypes } from "../db/migrate.js";
import { GoalDecimal } from "../services/goals-data.js";
import type { PageCatalog } from "../access/page-catalog.js";
import {
  createGoalsService,
  goalsAnswer,
  goalsCsv,
} from "../services/goals.js";
import type { Principal } from "../access/principal.js";
import type { GoalPlan, PlanNode } from "../services/goals-shapes.js";
import { createMetricOwnerReader } from "../services/metric-owners.js";
import { notFound, type QueryService } from "../services/query.js";
import {
  createMetricValuesService,
  type ValuesInput,
  type ValuesQueries,
} from "../services/metric-values.js";
import { createRateLimiter, type RateLimiter } from "../services/rate-limit.js";
import { createRecordService } from "../services/records.js";
import { createRecordStore } from "../services/record-store.js";
import { AuditUnavailable } from "../audit/audit-log.js";
import { exportReadPath } from "../auth/page-export-path.js";

const SALES = "ecommerce_sales.total_net_sales_excl_vat";
const HIDDEN = "ecommerce_profit.total_cost_of_goods_sold_excl_vat";
const COUNTRY = "fct_orders_base__orders.shipping_country_code";
const rules = {
  at_risk: "0.98",
  off_track: "0.93",
  band: { on_track: "0.03", at_risk: "0.08" },
};
const node = (metric: string, children: PlanNode[] = []): PlanNode => ({
  metric,
  direction: "higher_is_better",
  target: { kind: "vs_last_year", value: "0.1" },
  children,
});
const company = (): GoalPlan => ({
  year: 2026,
  team: null,
  title: "Plan",
  objective: "Grow",
  root: HIDDEN,
  file: "goals/2026.yml",
  tree: node(HIDDEN, [node(SALES)]),
  guardrails: [],
  status: rules,
});
let fixture: Awaited<ReturnType<typeof alertFixture>>;
let pages: PageCatalog;
const authorizer = createAuthorizer(cerbosUrl());

beforeAll(async () => {
  fixture = await alertFixture();
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets,attrs) values($1,'dimension','semantic','shipping_country_code','{ecommerce_sales}','{}')",
    [`dimension:${COUNTRY}`],
  );
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where id=$1", [
    `dimension:${COUNTRY}`,
  ]);
  await fixture.close();
});
beforeEach(async () => {
  await migrator.query(
    "update catalog_node set attrs=attrs || $1::jsonb where id=any($2::text[])",
    [
      JSON.stringify({
        tags: ["rollup:sum", "direction:higher_is_better", "unit:money"],
        values: {
          date: "dim_ecommerce_high_level__dates.calendar_date",
          periods: ["28d"],
          period: "28d",
          compare: "none",
          grain: "day",
          breakdowns: {
            country: COUNTRY,
            channel: "fct_orders_base__orders.channel",
          },
          breakdown: "none",
          matures_after_days: 0,
        },
      }),
      [`metric:${SALES}`, `metric:${HIDDEN}`],
    ],
  );
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id='dataset:ecommerce_sales'",
  );
  pages = {
    shell: { groups: [], filters: [], exports: [], csv: true },
    pages: [],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
    goals: [company()],
  };
});

type QueryRequest = Parameters<QueryService["queryDataset"]>;
/**
 * Runs `around` on every query a service asks for, through the stored read
 * and the read that stores nothing alike: `run` is the read it asked for.
 */
function aroundQueries(
  queries: QueryService,
  around: (request: QueryRequest, run: () => Promise<unknown>) => unknown,
) {
  const reads = queries as Required<QueryService>;
  for (const name of ["queryDataset", "queryPageDataset"] as const) {
    const read = reads[name].bind(reads) as (
      ...request: QueryRequest
    ) => Promise<unknown>;
    vi.spyOn(reads, name).mockImplementation(((...request: QueryRequest) =>
      around(request, () => read(...request))) as never);
  }
}

function application(
  serving = fixture.datasets,
  now = NOW,
  owners?: Parameters<typeof createGoalsService>[0]["owners"],
  limiter: RateLimiter = createRateLimiter(pool, {
    limit: 1000,
    windowSeconds: 86400,
  }),
  maxQueries?: number,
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
  const goals = createGoalsService({
    pages,
    catalog: runtime.catalog,
    datasets: serving,
    authorizer,
    audit: fixture.audit,
    queries: runtime.queries,
    limiter,
    records,
    owners: owners ?? createMetricOwnerReader({ pool }),
    now: () => now,
    maxQueries,
  });
  const app = createApp({
    pool,
    auth: fixture.built.auth,
    apiKeys: apiKeyRuntime(pool),
    logger,
    gitSha: "test",
    goals,
  });
  return { app, goals, reads: runtime.reads, queries: runtime.queries };
}

it("answers more concurrent metric reads than its pool holds, each catalog snapshot waiting its turn", async () => {
  // A pool of three with a short connection timeout, and Cerbos slowed, so a
  // snapshot holds its connection through each decision. Twelve reads at once
  // would wait out the pool; two snapshots at a time wait their turn instead.
  const small = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 3,
    connectionTimeoutMillis: 500,
  });
  const slow: Authorizer = {
    hasAdminPermission: authorizer.hasAdminPermission,
    authorize: async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return authorizer.authorize(...args);
    },
  };
  try {
    const catalog = createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool: small,
      authorizer: slow,
      audit: fixture.audit,
      catalog: fixture.datasets,
      reports: { visibleReportIds: () => Promise.resolve([]) },
      snapshotLimit: 2,
      snapshotWaitMs: 30_000,
    });
    const reader = person(["admin"]);
    // Each read through its own forPrincipal service, as each goals read
    // does: the limit is the process's, not one service's.
    const answers = await Promise.all(
      Array.from({ length: 12 }, () =>
        catalog.forPrincipal(reader).getMetric(reader, { name: SALES }),
      ),
    );
    expect(answers.map((answer) => answer.name)).toEqual(
      Array.from({ length: 12 }, () => "total_net_sales_excl_vat"),
    );
    // No more connections were opened than snapshots may hold.
    expect(small.totalCount).toBeLessThanOrEqual(2);
  } finally {
    await small.end();
  }
});

it("checks its own credential", async () => {
  const { app } = application();
  expect((await from(app, "/api/v1/goals")).status).toBe(401);
});
it("refuses a sort it does not offer, and a direction without a sort, with the usual five fields", async () => {
  const { app, reads } = application();
  const cookie = await signIn(fixture.built, ["viewer"]);
  const unknown = await from(app, "/api/v1/goals?year=2026&sort=colour", {
    headers: { cookie },
  });
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({
    error: "invalid_input",
    field: "sort",
    value: "colour",
    rule: "Use name, so_far, target, progress or landing.",
    suggestion: expect.any(String) as string,
  });
  const alone = await from(app, "/api/v1/goals?year=2026&direction=desc", {
    headers: { cookie },
  });
  expect(alone.status).toBe(400);
  expect(await alone.json()).toMatchObject({
    error: "goals.direction_without_sort",
    field: "direction",
    value: "desc",
    rule: "Send direction only with sort.",
    suggestion: expect.stringContaining("Add sort") as string,
  });
  // Both are refused before any governed read.
  expect(reads).toHaveLength(0);
});
it("omits an unreadable root before batching, promotes its child and never names it in JSON or CSV", async () => {
  const { app, reads } = application();
  const cookie = await signIn(fixture.built, ["viewer"]);
  const response = await from(app, "/api/v1/goals?year=2026&period=2026-Q4", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  const answer = goalsAnswer.parse(await response.json());
  expect(answer.left_out).toBe(1);
  expect(answer.tree).toHaveLength(1);
  expect(answer.tree[0]?.metric.key).toBe(SALES);
  expect(answer.tree[0]?.so_far).not.toBeNull();
  // The last full day before NOW (spec G2).
  expect(answer.period.through).toBe("2026-10-19");
  expect(answer.plans[0]?.root).toBeNull();
  expect(JSON.stringify(answer)).not.toContain(HIDDEN);
  expect(
    reads.every((aql) => !aql.includes("total_cost_of_goods_sold_excl_vat")),
  ).toBe(true);
  // One query answers the freshness and all four windows, independent of node count.
  expect(reads).toHaveLength(1);
  const csv = await from(app, answer.csv_url, { headers: { cookie } });
  expect(csv.status).toBe(200);
  expect(csv.headers.get("content-type")).toContain("text/csv");
  const text = await csv.text();
  expect(text).toContain(SALES);
  expect(text).not.toContain(HIDDEN);
});
it("returns an empty tree for an all-hidden plan, including hidden split requests", async () => {
  pages.goals = [{ ...company(), tree: node(HIDDEN) }];
  const { goals, reads } = application();
  await expect(
    goals(person(["viewer"]), {
      year: 2026,
      split: [`${HIDDEN}:country`],
    }),
  ).rejects.toMatchObject({
    code: "goals.split_not_offered",
    field: "split",
    value: `${HIDDEN}:country`,
  });
  const answer = await goals(person(["viewer"]), { year: 2026 });
  expect(answer.tree).toEqual([]);
  expect(answer.left_out).toBe(1);
  expect(answer.splits).toEqual([]);
  expect(JSON.stringify(answer)).not.toContain(HIDDEN);
  expect(goalsCsv(answer)).not.toContain(HIDDEN);
  expect(reads).toEqual([]);
});
it("batches two visible goals of the same dataset into each date window", async () => {
  const orders = "ecommerce_sales.number_of_orders";
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic','number_of_orders',dataset,datasets,attrs from catalog_node where id=$2",
    [`metric:${orders}`, `metric:${SALES}`],
  );
  try {
    pages.goals = [
      { ...company(), root: SALES, tree: node(SALES, [node(orders)]) },
    ];
    const { goals, reads } = application();
    const answer = await goals(person(["viewer"]), {
      year: 2026,
      period: "2026-Q4",
    });
    expect(answer.summary.goals).toBe(2);
    expect(answer.tree[0]?.children[0]?.metric.key).toBe(orders);
    expect(answer.tree[0]?.children[0]?.so_far).not.toBeNull();
    // Both goals and all four windows in the batch's one query.
    expect(reads).toHaveLength(1);
    expect(
      reads.every(
        (aql) =>
          aql.includes("number_of_orders") &&
          aql.includes("total_net_sales_excl_vat"),
      ),
    ).toBe(true);
    pages.record_types = [
      {
        name: "budget",
        attach: {
          date: "period",
          metrics: [
            { dataset: "ecommerce_sales", metric: "total_net_sales_excl_vat" },
            { dataset: "ecommerce_sales", metric: "number_of_orders" },
          ],
        },
        fields: [{ name: "value", type: "number", required: true }],
        edit: "owner",
        owners_from: ["budget"],
        split_by: {
          total_net_sales_excl_vat: ["country"],
          number_of_orders: ["country"],
        },
      },
    ];
    const splitRuntime = application(
      fixture.datasets,
      NOW,
      undefined,
      dayLimit(60),
    );
    const splitter = person(["viewer"]);
    const splitAnswer = await splitRuntime.goals(splitter, {
      year: 2026,
      split: [`${SALES}:country`, `${orders}:country`],
    });
    expect(splitAnswer.splits).toHaveLength(2);
    expect(splitRuntime.reads).toHaveLength(2);
    // Two governed queries over two batches (the plain one and the country
    // split), so two tokens: one per dataset batch, not per query.
    expect(await counted(splitter.id)).toBe(2);
    expect(
      splitRuntime.reads
        .filter((aql) => aql.includes("dimensions { member:"))
        .every(
          (aql) =>
            aql.includes("total_net_sales_excl_vat") &&
            aql.includes("number_of_orders"),
        ),
    ).toBe(true);
    // The split groups only members with rows in its windows' span, last
    // year's full quarter to this one's end, so it stays under the row cap.
    const split = splitRuntime.reads.find((aql) =>
      aql.includes("dimensions { member:"),
    );
    expect(split).toMatch(
      /\} filters \{ \S+ >= @2025-10-01, \S+ <= @2026-12-31 \} \}$/u,
    );
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${orders}`,
    ]);
  }
});
it("decides the caller's first team plan by name and allows an explicit other team's plan", async () => {
  const base = { ...company(), root: SALES, tree: node(SALES) };
  pages.goals = [
    base,
    { ...base, team: "zeta", title: "Zeta", file: "goals/2026/zeta.yml" },
    { ...base, team: "alpha", title: "Alpha", file: "goals/2026/alpha.yml" },
  ];
  const { goals } = application();
  const caller = person(["viewer", "zeta", "alpha"]);
  expect((await goals(caller, { year: 2026 })).plan.file).toBe(
    "goals/2026/alpha.yml",
  );
  expect(
    (await goals(person(["viewer"]), { year: 2026, plan: "zeta" })).plan.file,
  ).toBe("goals/2026/zeta.yml");
});
it("opens another team's plan to anyone, as G7 promises, and names no unreadable metric in it, in the plan list or in a refusal", async () => {
  const team: GoalPlan = {
    ...company(),
    team: "finance_team",
    title: "Finance",
    file: "goals/2026/finance_team.yml",
    // The hidden goal's own target, so a leak of its number would show.
    tree: {
      ...node(HIDDEN, [node(SALES)]),
      target: { kind: "vs_last_year", value: "0.3719" },
    },
  };
  pages.goals = [{ ...company(), root: SALES, tree: node(SALES) }, team];
  const { app, goals, reads } = application();
  const viewer = person(["viewer"]);
  const check = (answer: z.infer<typeof goalsAnswer>) => {
    expect(answer.plan.key).toBe("finance_team");
    // The unreadable root is left out and counted; its readable child moves up.
    expect(answer.tree.map((goal) => goal.metric.key)).toEqual([SALES]);
    expect(answer.left_out).toBe(1);
    // Every plan is listed by team and title; an unreadable root is null.
    expect(answer.plans).toEqual([
      { key: "company", title: "Plan", root: SALES, yours: false },
      { key: "finance_team", title: "Finance", root: null, yours: false },
    ]);
    for (const hidden of [HIDDEN, "0.3719"]) {
      expect(JSON.stringify(answer)).not.toContain(hidden);
      expect(goalsCsv(answer)).not.toContain(hidden);
    }
  };
  check(await goals(viewer, { year: 2026, plan: "finance_team" }));
  const cookie = await signIn(fixture.built, ["viewer"]);
  const response = await from(
    app,
    "/api/v1/goals?year=2026&plan=finance_team",
    { headers: { cookie } },
  );
  expect(response.status).toBe(200);
  check(goalsAnswer.parse(await response.json()));
  // No number of the unreadable metric was ever asked for.
  expect(
    reads.every((aql) => !aql.includes("total_cost_of_goods_sold_excl_vat")),
  ).toBe(true);
  // A refusal names the plans and nothing of their metrics.
  const refusal: unknown = await goals(viewer, {
    year: 2026,
    plan: "typo",
  }).catch((error: unknown) => error);
  expect(refusal).toMatchObject({
    code: "goals.plan_unavailable",
    suggestion: "Choose one of these plans: company, finance_team.",
  });
  expect(JSON.stringify(refusal)).not.toContain(HIDDEN);
  expect(JSON.stringify(refusal)).not.toContain("0.3719");
});
it("refuses a missing year with the available years", async () => {
  await expect(
    application().goals(person(["viewer"]), { year: 2027 }),
  ).rejects.toThrow("No goal plan is available");
});
it("records every dataset query decision before anfra and refuses on audit failure", async () => {
  const { goals, reads } = application();
  const caller = person(["viewer"]);
  const requestId = randomUUID();
  const answer = await goals(caller, { year: 2026 }, requestId);
  expect(answer.tree).toHaveLength(1);
  const decisions = await migrator.query<{ count: string }>(
    "select count(*)::text as count from audit_event where principal_id=$1 and action='query' and status='decided' and dataset='ecommerce_sales'",
    [caller.id],
  );
  expect(Number(decisions.rows[0]?.count)).toBe(reads.length);
  const linked = await migrator.query(
    "select q.request_id from audit_event q join audit_event parent on q.request_id::text=parent.resource_id where parent.request_id=$1 and parent.action='link_query' and q.action='query' and q.status='decided'",
    [requestId],
  );
  expect(linked.rows).toHaveLength(reads.length);
  // A query's decision row is written alone (record) or with its link row in
  // one statement (recordAll): fail it on both paths.
  const original = fixture.audit.record.bind(fixture.audit);
  const originalAll = fixture.audit.recordAll?.bind(fixture.audit);
  if (originalAll === undefined)
    throw new Error("the audit log writes rows together");
  const unavailable = () =>
    new AuditUnavailable({ cause: new Error("audit unavailable") });
  const failing = vi
    .spyOn(fixture.audit, "record")
    .mockImplementation(async (event) => {
      if (event.action === "query") throw unavailable();
      return original(event);
    });
  const failingAll = vi
    .spyOn(fixture.audit, "recordAll")
    .mockImplementation(async (events) => {
      if (events.some((event) => event.action === "query")) throw unavailable();
      return originalAll(events);
    });
  const before = reads.length;
  try {
    await expect(goals(caller, { year: 2026 })).rejects.toMatchObject({
      status: 503,
    });
    expect(reads).toHaveLength(before);
    // The refusal came from the decision's write, not from somewhere else.
    expect(
      failing.mock.calls.length + failingAll.mock.calls.length,
    ).toBeGreaterThan(0);
  } finally {
    failing.mockRestore();
    failingAll.mockRestore();
  }
});
it("reaches anfra only once a query's decision row is committed, however slow its write", async () => {
  const { goals, reads } = application();
  const caller = person(["viewer"]);
  const originalAll = fixture.audit.recordAll?.bind(fixture.audit);
  if (originalAll === undefined)
    throw new Error("the audit log writes rows together");
  // Every write holding a query's decision row waits until released, so
  // the masking and run reads after it finish first.
  const { promise: held, resolve: release } =
    Promise.withResolvers<undefined>();
  let holding = 0;
  const slow = vi
    .spyOn(fixture.audit, "recordAll")
    .mockImplementation(async (events) => {
      if (events.some((event) => event.status === "decided")) {
        holding++;
        await held;
      }
      return originalAll(events);
    });
  const before = reads.length;
  try {
    const answered = goals(caller, { year: 2026 }, randomUUID());
    await vi.waitFor(() => {
      expect(holding).toBeGreaterThan(0);
    });
    // Long enough for anfra's own round trips on a loaded host: a query that
    // did not wait for its row would be read well inside it.
    const until = Date.now() + 2000;
    while (Date.now() < until && reads.length === before)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toHaveLength(before);
    release(undefined);
    expect((await answered).tree).toHaveLength(1);
    expect(reads.length).toBeGreaterThan(before);
  } finally {
    release(undefined);
    slow.mockRestore();
  }
});
it("refuses service accounts as the personal metrics service does", async () => {
  const keys = await withApiKeys({ roles: ["viewer"] });
  const { key } = await keys.make();
  const { app } = application();
  const signed = createApp({
    pool,
    auth: keys.built.auth,
    apiKeys: apiKeyRuntime(pool),
    logger,
    gitSha: "test",
    goals: application().goals,
  });
  expect(
    (
      await from(signed, "/api/v1/goals", {
        headers: { authorization: `Bearer ${key}` },
      })
    ).status,
  ).toBe(403);
  expect((await from(app, "/api/v1/goals")).status).toBe(401);
});
const GROSS = "ecommerce_sales.total_gross_sales_excl_vat";
const DENMARK = () => ({
  ...person(["viewer"]),
  attributes: { markets: ["DK"] },
});
/**
 * Runs `work` with a country row rule on ecommerce_sales and gross sales beside
 * net sales, offering both budgets split by country.
 *
 * The verifier proves a plan whose outer select only projects the scanned
 * aggregates. Gross and net sales are each one scan over order lines joined
 * to the orders that carry the country rule, refunds included, so a read by
 * the orders' own date is proven; a read by the calendar date is refused.
 */
async function withCountryRule(
  work: (scoped: typeof fixture.datasets) => Promise<void>,
) {
  // The published calendar join is one-way. Its rows cannot inherit an orders-country scope.
  // This dataset view uses its fact date so the unchanged verifier can prove every scan.
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic','total_gross_sales_excl_vat',dataset,datasets,jsonb_set(attrs,'{values,date}',to_jsonb($3::text)) from catalog_node where id=$2",
    [
      `metric:${GROSS}`,
      `metric:${SALES}`,
      "fct_orders_base__orders.order_created_date",
    ],
  );
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
  );
  try {
    pages.record_types = [
      {
        name: "budget",
        attach: {
          date: "period",
          metrics: [
            {
              dataset: "ecommerce_sales",
              metric: "total_gross_sales_excl_vat",
            },
            { dataset: "ecommerce_sales", metric: "total_net_sales_excl_vat" },
          ],
        },
        fields: [{ name: "value", type: "number", required: true }],
        edit: "owner",
        owners_from: ["budget"],
        split_by: {
          total_gross_sales_excl_vat: ["country"],
          total_net_sales_excl_vat: ["country"],
        },
      },
    ];
    await work({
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
    });
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${GROSS}`,
    ]);
  }
}
/** Whether a CSV holds `value` as a whole field. */
const csvField = (csv: string, value: string) =>
  new RegExp(`(?:^|,)"?${value}"?(?:,|\r?$)`, "mu").test(csv);

it("limits actual and prior-year split values to Denmark through the query service", async () => {
  await withCountryRule(async (scoped) => {
    pages.goals = [{ ...company(), root: GROSS, tree: node(GROSS) }];
    const { goals, reads } = application(scoped);
    const answer = await goals(
      DENMARK(),
      { year: 2026, split: [`${GROSS}:country`] },
      randomUUID(),
    );
    expect(reads.some((aql) => aql.includes("dimensions { member:"))).toBe(
      true,
    );
    expect(answer.splits).toHaveLength(1);
    expect(answer.splits[0]?.budgeted).toBe(false);
    expect(answer.splits[0]?.unavailable).toBe(false);
    expect(answer.splits[0]?.rows.map((row) => row.value)).toEqual(["DK"]);
    expect(answer.splits[0]?.rows[0]?.so_far).not.toBeNull();
    expect(answer.splits[0]?.rows[0]?.last_year).not.toBeNull();
    expect(answer.splits[0]?.rows[0]).toMatchObject({
      target_to_date: null,
      full_target: null,
      pace: null,
      gap: null,
      landing: null,
      status: null,
    });
    expect(JSON.stringify(answer)).not.toContain('"SE"');
  });
});

it("reads a metric's values under the reader's row rules: their country's number and breakdown row only", async () => {
  await withCountryRule(async (scoped) => {
    const runtime = fixture.withAuthorizer(authorizer, [], undefined, scoped);
    const values = createMetricValuesService({
      catalog: runtime.catalog,
      queries: runtime.queries,
      publicBaseUrl: new URL("https://app.example.test"),
      now: () => NOW,
    });
    const read = (markets: string[]) =>
      values.read({ ...person(["viewer"]), attributes: { markets } }, GROSS, {
        breakdown: "country",
      });
    const denmark = await read(["DK"]);
    expect(denmark.breakdown?.rows.map((row) => row.member)).toEqual(["DK"]);
    expect(denmark.headline.value).not.toBeNull();
    expect(denmark.headline.value).toBe(denmark.breakdown?.rows[0]?.value);
    const sweden = await read(["SE"]);
    expect(sweden.breakdown?.rows.map((row) => row.member)).toEqual(["SE"]);
    expect(sweden.headline.value).not.toBe(denmark.headline.value);
    expect(JSON.stringify(denmark)).not.toContain('"SE"');
    // Both countries together read what each reads alone.
    const both = await read(["DK", "SE"]);
    expect(both.breakdown?.rows.map((row) => row.member).sort()).toEqual([
      "DK",
      "SE",
    ]);
  });
});

type ValuesRead = (
  markets: string[],
  input: ValuesInput,
) => ReturnType<ReturnType<typeof createMetricValuesService>["read"]>;
/**
 * A view's comparison for a reader of Denmark, one of Sweden and one of both:
 * each has one of their own, the two differ, and together they are what the
 * reader of both reads, in the headline and in each point of the line.
 */
async function comparesOwnRowsOnly(read: ValuesRead, view: ValuesInput) {
  const comparison = (answer: Awaited<ReturnType<ValuesRead>>) =>
    answer.series.find(({ name }) => name === "comparison")?.points ?? [];
  const number = (value: string | null | undefined) => Number(value ?? 0);
  const countries = ["DK", "SE"];
  for (const breakdown of ["none", "country"]) {
    const input = { ...view, breakdown };
    const denmark = await read(["DK"], input);
    const sweden = await read(["SE"], input);
    const both = await read(countries, input);
    const where = JSON.stringify(input);
    for (const answer of [denmark, sweden, both]) {
      expect(answer.headline.comparison, where).not.toBeNull();
      expect(
        comparison(answer).some(({ value }) => value !== null),
        where,
      ).toBe(true);
      expect(answer.aql).not.toContain("of_all");
      expect(answer.aql).not.toContain("relative_period");
    }
    expect(denmark.headline.comparison, where).not.toBe(
      sweden.headline.comparison,
    );
    expect(comparison(denmark), where).not.toEqual(comparison(sweden));
    expect(number(both.headline.comparison), where).toBeCloseTo(
      number(denmark.headline.comparison) + number(sweden.headline.comparison),
      2,
    );
    expect(comparison(both).length, where).toBeGreaterThan(1);
    comparison(both).forEach(({ start, value }, at) => {
      const [dk, se] = [denmark, sweden].map((one) => comparison(one)[at]);
      expect([dk?.start, se?.start], where).toEqual([start, start]);
      expect(number(value), `${where} ${start}`).toBeCloseTo(
        number(dk?.value) + number(se?.value),
        2,
      );
    });
    const members = (answer: typeof both) =>
      answer.breakdown?.rows.map(({ member }) => member).sort();
    if (breakdown === "none") {
      for (const answer of [denmark, sweden, both])
        expect(answer.breakdown, where).toBeNull();
      continue;
    }
    expect([denmark, sweden, both].map(members), where).toEqual([
      ["DK"],
      ["SE"],
      countries,
    ]);
    expect(denmark.breakdown?.rows[0]?.comparison, where).toBe(
      denmark.headline.comparison,
    );
    expect(JSON.stringify(denmark), where).not.toContain('"SE"');
    expect(JSON.stringify(sweden), where).not.toContain('"DK"');
  }
}
/** Offers 90 days too, until the next test: withCountryRule copies it to gross sales. */
const offer90Days = () =>
  migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{values,periods}','[\"28d\",\"90d\"]'::jsonb) where id=$1",
    [`metric:${SALES}`],
  );

it("reads a metric's values under row rules without a breakdown, with the same months a year before", async () => {
  await withCountryRule(async (scoped) => {
    const runtime = fixture.withAuthorizer(authorizer, [], undefined, scoped);
    const values = createMetricValuesService({
      catalog: runtime.catalog,
      queries: runtime.queries,
      publicBaseUrl: new URL("https://app.example.test"),
      now: () => NOW,
    });
    // Monthly, so every month lines up with the same month a year before.
    const read = (markets: string[], breakdown: string) =>
      values.read({ ...person(["viewer"]), attributes: { markets } }, GROSS, {
        grain: "month",
        compare: "last_year",
        breakdown,
      });
    const denmark = await read(["DK"], "none");
    expect(denmark.breakdown).toBeNull();
    expect(denmark.headline.value).not.toBeNull();
    expect(denmark.headline.comparison).not.toBeNull();
    expect(
      denmark.series
        .find((series) => series.name === "comparison")
        ?.points.some((point) => point.value !== null),
    ).toBe(true);
    // Without a breakdown the number is the reader's own country's, now and a year before.
    const byCountry = await read(["DK"], "country");
    expect(byCountry.breakdown?.rows).toEqual([
      expect.objectContaining({
        member: "DK",
        value: denmark.headline.value,
        comparison: denmark.headline.comparison,
      }),
    ]);
    const sweden = await read(["SE"], "none");
    expect(sweden.headline.value).not.toBe(denmark.headline.value);
    expect(sweden.headline.comparison).not.toBe(denmark.headline.comparison);
    // The answer names a query a reader under the same rules can run again.
    for (const aql of [denmark.aql, byCountry.aql]) {
      expect(aql).not.toContain("of_all");
      expect(aql).not.toContain("relative_period");
    }
    // By week the line has a shift of its own, 52 weeks, beside the headline's
    // year: both stay in the reader's own rows.
    await comparesOwnRowsOnly(
      (markets, input) =>
        values.read(
          { ...person(["viewer"]), attributes: { markets } },
          GROSS,
          input,
        ),
      { grain: "week", compare: "last_year" },
    );
  });
});

it("reads the months before 90 days under row rules from the reader's own rows", async () => {
  await offer90Days();
  await withCountryRule(async (scoped) => {
    const runtime = fixture.withAuthorizer(authorizer, [], undefined, scoped);
    const values = createMetricValuesService({
      catalog: runtime.catalog,
      queries: runtime.queries,
      publicBaseUrl: new URL("https://app.example.test"),
      now: () => NOW,
    });
    // The line goes three whole months back, the headline 90 days.
    await comparesOwnRowsOnly(
      (markets, input) =>
        values.read(
          { ...person(["viewer"]), attributes: { markets } },
          GROSS,
          input,
        ),
      { period: "90d", grain: "month", compare: "previous_period" },
    );
  });
});

it("reads one country's values under row rules against last year, deciding and auditing each query it sends", async () => {
  await withCountryRule(async (scoped) => {
    const runtime = fixture.withAuthorizer(authorizer, [], undefined, scoped);
    const values = createMetricValuesService({
      catalog: runtime.catalog,
      queries: runtime.queries,
      publicBaseUrl: new URL("https://app.example.test"),
      now: () => NOW,
    });
    const view = { grain: "month", compare: "last_year" } as const;
    const whole = await values.read(
      { ...person(["viewer"]), attributes: { markets: ["DK"] } },
      GROSS,
      { ...view, breakdown: "none" },
    );
    const reader = {
      ...person(["viewer"]),
      attributes: { markets: ["DK", "SE"] },
    };
    const denmark = await values.read(reader, GROSS, {
      ...view,
      breakdown: "country",
      member: "DK",
    });
    // A reader of both countries who picks DK reads what a DK-only reader reads.
    expect(denmark.headline.comparison).not.toBeNull();
    expect(denmark.headline).toMatchObject({
      value: whole.headline.value,
      comparison: whole.headline.comparison,
    });
    expect(denmark.breakdown?.rows.map((row) => row.member)).toEqual([
      "DK",
      "SE",
    ]);
    // One decision and one audit row for each query: the freshness read, then
    // the view, the total and the member totals, now and a year before.
    const decided = await migrator.query<{ count: string }>(
      "select count(*)::text as count from audit_event where principal_id=$1 and action='query' and status='decided'",
      [reader.id],
    );
    expect(Number(decided.rows[0]?.count)).toBe(7);
  });
});

/**
 * Runs the query a values answer shows as `reader`, as a person who copies it
 * would, and checks it reads the answer's own rows: the picked member only,
 * each period's value the number the answer drew.
 */
async function rerunsTheAnswer(
  queries: typeof fixture.queries,
  reader: Principal,
  answer: Awaited<
    ReturnType<ReturnType<typeof createMetricValuesService>["read"]>
  >,
  member: string | null,
) {
  const page = await queries.queryDataset(reader, {
    dataset: answer.metric.split(".")[0] ?? "",
    aql: answer.aql,
    limit: 1000,
    page_size: 1000,
  });
  const { fields, records } = page.result;
  const at = (name: string) => fields.indexOf(name);
  const drawn = new Map(
    (answer.series.find((series) => series.name === "current")?.points ?? [])
      .filter((point) => point.value !== null)
      .map((point) => [point.start, point.value]),
  );
  if (member !== null)
    expect(new Set(records.map((row) => row[at("member")]))).toEqual(
      new Set(records.length ? [member] : []),
    );
  expect(
    new Map(
      records
        .filter((row) => row[at("value")] !== null)
        .map((row) => [row[at("period")], row[at("value")]]),
    ),
  ).toEqual(drawn);
  return records;
}

it("shows a query that reads the answer's rows again under row rules, the picked member only", async () => {
  await withCountryRule(async (scoped) => {
    const runtime = fixture.withAuthorizer(authorizer, [], undefined, scoped);
    const values = createMetricValuesService({
      catalog: runtime.catalog,
      queries: runtime.queries,
      publicBaseUrl: new URL("https://app.example.test"),
      now: () => NOW,
    });
    const reader = {
      ...person(["viewer"]),
      attributes: { markets: ["DK", "SE"] },
    };
    const picked = await values.read(reader, GROSS, {
      grain: "month",
      compare: "last_year",
      breakdown: "country",
      member: "DK",
    });
    expect(picked.aql).toContain(`${COUNTRY} == 'DK'`);
    expect(picked.aql_exact).toBe(true);
    expect(picked.aql).not.toContain("of_all");
    const rows = await rerunsTheAnswer(runtime.queries, reader, picked, "DK");
    expect(rows.length).toBeGreaterThan(0);
  });
});

it("shows a query that reads the answer's rows again without row rules, the picked member only", async () => {
  // Its own test: withCountryRule leaves the dataset row-scoped until the next
  // beforeEach. Without row rules the one values query runs, and its shown form
  // filters too.
  const runtime = fixture.withAuthorizer(authorizer);
  const values = createMetricValuesService({
    catalog: runtime.catalog,
    queries: runtime.queries,
    publicBaseUrl: new URL("https://app.example.test"),
    now: () => NOW,
  });
  const reader = person(["admin"]);
  const picked = await values.read(reader, SALES, {
    grain: "month",
    compare: "last_year",
    breakdown: "country",
    member: "DK",
  });
  expect(picked.aql).toContain("of_all");
  expect(picked.aql).toContain(`${COUNTRY} == 'DK'`);
  expect(picked.aql_exact).toBe(true);
  const rows = await rerunsTheAnswer(runtime.queries, reader, picked, "DK");
  expect(rows.length).toBeGreaterThan(0);
});

it("shows a plain query a row-scoped reader can run when their range holds no data", async () => {
  await withCountryRule(async (scoped) => {
    const runtime = fixture.withAuthorizer(authorizer, [], undefined, scoped);
    const values = createMetricValuesService({
      catalog: runtime.catalog,
      queries: runtime.queries,
      publicBaseUrl: new URL("https://app.example.test"),
      now: () => NOW,
    });
    // A market with no orders: the freshness read finds no date, and the
    // service asks nothing more.
    const reader = { ...person(["viewer"]), attributes: { markets: ["NO"] } };
    for (const breakdown of ["none", "country"]) {
      const answer = await values.read(reader, GROSS, {
        grain: "month",
        compare: "last_year",
        breakdown,
      });
      expect(answer.through).toBeNull();
      expect(answer.aql).not.toContain("of_all");
      expect(answer.aql).not.toContain("relative_period");
      // Run again by the same reader, the verifier proves it and it reads nothing.
      const rows = await rerunsTheAnswer(runtime.queries, reader, answer, null);
      expect(rows).toEqual([]);
    }
  });
});

it("answers the same numbers from the plain queries as from the one values query", async () => {
  // No row rules here: the one query runs, and so do the plain ones when forced,
  // so the two answers can be compared number for number.
  const runtime = fixture.withAuthorizer(authorizer);
  const service = (queries: ValuesQueries) =>
    createMetricValuesService({
      catalog: runtime.catalog,
      queries,
      publicBaseUrl: new URL("https://app.example.test"),
      now: () => NOW,
    });
  const one = service(runtime.queries);
  const plain = service({
    weekStarts: runtime.queries.weekStarts,
    queryDataset: runtime.queries.queryDataset.bind(runtime.queries),
    rowRuled: () => true,
  });
  await offer90Days();
  // Only what SALES' Values block offers here: 28 and 90 days, and the
  // country breakdown, the one whose dimension the catalog holds.
  const views: ValuesInput[] = [
    // The line and the headline each have a shift of their own.
    { grain: "week", compare: "last_year", breakdown: "none" },
    { grain: "week", compare: "last_year", breakdown: "country" },
    {
      period: "90d",
      grain: "month",
      compare: "previous_period",
      breakdown: "country",
    },
    { grain: "month", compare: "last_year", breakdown: "none" },
    { grain: "month", compare: "last_year", breakdown: "country" },
    {
      grain: "month",
      compare: "last_year",
      breakdown: "country",
      member: "DK",
    },
    {
      period: "28d",
      grain: "day",
      compare: "previous_period",
      breakdown: "country",
    },
    { period: "28d", grain: "week", compare: "none", breakdown: "none" },
  ];
  for (const view of views) {
    // Each view its own reader, so no view spends another's query budget.
    const reader = person(["admin"]);
    const expected = await one.read(reader, SALES, view);
    const answer = await plain.read(reader, SALES, view);
    expect(expected.aql).toContain("of_all");
    expect(answer.aql).not.toContain("of_all");
    expect(answer.headline.value, JSON.stringify(view)).not.toBeNull();
    // A comparison both sides leave null would compare nothing.
    if (view.compare !== "none")
      expect(answer.headline.comparison, JSON.stringify(view)).not.toBeNull();
    expect({ ...answer, aql: expected.aql }, JSON.stringify(view)).toEqual(
      expected,
    );
  }
});

it("withholds a goal whose batch row rules refuse and keeps every other goal", async () => {
  await withCountryRule(async (scoped) => {
    pages.goals = [
      { ...company(), root: GROSS, tree: node(GROSS, [node(SALES)]) },
    ];
    const { goals, reads, queries } = application(scoped);
    // Every query the service asks for, and whether the query service refused it.
    const asked: { aql: string; refused: unknown }[] = [];
    aroundQueries(queries, async ([, input], run) => {
      const call = { aql: input.aql, refused: null as unknown };
      asked.push(call);
      try {
        return await run();
      } catch (error) {
        call.refused = error;
        throw error;
      }
    });
    const answer = await goals(DENMARK(), {
      year: 2026,
      split: [`${GROSS}:country`, `${SALES}:country`],
    });
    const gross = answer.tree[0];
    const net = gross?.children[0];
    expect(gross?.metric.key).toBe(GROSS);
    expect(gross?.unavailable).toBe(false);
    expect(gross?.so_far).not.toBeNull();
    expect(gross?.last_year).not.toBeNull();
    // Shown, since the reader may read the metric, with no number and no reason.
    expect(net?.metric.key).toBe(SALES);
    expect(net).toMatchObject({
      unavailable: true,
      so_far: null,
      target_to_date: null,
      full_target: null,
      pace: null,
      gap: null,
      landing: null,
      last_year: null,
      status: null,
      children: [],
    });
    expect(answer.left_out).toBe(0);
    expect(answer.summary).toMatchObject({ goals: 2, no_status: 1 });
    expect(answer.period.through).not.toBeNull();
    expect(answer.splits).toEqual([
      expect.objectContaining({
        metric: GROSS,
        unavailable: false,
        rows: [expect.objectContaining({ value: "DK" })],
      }),
      {
        metric: SALES,
        dimension: "country",
        budgeted: false,
        unavailable: true,
        rows: [],
      },
    ]);
    const json = JSON.stringify(goalsAnswer.parse(answer));
    expect(json).not.toContain('"SE"');
    expect(json).not.toMatch(/restriction|row rule|forbidden/iu);
    const csv = goalsCsv(answer);
    expect(csvField(csv, "DK")).toBe(true);
    expect(csvField(csv, "SE")).toBe(false);
    // The withheld goal is listed with no gap, as with its other numbers.
    const [header = "", ...rows] = csv.split(/\r?\n/u);
    const cells = (line: string) => line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/u);
    const withheld = rows.filter((line) => cells(line)[2] === SALES);
    expect(withheld.length).toBeGreaterThan(0);
    for (const line of withheld) {
      expect(cells(line)[cells(header).indexOf("gap")]).toBe("");
    }
    // Net sales' batch reads by the calendar date. Its first read is refused
    // before it executes, and nothing of the batch is read after it.
    const ofNet = (aql: string) =>
      aql.includes("calendar_date") || aql.includes("total_net_sales_excl_vat");
    const netAsked = asked.filter((call) => ofNet(call.aql));
    expect(netAsked.map((call) => call.aql)).toEqual([
      expect.stringContaining("through: max("),
    ]);
    expect(netAsked[0]?.aql).toContain("calendar_date");
    expect(netAsked[0]?.refused).toMatchObject({
      status: 403,
      code: "forbidden",
    });
    expect(reads.filter(ofNet)).toEqual([]);
    // Gross sales' batch reads in full: freshness, four windows, four split windows.
    expect(asked.filter((call) => !ofNet(call.aql))).toHaveLength(9);
    expect(
      asked.filter((call) => !ofNet(call.aql) && call.refused !== null),
    ).toEqual([]);
  });
});

it("stops a batch at its first refused window and keeps the freshness it read", async () => {
  await withCountryRule(async (scoped) => {
    // Net sales read by the calendar date: the calendar join is one-way, so no
    // window's rows inherit the orders' country and the verifier refuses each
    // one, however anfra compiles the metric. Its freshness, by the orders'
    // own date, is one scan of the ruled fact, which the verifier proves.
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{values,freshness_date}',to_jsonb($2::text)) where id=$1",
      [`metric:${SALES}`, "fct_orders_base__orders.order_created_date"],
    );
    pages.goals = [{ ...company(), root: SALES, tree: node(SALES) }];
    const { app, goals, reads, queries } = application(scoped);
    const asked: string[] = [];
    aroundQueries(queries, ([, input], run) => {
      asked.push(input.aql);
      return run();
    });
    const answer = await goals(DENMARK(), {
      year: 2026,
      split: [`${SALES}:country`],
    });
    expect(answer.tree[0]).toMatchObject({
      unavailable: true,
      so_far: null,
      last_year: null,
      status: null,
    });
    expect(answer.splits[0]).toMatchObject({ unavailable: true, rows: [] });
    expect(answer.period.through).not.toBeNull();
    expect(asked).toEqual([
      expect.stringContaining(
        "through: max(fct_orders_base__orders.order_created_date)",
      ),
      expect.stringContaining("m0: total_net_sales_excl_vat"),
    ]);
    expect(reads).toEqual([asked[0]]);
    // The route a reader calls withholds the window the same way.
    const cookie = await signIn(fixture.built, ["viewer"], {
      markets: ["DK"],
    });
    const response = await from(app, "/api/v1/goals?year=2026", {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    expect(goalsAnswer.parse(await response.json()).tree[0]).toMatchObject({
      unavailable: true,
      so_far: null,
      last_year: null,
      status: null,
    });
  });
});

it("answers net sales to a row-ruled reader from that reader's rows alone", async () => {
  await withCountryRule(async (scoped) => {
    // Since anfra 0.25.0, net sales compiles to one scan of the order lines
    // joined to the ruled orders, refunds included, so the verifier proves it
    // and the batch is served. Each reader's total is their countries' alone.
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{values,date}',to_jsonb($2::text)) where id=$1",
      [`metric:${SALES}`, "fct_orders_base__orders.order_created_date"],
    );
    pages.goals = [{ ...company(), root: SALES, tree: node(SALES) }];
    const { goals } = application(scoped);
    const read = async (markets: string[]) => {
      const answer = await goals(
        { ...person(["viewer"]), attributes: { markets } },
        { year: 2026, split: [`${SALES}:country`] },
      );
      expect(answer.tree[0]?.unavailable).toBe(false);
      expect(answer.splits[0]?.unavailable).toBe(false);
      return answer;
    };
    const denmark = await read(["DK"]);
    const sweden = await read(["SE"]);
    const both = await read(["DK", "SE"]);
    const countries = (answer: typeof both) =>
      (answer.splits[0]?.rows ?? []).map((row) => row.value).sort();
    expect(countries(denmark)).toEqual(["DK"]);
    expect(countries(sweden)).toEqual(["SE"]);
    expect(countries(both)).toEqual(["DK", "SE"]);
    const total = (answer: typeof both) => Number(answer.tree[0]?.so_far);
    expect(total(denmark)).toBeGreaterThan(0);
    expect(total(sweden)).toBeGreaterThan(0);
    expect(total(denmark) + total(sweden)).toBeCloseTo(total(both), 6);
    // A one-country reader's total is that country's own split row.
    for (const answer of [denmark, sweden])
      expect(answer.splits[0]?.rows[0]?.so_far).toBe(answer.tree[0]?.so_far);
  });
});

it("reads each window of a row-ruled batch once, at most 7 queries, when its data ends early", async () => {
  const key = await addPlanMetric();
  try {
    pages.goals = [
      {
        ...company(),
        root: SALES,
        tree: { ...node(SALES), target: { kind: "budget", value: null } },
      },
    ];
    // Row rules keep one query per window; the query service answers each.
    const scoped = {
      ...fixture.datasets,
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
    };
    // The closed quarter's data ends on 15 November, which moves the
    // so-far window away from the period's end.
    const { goals, queries } = application(
      scoped,
      new Date("2027-02-01T12:00:00Z"),
    );
    const asked: string[] = [];
    aroundQueries(queries, ([, input]) => {
      asked.push(input.aql);
      const measures = [...input.aql.matchAll(/\b(?:through|m\d+)(?=:)/gu)].map(
        (match) => match[0],
      );
      return Promise.resolve({
        result: {
          fields: measures,
          records: [
            measures.map((name) => (name === "through" ? "2026-11-15" : "100")),
          ],
        },
        has_more: false,
        next_cursor: null,
      });
    });
    const answer = await goals(person(["viewer"]), {
      year: 2026,
      period: "2026-Q4",
    });
    const through = answer.period.through;
    if (through === null) throw new Error("The read must have a so-far day");
    expect(through < "2026-12-31").toBe(true);
    expect(answer.tree[0]).toMatchObject({
      unavailable: false,
      so_far: "100",
      last_year: "100",
      target_to_date: "100",
      full_target: "100",
    });
    // The freshness, then four actual and two plan windows, each read once:
    // the so-far windows are read after the freshness, never again.
    expect(asked).toHaveLength(7);
    expect(asked[0]).toContain("through: max(");
    const windows = asked.slice(1).map((aql) => {
      const [, start, end] = /@(\S+), \S+ <= @(\S+) \}/u.exec(aql) ?? [];
      return `${aql.includes("plan_") ? "plan" : "actual"} ${String(start)}..${String(end)}`;
    });
    expect(windows.sort()).toEqual(
      [
        "actual 2026-10-01..2026-12-31",
        "actual 2025-10-01..2025-12-31",
        `actual 2026-10-01..${through}`,
        `actual 2025-10-01..2025${through.slice(4)}`,
        "plan 2026-10-01..2026-12-31",
        `plan 2026-10-01..${through}`,
      ].sort(),
    );
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${key}`,
    ]);
  }
}, 60_000);

/**
 * Adds `key` beside SALES with a declared deny tag that the catalog places on
 * `column`, a mart column only `key` reads, runs `work`, and removes what it
 * added whatever happens, so no later test inherits the tag. A metric's own tag
 * sits on no column, so the masking checker would carry it into every plan
 * of the dataset; a placed tag leaves the readable actuals alone.
 */
async function withPrivateMetric(
  key: string,
  column: string,
  work: () => Promise<void>,
) {
  const tag = `goal_private_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  const models: string[] = [];
  // Edges this call added. Edges between models that were already there
  // outlive the nodes it deletes, so each is deleted by its own key.
  const edges: { child_id: string; parent_id: string }[] = [];
  try {
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,attrs) values($1,'policy_tag','semantic',$2,$3::jsonb)",
      [
        `policy_tag:${tag}`,
        tag,
        JSON.stringify({
          name: tag,
          description: "Private plan",
          applies_when: "Budget amounts",
          examples: [],
          not_examples: [],
          owner: null,
          mask: "deny",
          aggregates: "deny",
        }),
      ],
    );
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic',$3,dataset,datasets,attrs || $4::jsonb from catalog_node where id=$2",
      [
        `metric:${key}`,
        `metric:${SALES}`,
        key.slice(key.indexOf(".") + 1),
        JSON.stringify({ policy_tags: [tag], policy_tags_own: [] }),
      ],
    );
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,attrs,datasets) values($1,'dbt_column','mart',$2,$3::jsonb,array['ecommerce_sales'])",
      [
        `dbt_column:${column}`,
        column.slice(column.indexOf(".") + 1),
        JSON.stringify({ policy_tags: [tag] }),
      ],
    );
    // The catalog names the models the actuals read and the marts they read,
    // as the sync does. A model it cannot place takes every tag of the
    // catalog, and the unlisted calendar field would then carry this one.
    const marts = [
      "dim_ecommerce_high_level__dates",
      "fct_orders_base__orders",
      "fct_orders_base__order_lines",
    ];
    const named = await migrator.query<{ id: string }>(
      "insert into catalog_node(id,kind,layer,name,datasets) select kind || ':' || name,kind,case kind when 'model' then 'semantic' else 'mart' end,name,array['ecommerce_sales'] from unnest($1::text[]) as name cross join unnest(array['model','dbt_model']) as kind on conflict (id) do nothing returning id",
      [marts],
    );
    models.push(...named.rows.map((row) => row.id));
    const added = await migrator.query<{
      child_id: string;
      parent_id: string;
    }>(
      "insert into catalog_edge(child_id,parent_id,level,edge_type) select 'model:' || name,'dbt_model:' || name,'table','reads' from unnest($1::text[]) as name on conflict do nothing returning child_id,parent_id",
      [marts],
    );
    edges.push(...added.rows);
    await work();
  } finally {
    await migrator.query(
      "delete from catalog_edge e using unnest($1::text[],$2::text[]) as added(child_id,parent_id) where e.child_id=added.child_id and e.parent_id=added.parent_id and e.edge_type='reads'",
      [edges.map((edge) => edge.child_id), edges.map((edge) => edge.parent_id)],
    );
    await migrator.query("delete from catalog_node where id=any($1::text[])", [
      [`metric:${key}`, `policy_tag:${tag}`, `dbt_column:${column}`, ...models],
    ]);
  }
}

it("keeps readable actuals when their budget measure is masked", async () => {
  const planMetric = "ecommerce_sales.plan_total_net_sales_excl_vat";
  const target = "fct_planning_base__daily_targets.target_value";
  await withPrivateMetric(planMetric, target, async () => {
    pages.goals = [
      {
        ...company(),
        root: SALES,
        tree: { ...node(SALES), target: { kind: "budget", value: null } },
      },
    ];
    const { goals, reads } = application();
    const answer = await goals(person(["viewer"]), { year: 2026 });
    expect(answer.tree[0]?.so_far).not.toBeNull();
    expect(answer.tree[0]).toMatchObject({
      target_to_date: null,
      full_target: null,
      pace: null,
      gap: null,
      landing: null,
      status: null,
    });
    expect(
      reads.every((aql) => !aql.includes("plan_total_net_sales_excl_vat")),
    ).toBe(true);
    expect(JSON.stringify(answer)).not.toContain(planMetric);
    expect(goalsCsv(answer)).not.toContain(planMetric);
  });
});

it("omits a masked metric beside a readable metric in the same dataset", async () => {
  const masked = "ecommerce_sales.number_of_orders";
  const flag = "fct_orders_base__orders.is_cancelled_order";
  await withPrivateMetric(masked, flag, async () => {
    pages.goals = [
      { ...company(), root: SALES, tree: node(SALES, [node(masked)]) },
    ];
    const { goals, reads } = application();
    const answer = await goals(person(["viewer"]), { year: 2026 });
    expect(answer.left_out).toBe(1);
    expect(answer.tree[0]?.so_far).not.toBeNull();
    expect(answer.tree[0]?.children).toEqual([]);
    expect(reads.every((aql) => !aql.includes("number_of_orders"))).toBe(true);
    expect(JSON.stringify(answer)).not.toContain(masked);
    expect(goalsCsv(answer)).not.toContain(masked);
  });
});

it("refuses hidden and absent split metrics with the same rule and only the supplied value", async () => {
  pages.goals = [{ ...company(), tree: node(HIDDEN) }];
  const { goals, reads } = application();
  for (const name of [HIDDEN, "ecommerce_sales.missing"]) {
    await expect(
      goals(person(["viewer"]), { year: 2026, split: [`${name}:country`] }),
    ).rejects.toMatchObject({
      code: "goals.split_not_offered",
      field: "split",
      value: `${name}:country`,
      suggestion: "This metric has no offered split. Omit this split.",
    });
  }
  expect(reads).toEqual([]);
});

async function addPlanMetric() {
  const key = "ecommerce_sales.plan_total_net_sales_excl_vat";
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic','plan_total_net_sales_excl_vat',dataset,datasets,attrs from catalog_node where id=$2",
    [`metric:${key}`, `metric:${SALES}`],
  );
  return key;
}
it("answers every window as its own filtered query does, open and closed, and rereads the so-far windows when data ends early", async () => {
  // Freshness from the orders fact, whose sample data ends before 2026-12-31.
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{values,freshness_date}',to_jsonb($2::text)) where id=$1",
    [`metric:${SALES}`, "fct_orders_base__orders.order_created_date"],
  );
  const key = await addPlanMetric();
  try {
    pages.goals = [
      {
        ...company(),
        root: SALES,
        tree: { ...node(SALES), target: { kind: "budget", value: null } },
      },
    ];
    const DATE = "dim_ecommerce_high_level__dates.calendar_date";
    // Goals writes exact decimals without trailing fraction zeros.
    const trimmed = (value: unknown) =>
      typeof value === "string"
        ? value.replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, "")
        : value;
    // The open period of the fixture's day, then the same quarter closed.
    for (const [now, open] of [
      [NOW, true],
      [new Date("2027-02-01T12:00:00Z"), false],
    ] as const) {
      const caller = person(["viewer"]);
      const { goals, reads, queries } = application(fixture.datasets, now);
      const answer = await goals(caller, { year: 2026, period: "2026-Q4" });
      const through = answer.period.through;
      if (through === null) throw new Error("The fixture must have goal data");
      const asked = reads.length;
      const alone = async (metric: string, start: string, end: string) =>
        trimmed(
          (
            await queries.queryDataset(caller, {
              dataset: "ecommerce_sales",
              aql: `explore { measures { value: ${metric} } filters { ${DATE} >= @${start}, ${DATE} <= @${end} } }`,
            })
          ).result.records[0]?.[0] ?? null,
        );
      const lastYear = `2025${through.slice(4)}`;
      expect(answer.tree[0]).toMatchObject({
        so_far: await alone("total_net_sales_excl_vat", "2026-10-01", through),
        last_year: await alone(
          "total_net_sales_excl_vat",
          "2025-10-01",
          lastYear,
        ),
        target_to_date: await alone(
          "plan_total_net_sales_excl_vat",
          "2026-10-01",
          through,
        ),
        full_target: await alone(
          "plan_total_net_sales_excl_vat",
          "2026-10-01",
          "2026-12-31",
        ),
      });
      // Each query is a filtered measure per window in one explore, never a
      // filter over the whole query, and the batch's freshness rides along.
      const first = reads[0] ?? "";
      expect(first).toContain(
        "through: max(fct_orders_base__orders.order_created_date)",
      );
      expect(first).not.toContain("filters {");
      for (const [start, end] of [
        ["2025-10-01", "2025-12-31"],
        ["2026-10-01", "2026-12-31"],
      ] as const)
        expect(first).toContain(
          `total_net_sales_excl_vat | where(${DATE} >= @${start}, ${DATE} <= @${end})`,
        );
      if (open) {
        // Data runs past yesterday: the assumed so-far window was right.
        expect(through).toBe("2026-10-19");
        expect(asked).toBe(1);
      } else {
        // Data ends before the closed quarter does: the so-far and
        // last-year windows are read again to the fact's last day, alone.
        expect(through < "2026-12-31").toBe(true);
        expect(asked).toBe(2);
        const again = reads[1] ?? "";
        expect(again).not.toContain("max(");
        expect(again).toContain(`<= @${through})`);
        expect(again).toContain(`<= @${lastYear})`);
        expect(again).not.toContain("<= @2026-12-31)");
      }
      // One Cerbos decision and one audit row for each query the read sent,
      // and one more for each comparison query above.
      const decided = await migrator.query<{ count: string }>(
        "select count(*)::text as count from audit_event where principal_id=$1 and action='query' and status='decided'",
        [caller.id],
      );
      expect(Number(decided.rows[0]?.count)).toBe(asked + 4);
    }
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${key}`,
    ]);
  }
}, 120_000);
it("reads the authorized plan in the current and full windows through the query service", async () => {
  const key = await addPlanMetric();
  try {
    pages.goals = [
      {
        ...company(),
        root: SALES,
        tree: { ...node(SALES), target: { kind: "budget", value: null } },
      },
    ];
    const { goals, reads, queries } = application();
    const caller = person(["viewer"]);
    const answer = await goals(caller, { year: 2026 });
    expect(answer.plan.key).toBe("company");
    expect(answer.tree[0]?.so_far).not.toBeNull();
    const through = answer.period.through;
    if (through === null) throw new Error("The fixture must have goal data");
    for (const [end, field] of [
      [through, "target_to_date"],
      [answer.period.end, "full_target"],
    ] as const) {
      const target = await queries.queryDataset(caller, {
        dataset: "ecommerce_sales",
        aql: `explore { measures { value: plan_total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @${end} } }`,
      });
      const planned = target.result.records[0]?.[0] ?? null;
      // Goals writes each exact decimal without trailing fraction zeros. The
      // plan column is decimal(18, 4), so a whole period's budget such as
      // 146893.23 comes back from the query service as 146893.2300.
      expect(answer.tree[0]?.[field]).toBe(
        typeof planned === "string"
          ? planned.replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, "")
          : planned,
      );
      expect(
        reads.some((aql) =>
          aql.includes(
            `plan_total_net_sales_excl_vat | where(dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @${end})`,
          ),
        ),
      ).toBe(true);
    }
    // The plan is read in those two windows only, beside the actuals.
    expect(
      reads.flatMap((aql) => [
        ...aql.matchAll(/plan_total_net_sales_excl_vat \| where/gu),
      ]),
    ).toHaveLength(2);
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${key}`,
    ]);
  }
});
it("makes an undated alternate plan root null without failing the selected plan", async () => {
  const undated = "ecommerce_sales.number_of_orders";
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic','number_of_orders',dataset,datasets,'{}'::jsonb from catalog_node where id=$2",
    [`metric:${undated}`, `metric:${SALES}`],
  );
  try {
    pages.goals?.push({
      ...company(),
      team: "other",
      root: undated,
      tree: node(undated),
      file: "goals/2026/other.yml",
    });
    const answer = await application().goals(person(["viewer"]), {
      year: 2026,
    });
    expect(answer.tree[0]?.so_far).not.toBeNull();
    expect(answer.plans.find((plan) => plan.key === "other")?.root).toBeNull();
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${undated}`,
    ]);
  }
});
it("reuses catalog visibility for the request while auditing every metric read", async () => {
  const authorize = vi.spyOn(authorizer, "authorize");
  const caller = person(["admin"]);
  try {
    const answer = await application().goals(caller, { year: 2026 });
    expect(answer.summary.goals).toBe(2);
    expect(
      authorize.mock.calls.filter(
        ([, action, resources]) =>
          action === "describe" &&
          resources.some((resource) => resource.kind === "dataset"),
      ),
    ).toHaveLength(1);
    const audited = await migrator.query<{ count: string }>(
      "select count(*)::text as count from audit_event where principal_id=$1 and action='describe' and resource_kind='catalog' and resource_id=any($2::text[]) and decision='allow'",
      [caller.id, [`metric:${SALES}`, `metric:${HIDDEN}`]],
    );
    expect(audited.rows[0]?.count).toBe("2");
  } finally {
    authorize.mockRestore();
  }
});
it("uses an explicit period's year and includes leap day in last year's full period", async () => {
  pages.goals = [{ ...company(), year: 2025, root: SALES, tree: node(SALES) }];
  const { goals, reads } = application(
    fixture.datasets,
    new Date("2027-01-01T12:00:00Z"),
  );
  const answer = await goals(person(["viewer"]), { period: "2025-02" });
  expect(answer.plan.year).toBe(2025);
  expect(reads.some((aql) => aql.includes("@2024-02-29"))).toBe(true);
});
it("caps through at the last full day before applying maturity and caps closed periods at their end", async () => {
  pages.goals = [{ ...company(), root: SALES, tree: node(SALES) }];
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{values,matures_after_days}','2'::jsonb) where id=$1",
    [`metric:${SALES}`],
  );
  const early = application(fixture.datasets, new Date("2026-01-10T12:00:00Z"));
  expect(
    (await early.goals(person(["viewer"]), { year: 2026, period: "2026-01" }))
      .period.through,
  ).toBe("2026-01-07");
  const { goals } = application();
  expect(
    (await goals(person(["viewer"]), { year: 2026, period: "2026-01" })).period
      .through,
  ).toBe("2026-01-31");
  expect(
    (await goals(person(["viewer"]), { year: 2026, period: "2026-12" })).period
      .through,
  ).toBeNull();
});
it("uses custom status thresholds from the selected plan", async () => {
  const level = {
    ...node(SALES),
    target: { kind: "level" as const, value: "1" },
  };
  pages.goals = [{ ...company(), root: SALES, tree: level }];
  const { goals } = application();
  const first = await goals(person(["viewer"]), { year: 2026 });
  const actual = first.tree[0]?.so_far;
  if (actual == null || GoalDecimal.of(actual).zero)
    throw new Error("The fixture needs positive sales");
  pages.goals = [
    {
      ...company(),
      root: SALES,
      tree: { ...level, target: { kind: "level", value: actual } },
      status: {
        at_risk: "1.01",
        off_track: "0.99",
        band: { on_track: "0.01", at_risk: "0.02" },
      },
    },
  ];
  const answer = await application().goals(person(["viewer"]), { year: 2026 });
  expect(answer.tree[0]).toMatchObject({ pace: "1.000000", status: "at_risk" });
});
it("identifies a missing plan within an existing year", async () => {
  await expect(
    application().goals(person(["viewer"]), { year: 2026, plan: "typo" }),
  ).rejects.toMatchObject({
    code: "goals.plan_unavailable",
    field: "plan",
    value: "typo",
    suggestion: "Choose one of these plans: company.",
  });
});
it("keeps actuals available when a budget attachment read is hidden", async () => {
  // Metric names are unique, so the budget read's boundary is this metric's
  // own datasets. One the viewer may not query hides the budget records.
  await migrator.query(
    "update catalog_node set datasets=array['ecommerce_sales','ecommerce_profit'] where id=$1",
    [`metric:${SALES}`],
  );
  try {
    pages.record_types = [
      {
        name: "budget",
        attach: {
          date: "period",
          metrics: [
            { dataset: "ecommerce_sales", metric: "total_net_sales_excl_vat" },
          ],
        },
        fields: [{ name: "value", type: "number", required: true }],
        edit: "owner",
        owners_from: ["budget"],
        split_by: { total_net_sales_excl_vat: ["country"] },
      },
    ];
    const answer = await application().goals(person(["viewer"]), {
      year: 2026,
      split: [`${SALES}:country`],
    });
    expect(answer.tree[0]?.so_far).not.toBeNull();
    expect(answer.tree[0]?.split).toEqual({
      dimensions: ["country"],
      entered_by: null,
    });
    expect(answer.splits[0]?.budgeted).toBe(false);
  } finally {
    await migrator.query(
      "update catalog_node set datasets=array['ecommerce_sales'] where id=$1",
      [`metric:${SALES}`],
    );
  }
});
it("derives entered_by and budgeted splits from live budget records", async () => {
  const key = await addPlanMetric();
  const now = new Date();
  const year = now.getUTCFullYear();
  const start = new Date(Date.UTC(year, now.getUTCMonth(), 1))
    .toISOString()
    .slice(0, 10);
  const end = new Date(Date.UTC(year, now.getUTCMonth() + 1, 0))
    .toISOString()
    .slice(0, 10);
  pages.goals = [
    {
      ...company(),
      year,
      root: SALES,
      tree: { ...node(SALES), target: { kind: "budget", value: null } },
    },
  ];
  pages.record_types = [
    {
      name: "budget",
      attach: {
        date: "period",
        metrics: [
          { dataset: "ecommerce_sales", metric: "total_net_sales_excl_vat" },
        ],
      },
      fields: [{ name: "value", type: "number", required: true, scale: 2 }],
      edit: "owner",
      owners_from: ["budget"],
      split_by: { total_net_sales_excl_vat: ["country"] },
    },
  ];
  try {
    await deployRecordTypes(roleUrl("migrator"), pages.record_types);
    await migrator.query(
      "with inserted as (insert into record(type,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind) values('budget','total_net_sales_excl_vat',$1,$2,'month',$3::jsonb,'goals-test','person') returning id) insert into record_version(record_id,version,fields,author) select id,1,'{\"value\":1000}'::jsonb,'goals-test' from inserted",
      [start, end, JSON.stringify({ country: "DK" })],
    );
    const served = application(fixture.datasets, now);
    const queries = vi.spyOn(pool, "query");
    const answer = await served.goals(person(["viewer"]), {
      year,
      period: String(year),
      split: [`${SALES}:country`],
    });
    // The budget records are read for their splits alone, so the database is
    // asked for none of their authors' names.
    expect(
      queries.mock.calls.filter(([sql]) =>
        JSON.stringify(sql).includes("having count(*)=1"),
      ),
    ).toHaveLength(0);
    queries.mockRestore();
    expect(answer.tree[0]?.split).toEqual({
      dimensions: ["country"],
      entered_by: "country",
    });
    expect(answer.splits[0]?.budgeted).toBe(true);
    expect(answer.splits[0]?.dimension).toBe("country");
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${key}`,
    ]);
  }
});

it("keeps populated datasets current when another dataset's row scope has no data", async () => {
  const fact = "fct_orders_base__order_lines";
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{values,date}',to_jsonb($1::text)) where id=$2",
    [`${fact}.order_created_date`, `metric:${HIDDEN}`],
  );
  await migrator.query(
    "update catalog_node set attrs=attrs || $1::jsonb where id='dataset:ecommerce_profit'",
    [
      JSON.stringify({
        row_scoped: true,
        semantic_source_digest: fixtureSemanticDigest(),
      }),
    ],
  );
  const serving = {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    rowRules: (dataset: string) =>
      dataset === "ecommerce_profit"
        ? [
            {
              field: `${fact}.shipping_country_code`,
              attribute: "markets",
              table: `marts.${fact}`,
              column: "shipping_country_code",
            },
          ]
        : [],
    rowJoins: () => [],
  };
  pages.goals = [
    { ...company(), root: SALES, tree: node(SALES, [node(HIDDEN)]) },
  ];
  const { goals, reads } = application(serving);
  const answer = await goals(
    { ...person(["admin"]), attributes: { markets: ["ZZ"] } },
    { year: 2026 },
  );
  expect(answer.period.through).not.toBeNull();
  expect(answer.tree[0]?.so_far).not.toBeNull();
  expect(answer.tree[0]?.children[0]).toMatchObject({
    so_far: null,
    target_to_date: null,
    full_target: null,
    pace: null,
    gap: null,
    landing: null,
    last_year: null,
    status: null,
  });
  expect(
    reads.filter((aql) => aql.includes(`${fact}.order_created_date`)),
  ).toHaveLength(1);
});

it("reads the visible owner and answers the same whether the owner read is refused or there is none", async () => {
  const cookie = await signIn(fixture.built, ["viewer"]);
  const session = (await (
    await from(fixture.built.app, "/api/auth/get-session", {
      headers: { cookie },
    })
  ).json()) as { user: { id: string } };
  // The same live person through MCP's channel, which carries no addresses.
  const mcp = { ...person(["viewer"]), id: session.user.id };
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,'visible-owner@example.com','test'),($2,'hidden-owner@example.com','test') on conflict (metric_key) do update set email=excluded.email",
    [SALES, HIDDEN],
  );
  await migrator.query(
    "insert into person_title(email,title,set_by) values('visible-owner@example.com','Head of sales','test'),('hidden-owner@example.com','Head of finance','test')",
  );
  try {
    const { app } = application();
    const response = await from(app, "/api/v1/goals?year=2026&period=2026-Q4", {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    const browser = goalsAnswer.parse(await response.json());
    expect(browser.tree[0]?.metric.owner).toEqual({
      email: "visible-owner@example.com",
      name: null,
      title: "Head of sales",
    });
    expect(JSON.stringify(browser)).not.toContain("hidden-owner@example.com");
    expect(JSON.stringify(browser)).not.toContain("Head of finance");
    // The aggregate audit row names each owner the answer disclosed.
    const audited = await migrator.query<{ metrics: string[] }>(
      "select metrics from audit_event where principal_id=$1 and resource_kind='goals' and decision='allow'",
      [session.user.id],
    );
    expect(audited.rows.map((row) => row.metrics)).toEqual([
      ["period:2026-Q4", `owner:${SALES}`],
    ]);
    const read = await application().goals(mcp, { year: 2026 });
    expect(read.tree[0]?.metric.owner).toEqual({
      name: null,
      title: "Head of sales",
    });
    expect(JSON.stringify(read.tree[0]?.metric.owner)).not.toContain("@");
    expect(JSON.stringify(read)).not.toContain("owner@example.com");
    // Every other channel of the same live person. Only mb's own OAuth token
    // carries the address (people-access spec: no MCP or other client access
    // to people's addresses, and API keys are not mb).
    const oauth = (client: string) => ({
      kind: "oauth" as const,
      id: client,
      sessionId: "goals-session",
      issuedAt: NOW.getTime(),
      expiresAt: NOW.getTime() + 3_600_000,
    });
    const channels: [string, Principal, boolean][] = [
      [
        "impersonating admin",
        {
          ...mcp,
          via: "browser",
          client_id: null,
          connection: { kind: "session", id: "goals-session" },
          impersonation: {
            id: randomUUID(),
            actor_person_id: "goals-admin",
            actor_session_id: "goals-admin-session",
            expires_at: new Date(NOW.getTime() + 900_000).toISOString(),
          },
        },
        false,
      ],
      [
        "mb-cli OAuth token",
        {
          ...mcp,
          via: "api",
          client_id: "mb-cli",
          connection: oauth("mb-cli"),
        },
        true,
      ],
      [
        "another OAuth client through the API",
        {
          ...mcp,
          via: "api",
          client_id: "other-client",
          connection: oauth("other-client"),
        },
        false,
      ],
      [
        "mb-cli client id on another client's token",
        {
          ...mcp,
          via: "api",
          client_id: "mb-cli",
          connection: oauth("other-client"),
        },
        false,
      ],
      [
        "mb-cli token through MCP",
        {
          ...mcp,
          via: "mcp",
          client_id: "mb-cli",
          connection: oauth("mb-cli"),
        },
        false,
      ],
      [
        "personal API key",
        {
          ...mcp,
          via: "api",
          client_id: null,
          connection: { kind: "api_key", id: "goals-key" },
        },
        false,
      ],
    ];
    // The goals service passes the reader's owner through unchanged, as the
    // browser and MCP reads above show, so each channel asks the reader.
    const owners = createMetricOwnerReader({ pool });
    for (const [channel, principal, email] of channels) {
      const owner = await owners.ownerOf(principal, SALES, ["ecommerce_sales"]);
      expect({ channel, owner }).toEqual({
        channel,
        owner: {
          ...(email ? { email: "visible-owner@example.com" } : {}),
          name: null,
          title: "Head of sales",
        },
      });
    }
    // Only a live person reads owners: a banned or unknown user reads none.
    await migrator.query(
      `update "user" set banned=true,ban_reason='goals test' where id=$1`,
      [session.user.id],
    );
    try {
      expect(
        (await application().goals(mcp, { year: 2026 })).tree[0]?.metric.owner,
      ).toBeNull();
    } finally {
      await migrator.query(
        'update "user" set banned=false,ban_reason=null where id=$1',
        [session.user.id],
      );
    }
    expect(
      (await application().goals(person(["viewer"]), { year: 2026 })).tree[0]
        ?.metric.owner,
    ).toBeNull();
    const refused = await application(fixture.datasets, NOW, {
      ownerOf: () => Promise.reject(notFound("metric_not_found")),
    }).goals(mcp, { year: 2026 });
    await migrator.query("delete from metric_owner where metric_key=$1", [
      SALES,
    ]);
    const none = await application().goals(mcp, { year: 2026 });
    expect(refused).toEqual(none);
    expect(refused.tree[0]?.metric.owner).toBeNull();
    // Any other failure is not an absent owner.
    await expect(
      application(fixture.datasets, NOW, {
        ownerOf: () => Promise.reject(new Error("owners offline")),
      }).goals(mcp, { year: 2026 }),
    ).rejects.toThrow();
  } finally {
    await migrator.query(
      "delete from metric_owner where metric_key=any($1::text[])",
      [[SALES, HIDDEN]],
    );
    await migrator.query(
      "delete from person_title where email=any($1::text[])",
      [["visible-owner@example.com", "hidden-owner@example.com"]],
    );
  }
});
it("refuses a page export renderer, whose path guard never admits goals", async () => {
  const renderer = {
    ...person(["viewer"]),
    via: "api" as const,
    page_export: {
      id: randomUUID(),
      catalog_datasets: ["ecommerce_sales"],
      query_datasets: ["ecommerce_sales"],
      row_scopes: {},
      alert_sources: {},
      record_sources: {},
      alert_rules: [],
      reference_date: "2026-10-20",
      conditions: [],
      format: "pdf",
      filters: [],
    },
  };
  const { goals, reads } = application();
  await expect(goals(renderer, { year: 2026 })).rejects.toMatchObject({
    status: 403,
  });
  expect(reads).toEqual([]);
  for (const path of ["/api/v1/goals", "/api/v1/goals/"])
    expect(
      exportReadPath(
        "GET",
        path,
        "sales/overview",
        ["ecommerce_sales"],
        [SALES],
      ),
    ).toBe(false);
});
it("names the read in its audit row by plan and records the validated input", async () => {
  const { goals } = application();
  const request = randomUUID();
  await goals(person(["viewer"]), { year: 2026, period: "2026-Q4" }, request);
  const { rows } = await migrator.query<{
    resource_id: string;
    metrics: string[];
  }>(
    "select resource_id,metrics from audit_event where request_id=$1 and resource_kind='goals'",
    [request],
  );
  expect(rows).toEqual([
    {
      resource_id: "2026/company",
      metrics: ["period:2026-Q4"],
    },
  ]);
});

const dayLimit = (limit: number) =>
  createRateLimiter(pool, { limit, windowSeconds: 86400 });
const counted = async (id: string) =>
  Number(
    (
      await migrator.query<{ count: number }>(
        "select coalesce(sum(count),0)::int as count from query_rate where principal_id=$1 and bucket='query'",
        [id],
      )
    ).rows[0]?.count,
  );

it("refuses a goals read past its query cap with a coded refusal and runs no query past it", async () => {
  pages.goals = [{ ...company(), root: SALES, tree: node(SALES) }];
  pages.record_types = [
    {
      name: "budget",
      attach: {
        date: "period",
        metrics: [
          { dataset: "ecommerce_sales", metric: "total_net_sales_excl_vat" },
        ],
      },
      fields: [{ name: "value", type: "number", required: true }],
      edit: "owner",
      owners_from: ["budget"],
      split_by: { total_net_sales_excl_vat: ["country"] },
    },
  ];
  const { goals, reads } = application(
    fixture.datasets,
    NOW,
    undefined,
    dayLimit(60),
    1,
  );
  const caller = person(["viewer"]);
  const requestId = randomUUID();
  // The batch's one query takes the only slot; the split is the second.
  await expect(
    goals(caller, { year: 2026, split: [`${SALES}:country`] }, requestId),
  ).rejects.toMatchObject({
    status: 400,
    code: "goals.too_many_queries",
    field: "split",
    value: 2,
    rule: "A goals read runs at most 1 queries.",
    suggestion: "Omit some splits or choose a plan with fewer goals.",
  });
  expect(reads).toHaveLength(1);
  expect(await counted(caller.id)).toBe(1);
}, 60_000);

it("holds the query cap when sibling goals query at the same time", async () => {
  // Gross sales reads another date column, so it is a batch of its own and a sibling of the profit goal.
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic','total_gross_sales_excl_vat',dataset,datasets,jsonb_set(attrs,'{values,date}',to_jsonb($3::text)) from catalog_node where id=$2",
    [
      `metric:${GROSS}`,
      `metric:${SALES}`,
      "fct_orders_base__orders.order_created_date",
    ],
  );
  try {
    const caller = person(["viewer"]);
    // Net and gross sales are two batches whose queries start together, so
    // both reach the cap check at once with one slot between them.
    pages.goals = [
      { ...company(), root: SALES, tree: node(SALES, [node(GROSS)]) },
    ];
    const cap = 1;
    const { goals, reads } = application(
      fixture.datasets,
      NOW,
      undefined,
      dayLimit(60),
      cap,
    );
    await expect(
      goals(caller, { year: 2026 }, randomUUID()),
    ).rejects.toMatchObject({
      status: 400,
      code: "goals.too_many_queries",
      field: "split",
      rule: `A goals read runs at most ${String(cap)} queries.`,
    });
    // Both siblings reach the cap check together; only one may take the last slot.
    expect(reads.length).toBeLessThanOrEqual(cap);
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${GROSS}`,
    ]);
  }
}, 60_000);

it("charges one query token per goals read, however many queries it runs", async () => {
  // Row rules keep one query per window: five queries of one batch per read.
  await withCountryRule(async (scoped) => {
    pages.goals = [{ ...company(), root: GROSS, tree: node(GROSS) }];
    const { goals, reads } = application(scoped, NOW, undefined, dayLimit(60));
    const caller = DENMARK();
    await goals(caller, { year: 2026 });
    const ran = reads.length;
    await goals(caller, { year: 2026 });
    // Each read still decided and audited every query it asked, the second
    // read's too, though kept answers spared anfra running them again.
    const decided = await migrator.query<{ count: string }>(
      "select count(*)::text as count from audit_event where principal_id=$1 and action='query' and status='decided'",
      [caller.id],
    );
    expect(Number(decided.rows[0]?.count)).toBe(2 * ran);
    expect(ran).toBeGreaterThan(2);
    expect(reads.length).toBe(ran);
    expect(await counted(caller.id)).toBe(2);
  });
}, 60_000);

it("charges a browser session's goals read by batch from its browser bucket, and nothing from the query bucket", async () => {
  const { goals } = application(fixture.datasets, NOW, undefined, dayLimit(60));
  const browserTokens = async (id: string) =>
    Number(
      (
        await migrator.query<{ count: number }>(
          "select coalesce(sum(count),0)::int as count from query_rate where principal_id=$1 and bucket='browser_read'",
          [id],
        )
      ).rows[0]?.count,
    );
  const token = person(["viewer"]);
  const browser: Principal = {
    ...person(["viewer"]),
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: randomUUID() },
  };
  await goals(token, { year: 2026 });
  await goals(browser, { year: 2026 });
  const batches = await counted(token.id);
  expect(batches).toBeGreaterThan(0);
  expect(await browserTokens(browser.id)).toBe(batches);
  expect(await counted(browser.id)).toBe(0);
  expect(await browserTokens(token.id)).toBe(0);
});

it("refuses the 61st goals read of a window with 429 and the audit row a refusal writes", async () => {
  const { goals } = application(fixture.datasets, NOW, undefined, dayLimit(60));
  const caller = person(["viewer"]);
  for (let n = 0; n < 60; n++) await goals(caller, { year: 2026 });
  const requestId = randomUUID();
  await expect(goals(caller, { year: 2026 }, requestId)).rejects.toMatchObject({
    status: 429,
    code: "rate_limited",
  });
  expect(await counted(caller.id)).toBe(61);
  const refused = await migrator.query(
    "select decision, status, reason from audit_event where request_id=$1",
    [requestId],
  );
  expect(refused.rows).toEqual([
    { decision: "deny", status: "rate_limited", reason: "rate_limited" },
  ]);
}, 180_000);

it("limits prepaid receipts to the services that share a read and their wiring", async () => {
  const { execFileSync } = await import("node:child_process");
  const files = execFileSync(
    "grep",
    [
      "-rlE",
      "openPrepaidRead|payPrepaidBatch|prepaid",
      "src",
      "--include=*.ts",
    ],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter((file) => file !== "" && !/_test\.ts$|\.test\.ts$/.test(file));
  expect(files.sort()).toEqual([
    "src/app.ts",
    // One row of an entity page's key, read as the reader (createEntityLookup).
    "src/services/entity-lookup.ts",
    "src/services/goals.ts",
    "src/services/metric-rows.ts",
    "src/services/page-read.ts",
    "src/services/query.ts",
    // The lists of names a search reads, as the reader (createNameSearch).
    "src/services/search-names.ts",
  ]);
});

it("charges a query given a forged prepaid receipt", async () => {
  const { queries } = application(
    fixture.datasets,
    NOW,
    undefined,
    dayLimit(60),
  );
  const caller = person(["viewer"]);
  await queries
    .queryDataset(
      caller,
      {
        dataset: "ecommerce_sales",
        aql: "from ecommerce_sales select count: count()",
      },
      { prepaid: { kind: "prepaid_read" } },
    )
    .catch(() => undefined);
  expect(await counted(caller.id)).toBe(1);
});
