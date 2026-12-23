import { fakeEmbedder } from "../../test/fake-embedder.js";
import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "./ui.js";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { BASE, build, from, signIn } from "../../test/service-account.js";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { createBookService } from "./book.js";
import { createCatalogService, pageFigureNames } from "./catalog.js";
import { deadlinedPool } from "./deadlined-pool.js";
import {
  createMetricExplain,
  rangeValueAql,
  readValue,
} from "./metric-explain.js";
import { numeric } from "./metric-values-data.js";
import { createPageMarkdown } from "./page-markdown.js";
import { createPageService, type PageAnswer, type PageDeps } from "./pages.js";
import { createQueryResultStore } from "./query-results-store.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { createQueryService, queryHash } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import { createSearchService } from "./search.js";
import { blockKey, findBlock } from "./space-blocks.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const SALES = "ecommerce_sales";
const PROFIT = "ecommerce_profit";
/** Open to every reader; holds a decoy with the hidden term's name. */
const MARKETING = "ecommerce_marketing";
const HOMES: Record<string, string> = {
  total_net_sales_excl_vat: SALES,
  total_net_sales_before_refunds_excl_vat: SALES,
  total_refunds_excl_vat: SALES,
  number_of_orders: SALES,
  average_order_value_excl_vat: SALES,
  total_cost_of_goods_sold_excl_vat: PROFIT,
};
const ROOT = `${SALES}.total_net_sales_excl_vat`;
const HIDDEN = `${PROFIT}.total_cost_of_goods_sold_excl_vat`;
const ranges = {
  current: { start: "2026-08-01", end: "2026-10-31" },
  comparison: { start: "2025-08-01", end: "2025-10-31" },
};

const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "explain-"));
const api = deadlinedPool(roleUrl("api_rw"));
const auditPool = deadlinedPool(roleUrl("audit_writer"));
const migrator = deadlinedPool(roleUrl("migrator"));
const cerbos = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const limiter = createRateLimiter(api, { limit: 1000, windowSeconds: 86400 });
let anfra: AnfraFixture;
let fixture: Fixture;
let datasets: ReturnType<typeof loadDatasetCatalog>;
let headers: Record<string, Record<string, string>>;

const values = {
  date: "dim_ecommerce_high_level__dates.calendar_date",
  periods: ["28d"],
  period: "28d",
  compare: "last_year",
  grain: "auto",
  breakdowns: {},
  breakdown: "none",
};
const child = (metric: string, sign = 1) => ({ metric, sign });

/** net sales = before refunds - refunds - cost of goods; = orders * order value * cost of goods; two influences. The cost of goods is in the restricted profit dataset. */
async function seed(db: Fixture["db"]) {
  const metric = (id: string, dataset: string, tree: unknown[] = []) => ({
    id: `metric:${dataset}.${id}`,
    kind: "metric",
    name: id,
    attrs: {
      tags: [
        `domain:${dataset === SALES ? "sales" : "finance"}`,
        "tier:driver",
      ],
      values,
      tree,
    },
    dataset,
    datasets: [dataset],
  });
  const nodes = [
    metric("total_net_sales_excl_vat", SALES, [
      {
        operator: "sum",
        children: [
          child("total_net_sales_before_refunds_excl_vat"),
          child("total_refunds_excl_vat", -1),
          child("total_cost_of_goods_sold_excl_vat", -1),
        ],
      },
      {
        operator: "product",
        children: [
          child("number_of_orders"),
          child("average_order_value_excl_vat"),
          child("total_cost_of_goods_sold_excl_vat"),
        ],
      },
      {
        operator: "influences",
        children: [
          child("average_order_value_excl_vat"),
          child("total_cost_of_goods_sold_excl_vat"),
        ],
      },
    ]),
    metric("total_net_sales_before_refunds_excl_vat", SALES),
    metric("total_refunds_excl_vat", SALES),
    metric("number_of_orders", SALES),
    metric("average_order_value_excl_vat", SALES),
    metric("total_cost_of_goods_sold_excl_vat", PROFIT),
  ];
  await db.query("savepoint explain_seed");
  await db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
     select id, kind, 'semantic', name, attrs, dataset, datasets
       from jsonb_to_recordset($1::jsonb) as seeded(
         id text, kind text, name text, attrs jsonb, dataset text, datasets text[])`,
    [JSON.stringify(nodes)],
  );
}

type Masking = Pick<
  Parameters<typeof createQueryService>[0],
  "maskingKey" | "tagPolicies"
>;

/**
 * The real catalog and query services, with every Cerbos query decision and
 * every anfra question recorded. `refuseQuery` names a dataset whose query
 * Cerbos refuses on top of the policy, as a narrower policy would.
 */
function governed(refuseQuery?: string, masking: Masking = {}) {
  const decided: { action: string; dataset: string }[] = [];
  const asked: string[] = [];
  const authorizer: Authorizer = {
    ...cerbos,
    authorize: async (principal, action, resources) => {
      const answers = await cerbos.authorize(principal, action, resources);
      for (const resource of resources)
        if (action === "query" && resource.kind === "dataset")
          decided.push({ action, dataset: resource.id });
      return answers.map(
        (allowed, index) =>
          allowed &&
          !(action === "query" && resources[index]?.id === refuseQuery),
      );
    },
  };
  const engine: SemanticEngine = eachRun(
    anfra.engine,
    (run, principal, input, onBatch) => {
      asked.push(input.aql);
      return run(principal, input, onBatch);
    },
  );
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool: api,
    results: createQueryResultStore(api),
    authorizer,
    audit,
    limiter,
    engine,
    catalog: datasets,
    publicBaseUrl: new URL(BASE),
    ...masking,
  });
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    audit,
    catalog: datasets,
    reports: { visibleReportIds: () => Promise.resolve([]) },
  });
  return {
    decided,
    asked,
    queries,
    catalog,
    explain: createMetricExplain({ catalog, queries }),
  };
}

const auditOf = async (principal: Principal) =>
  (
    await migrator.query<{
      action: string;
      decision: string;
      dataset: string | null;
      aql_hash: string | null;
    }>(
      "select action, decision, dataset, aql_hash from audit_event where principal_id = $1 order by id",
      [principal.id],
    )
  ).rows;

const pages: PageCatalog = {
  shell: {
    groups: [
      {
        name: "Metrics Book",
        book: true,
        pages: ["guides/start", "guides/finance"],
      },
    ],
    filters: [],
    exports: [],
    csv: false,
  },
  pages: [
    ["guides/start", "everyone"],
    ["guides/finance", ["admin"]],
  ].map(([path, audience]) => ({
    path: String(path),
    title: String(path),
    parent: null,
    subpages: [],
    tab: String(path),
    subtitle: "A guide.",
    kind: "guide" as const,
    layout_definition: STANDARD_LAYOUT,
    parameter: null,
    dimension: null,
    filters: [],
    exports: ["markdown" as const],
    csv: false,
    audience: audience === "everyone" ? ("everyone" as const) : ["admin"],
    reading_minutes: 4,
    sections: [],
  })),
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
  areas: [
    { name: "sales", label: "Sales", question: "Do we sell more?", order: 1 },
    {
      name: "finance",
      label: "Finance",
      question: "Do we keep money?",
      order: 2,
    },
  ],
};

function restApp() {
  const { queries, catalog } = governed();
  const search = createSearchService({
    authorizer: cerbos,
    audit,
    catalog: datasets,
    pool: { ...fixture.pool, query: api.query.bind(api) },
    limiter,
    embedder: null,
    reports: { names: () => [], attributes: () => Promise.resolve(null) },
  });
  const pageService = createPageService({
    pool: api,
    pages,
    authorizer: cerbos,
    catalog: datasets,
    catalogService: catalog,
    audit,
  });
  return createApp({
    pool: api,
    auth: build([]).auth,
    apiKeys: apiKeyRuntime(api),
    gitSha: "910b92c",
    logger,
    catalog,
    search,
    queries,
    book: createBookService({ pages, pageService, catalog, queries, audit }),
  });
}
const get = (path: string, credential?: Record<string, string>) =>
  from(restApp(), `/api/v1${path}`, { headers: credential });
const RANGE = `from=${ranges.current.start}&to=${ranges.current.end}&compare_from=${ranges.comparison.start}&compare_to=${ranges.comparison.end}`;

async function wire(response: Response) {
  return {
    status: response.status,
    headers: [...response.headers]
      .filter(([name]) => name !== "x-request-id")
      .sort(([left], [right]) => left.localeCompare(right)),
    body: await response.text(),
  };
}

beforeAll(async () => {
  anfra = await warmAnfraFixture();
  const session = build([]);
  headers = {};
  for (const [name, roles] of Object.entries({
    viewer: ["viewer"],
    admin: ["admin"],
  }))
    headers[name] = { cookie: await signIn(session, roles), origin: BASE };
  writeProjectCatalog(
    root,
    {
      datasets: [
        { name: SALES, tags: ["domain:sales"], template: null },
        { name: PROFIT, tags: ["domain:finance"], template: null },
        { name: MARKETING, tags: ["domain:marketing"], template: null },
      ],
      // What mb build writes: each tree metric's own dataset.
      metrics: Object.fromEntries(
        Object.entries(HOMES).map(([metric, dataset]) => [
          metric,
          {
            dataset,
            who_may_see: "",
            where_it_sits:
              metric === "total_net_sales_excl_vat"
                ? {
                    parent: null,
                    siblings: [],
                    children: [
                      child("total_net_sales_before_refunds_excl_vat"),
                      child("total_refunds_excl_vat", -1),
                      child("total_cost_of_goods_sold_excl_vat", -1),
                    ].map((entry) => ({
                      ...entry,
                      dataset: HOMES[entry.metric],
                    })),
                  }
                : null,
            documentation: {},
            moves_with: [],
          },
        ]),
      ),
    },
    ["finance"],
  );
  datasets = loadDatasetCatalog(root);
}, 180_000);

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  await seed(fixture.db);
}, 60_000);

afterEach(() => fixture.remove());

afterAll(async () => {
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
  anfra.close();
  rmSync(root, { recursive: true, force: true });
});

it("decides and audits every bridge value read, and never reads a term the caller may not see", async () => {
  const { explain, decided, asked } = governed();
  const viewer = person(["viewer"], "explain-security-");
  const [dataset, metric] = ROOT.split(".");
  const answer = await explain.bridge(
    viewer,
    { dataset: String(dataset), metric: String(metric) },
    ranges,
  );
  // The cost of goods is hidden, so the sum collapses: the net sales less the
  // visible terms would be the cost of goods.
  expect(answer.lines).toEqual([
    { visible: false },
    expect.objectContaining({
      visible: true,
      metric: "total_net_sales_excl_vat",
      kind: "subtotal",
      share: null,
    }),
  ]);
  expect(JSON.stringify(answer)).not.toMatch(/cost_of_goods|refunds/u);
  // Only the asked metric, read for the range and its comparison.
  expect(asked).toHaveLength(2);
  expect(asked.join("\n")).not.toMatch(/cost_of_goods|refunds/u);
  expect(decided).toHaveLength(asked.length);
  for (const entry of decided) expect(entry.dataset).toContain(SALES);
  const rows = await auditOf(viewer);
  for (const aql of asked)
    expect(
      rows.some(
        (row) =>
          row.action === "query" &&
          row.decision === "allow" &&
          row.dataset === SALES &&
          row.aql_hash === queryHash(aql),
      ),
      aql,
    ).toBe(true);
  expect(rows.some((row) => row.dataset === PROFIT)).toBe(false);
  // Each tree read is a catalog describe of its own.
  expect(
    rows.filter((row) => row.action === "describe").length,
  ).toBeGreaterThan(0);
});

it("splits drivers only when every term is visible, and hides a term's influence reason", async () => {
  const { explain, asked } = governed();
  const [dataset, metric] = ROOT.split(".");
  const ref = { dataset: String(dataset), metric: String(metric) };
  const viewer = await explain.drivers(
    person(["viewer"], "explain-security-"),
    ref,
    ranges,
  );
  // No visible term either: the net sales over them would be the hidden one.
  expect(viewer.terms).toEqual([{ visible: false }]);
  expect(viewer.sentence).not.toMatch(/order|points/u);
  expect(viewer.influences.map((entry) => entry.visible)).toEqual([
    true,
    false,
  ]);
  expect(JSON.stringify(viewer)).not.toMatch(/cost_of_goods|number_of_orders/u);
  expect(asked.join("\n")).not.toMatch(/cost_of_goods|number_of_orders/u);
  const admin = await explain.drivers(
    person(["admin"], "explain-security-"),
    ref,
    ranges,
  );
  expect(admin.terms.map((term) => term.visible)).toEqual([true, true, true]);
  expect(admin.influences.map((entry) => entry.visible)).toEqual([true, true]);
});

it("answers a hidden root byte for byte like a missing metric, before any value read", async () => {
  for (const kind of ["bridge", "drivers"]) {
    const [dataset, metric] = HIDDEN.split(".");
    const hidden = await get(
      `/metrics/${String(dataset)}/${String(metric)}/${kind}?${RANGE}`,
      headers.viewer,
    );
    const missing = await get(
      `/metrics/${String(dataset)}/missing_metric/${kind}?${RANGE}`,
      headers.viewer,
    );
    expect(hidden.status).toBe(404);
    expect(await wire(hidden)).toEqual(await wire(missing));
    const allowed = await get(
      `/metrics/${String(dataset)}/${String(metric)}/${kind}?${RANGE}`,
      headers.admin,
    );
    // The cost of goods has no sum or product edge of its own.
    expect(allowed.status).toBe(400);
    expect(await allowed.json()).toMatchObject({
      error: `metric_tree.no_${kind === "bridge" ? "sum" : "product"}_edge`,
    });
  }
});

it("refuses each new route without a credential, and a cross-site values read", async () => {
  const [dataset, metric] = ROOT.split(".");
  for (const path of [
    `/metrics/${String(dataset)}/${String(metric)}/bridge?${RANGE}`,
    `/metrics/${String(dataset)}/${String(metric)}/drivers?${RANGE}`,
    "/book",
    "/book/areas/sales",
  ]) {
    const response = await get(path);
    expect(response.status, path).toBe(401);
    expect(response.headers.get("cache-control"), path).toBe("no-store");
  }
  const crossSite = await get(
    `/metrics/${String(dataset)}/${String(metric)}/bridge?${RANGE}`,
    { ...headers.viewer, "sec-fetch-site": "cross-site" },
  );
  expect(crossSite.status).toBe(403);
  // The book's answers carry values too, so they refuse a cross-site page.
  for (const path of ["/book", "/book/areas/sales"])
    expect(
      (await get(path, { ...headers.viewer, "sec-fetch-site": "cross-site" }))
        .status,
      path,
    ).toBe(403);
  const bridge = await get(
    `/metrics/${String(dataset)}/${String(metric)}/bridge?${RANGE}`,
    headers.viewer,
  );
  expect(bridge.status).toBe(200);
  const read: unknown = await bridge.json();
  expect(read).toMatchObject({
    period: {
      from: ranges.current.start,
      to: ranges.current.end,
      comparison_from: ranges.comparison.start,
      comparison_to: ranges.comparison.end,
    },
    truncated: false,
    lines: [
      { visible: false },
      { visible: true, kind: "subtotal", share: null },
    ],
  });
  expect(JSON.stringify(read)).not.toMatch(/cost_of_goods|refunds/u);
  const admin: unknown = await (
    await get(
      `/metrics/${String(dataset)}/${String(metric)}/bridge?${RANGE}`,
      headers.admin,
    )
  ).json();
  expect(admin).toMatchObject({
    lines: [
      { visible: true, kind: "start" },
      { visible: true, kind: "step", sign: -1 },
      { visible: true, kind: "step", sign: -1 },
      { visible: true, kind: "subtotal" },
    ],
  });
  // The drivers route over REST collapses the hidden product term too.
  const drivers: unknown = await (
    await get(
      `/metrics/${String(dataset)}/${String(metric)}/drivers?${RANGE}`,
      headers.viewer,
    )
  ).json();
  expect(drivers).toMatchObject({ terms: [{ visible: false }] });
  expect(JSON.stringify(drivers)).not.toMatch(
    /cost_of_goods|number_of_orders/u,
  );
});

it("reads a guide's last 90 days against the same days a year before without dates", async () => {
  const [dataset, metric] = ROOT.split(".");
  const response = await get(
    `/metrics/${String(dataset)}/${String(metric)}/bridge`,
    headers.viewer,
  );
  expect(response.status).toBe(200);
  const yesterday = new Date(Date.now() - 86_400_000)
    .toISOString()
    .slice(0, 10);
  expect(await response.json()).toMatchObject({
    period: { to: yesterday, comparison_from: expect.any(String) as unknown },
  });
  const half = await get(
    `/metrics/${String(dataset)}/${String(metric)}/bridge?from=2026-01-01`,
    headers.viewer,
  );
  expect(half.status).toBe(400);
});

it("serves inferred edge and figure names only when the reader may see their words", async () => {
  const metric = "total_net_sales_excl_vat";
  const sibling = "number_of_orders";
  const inferred = "total_cost_of_goods_sold_excl_vat";
  const ref = { dataset: SALES, metric };
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('short_name', $1::text) where id = any($2::text[])",
    [inferred, [`metric:${ROOT}`, `metric:${SALES}.${sibling}`]],
  );
  const { catalog } = governed();
  const [guide] = pages.pages;
  if (!guide) throw new Error("Missing guide fixture");
  const dashboard: PageCatalog["pages"][number] = {
    ...guide,
    sections: [
      {
        blocks: [
          { kpi_tiles: { metrics: [ref, { ...ref, label: "Own" }] } },
          { table: { columns: [ref] } },
          {
            profit_and_loss: {
              lines: [{ label: "Group", lines: [{ metric: ref }] }],
            },
          },
          { prose: { text: "See the figure.", metrics: [ref] } },
        ],
      },
    ],
  };
  const service = createPageService({
    pool: { ...fixture.pool, query: api.query.bind(api) } as PageDeps["pool"],
    pages: {
      ...pages,
      pages: [dashboard],
      figure_name_metrics: { [dashboard.path]: [ROOT] },
    },
    authorizer: cerbos,
    catalog: datasets,
    catalogService: catalog,
    audit,
  });
  for (const [role, permitted] of [
    ["admin", true],
    ["viewer", false],
  ] as const) {
    const who = person([role], "explain-security-");
    const expected = permitted ? inferred : undefined;
    const edges = await catalog.metricEdges(who, { name: ROOT });
    expect(edges.short_name).toBe(expected);
    const term = edges.edges.find((edge) => edge.operator === "product")
      ?.children[0];
    expect(term).toMatchObject({ visible: true, metric: sibling });
    expect(term && "short_name" in term ? term.short_name : undefined).toBe(
      expected,
    );
    const page = await service.getPage(who, dashboard.path, undefined, "plan");
    const label = permitted ? { ...ref, label: inferred } : ref;
    expect(page.sections[0]?.blocks).toEqual([
      { kpi_tiles: { metrics: [label, { ...ref, label: "Own" }] } },
      { table: { columns: [label] } },
      {
        profit_and_loss: {
          lines: [
            {
              label: "Group",
              lines: [{ metric: ref, ...(permitted && { label: inferred }) }],
            },
          ],
        },
      },
      { prose: { text: "See the figure.", metrics: [ref] } },
    ]);
    expect(page).not.toHaveProperty("figure_name_metrics");
    const [listed] = await service.linkPages(who);
    expect(listed?.sections).toEqual(page.sections);
    const statement = dashboard.sections[0]?.blocks[2];
    if (!statement) throw new Error("Missing statement fixture");
    for (const exact of [true, false]) {
      const [savedPage] = await service.linkPages(
        who,
        undefined,
        exact,
        "authored",
      );
      expect(
        findBlock(savedPage?.sections ?? [], "0.2", blockKey(statement)),
      ).toBe("0.2");
    }
  }
});

it("names a hidden metric's figures by its short name as a listed one's, and a restricted hidden one not at all", async () => {
  // AML's `hidden` keeps a metric out of the catalog's lists, not off a page:
  // it is a display flag, never an access rule.
  const shown = { dataset: SALES, metric: "total_net_sales_excl_vat" };
  const restricted = {
    dataset: PROFIT,
    metric: "total_cost_of_goods_sold_excl_vat",
  };
  for (const [id, short] of [
    [ROOT, "Takings"],
    [HIDDEN, "Goods cost"],
  ] as const)
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('short_name', $1::text, 'hidden', true) where id = $2`,
      [short, `metric:${id}`],
    );
  const { catalog } = governed();
  const [guide] = pages.pages;
  if (!guide) throw new Error("Missing guide fixture");
  const dashboard: PageCatalog["pages"][number] = {
    ...guide,
    sections: [
      {
        blocks: [
          { kpi_tiles: { metrics: [shown] } },
          { kpi_tiles: { metrics: [restricted] } },
          { table: { columns: [shown] } },
        ],
      },
    ],
  };
  const service = createPageService({
    pool: { ...fixture.pool, query: api.query.bind(api) } as PageDeps["pool"],
    pages: {
      ...pages,
      pages: [dashboard],
      figure_name_metrics: { [dashboard.path]: [ROOT, HIDDEN] },
    },
    authorizer: cerbos,
    catalog: datasets,
    catalogService: catalog,
    audit,
  });
  const admin = await service.getPage(
    person(["admin"], "explain-security-"),
    dashboard.path,
    undefined,
    "plan",
  );
  expect(admin.sections[0]?.blocks).toEqual([
    { kpi_tiles: { metrics: [{ ...shown, label: "Takings" }] } },
    { kpi_tiles: { metrics: [{ ...restricted, label: "Goods cost" }] } },
    { table: { columns: [{ ...shown, label: "Takings" }] } },
  ]);
  // The viewer may not see the profit dataset: its hidden metric stays as
  // plain as before, with nothing that says what it is called.
  const viewer = person(["viewer"], "explain-security-");
  const page = await service.getPage(viewer, dashboard.path, undefined, "plan");
  const blocks = page.sections[0]?.blocks;
  expect(blocks).toContainEqual({
    kpi_tiles: { metrics: [{ ...shown, label: "Takings" }] },
  });
  expect(blocks).toContainEqual({
    table: { columns: [{ ...shown, label: "Takings" }] },
  });
  expect(JSON.stringify(page)).not.toContain("Goods cost");
  const [listed] = await service.linkPages(viewer);
  expect(listed?.sections).toEqual(page.sections);
  expect(JSON.stringify(listed)).not.toContain("Goods cost");
  // The catalog's own gate, apart from the page's: a reader who may describe
  // only the sales dataset gets no name for the hidden profit metric, and
  // one who may describe the profit dataset does.
  expect(await pageFigureNames(fixture.db, [SALES], [HIDDEN])).toEqual(
    new Map(),
  );
  expect(await pageFigureNames(fixture.db, [PROFIT], [HIDDEN])).toEqual(
    new Map([[HIDDEN, "Goods cost"]]),
  );
});

it("ranks and resolves only aliases the reader may see, including compiled short names", async () => {
  const key = "restricted_cost";
  const short = `Lark ${key}`;
  const manual = "Till receipts";
  const longer = `Auk ${short}`;
  const embedder = fakeEmbedder();
  const { vector } = await embedder.embed(short);
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, dataset, datasets)
     values ($1, 'metric', 'semantic', $2, $3, array[$3]),
            ($4, 'metric', 'semantic', 'fee', $3, array[$3])`,
    [`metric:${PROFIT}.${key}`, key, PROFIT, `metric:${PROFIT}.fee`],
  );
  await fixture.db.query(
    `update catalog_node set attrs = attrs || $2::jsonb, search_text = $3 where id = $1`,
    [
      `metric:${ROOT}`,
      JSON.stringify({
        short_name: short,
        aliases: [short, longer, manual, "fee"],
      }),
      [
        "Net sales",
        `**Definition:** Includes coffee. Also called LARK ${key.toUpperCase()}. Counts invoices.`,
        `**Short name:** ${short}`,
        `**Also called:** LARK ${key.toUpperCase()},`,
        `Ｌark ${key}, ${longer}, ${manual}`,
        `**Aliases:** Lark ${key.toUpperCase()}`,
        `Aliases: ${short}, ${longer}, ${manual}, fee`,
        "Settlements",
      ].join("\n"),
    ],
  );
  await fixture.db.query(
    `update catalog_node set embedding = $2::vector, embedding_model = $3,
     embedding_hash = repeat('1', 64) where id = any($1::text[])`,
    [
      [`metric:${ROOT}`, `metric:${SALES}.number_of_orders`],
      JSON.stringify(vector),
      embedder.model,
    ],
  );
  const search = createSearchService({
    authorizer: cerbos,
    audit,
    catalog: datasets,
    pool: { ...fixture.pool, query: api.query.bind(api) },
    limiter,
    embedder,
    reports: { visibleReportIds: () => Promise.resolve([]) },
  });
  const { catalog } = governed();
  const who = person(["viewer"], "explain-security-");
  const admin = person(["admin"], "explain-security-");
  for (const query of [short.toUpperCase(), "Lark", "Ｌark", "Auk"]) {
    const answer = await search.search(who, { query, kinds: ["metric"] });
    expect(answer.mode).toBe("hybrid");
    expect(answer.anchors.map(({ id }) => id)).not.toContain(`metric:${ROOT}`);
  }
  const hits = async (reader: Principal, query: string) =>
    (await search.search(reader, { query, kinds: ["metric"] })).anchors.find(
      ({ id }) => id === `metric:${ROOT}`,
    );
  expect((await hits(admin, short))?.score).toBeGreaterThanOrEqual(1);
  expect((await hits(who, manual))?.score).toBeGreaterThanOrEqual(1);
  for (const word of ["Settlements", "coffee", "invoices", "receipts"])
    expect((await hits(who, word))?.score, word).toBeGreaterThan(0);
  await expect(catalog.metricEdges(who, { name: short })).rejects.toMatchObject(
    { code: "metric_not_found" },
  );
  for (const [reader, name] of [
    [admin, short],
    [who, manual],
  ] as const)
    expect(await catalog.metricEdges(reader, { name })).toMatchObject({
      dataset: SALES,
      metric: "total_net_sales_excl_vat",
    });
});

it("never resolves a hidden term to a visible metric whose alias is its name", async () => {
  // Metric names are unique (catalog_node_metric_name_uidx); a decoy every
  // reader may see can still carry the hidden term's name as an alias.
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
     values ($1, 'metric', 'semantic', 'cost_of_goods_decoy', $2::jsonb, $3, array[$3])`,
    [
      `metric:${MARKETING}.cost_of_goods_decoy`,
      JSON.stringify({
        tags: ["domain:marketing"],
        values,
        aliases: ["total_cost_of_goods_sold_excl_vat"],
      }),
      MARKETING,
    ],
  );
  const { catalog } = governed();
  const viewer = await catalog.metricEdges(
    person(["viewer"], "explain-security-"),
    { name: ROOT },
  );
  const sum = viewer.edges.find((edge) => edge.operator === "sum");
  expect(sum?.children[2]).toEqual({ visible: false });
  expect(JSON.stringify(viewer)).not.toMatch(/marketing|decoy/u);
  const admin = await catalog.metricEdges(
    person(["admin"], "explain-security-"),
    { name: ROOT },
  );
  expect(
    admin.edges.find((edge) => edge.operator === "sum")?.children[2],
  ).toMatchObject({ visible: true, dataset: PROFIT });
});

it("writes get_page Markdown for equation, bridge and drivers without a hidden term's siblings", async () => {
  const { queries, catalog, asked } = governed();
  const markdown = createPageMarkdown({
    ui: DEFAULT_UI,
    brand: DEFAULT_NUMBER_BRAND,
    queries,
    catalog,
    records: { listByKeys: () => Promise.reject(new Error("unused")) },
    alerts: { evaluate: () => Promise.reject(new Error("unused")) },
  });
  const [dataset, metric] = ROOT.split(".");
  const ref = { dataset: String(dataset), metric: String(metric) };
  const page: PageAnswer = {
    days: { today: "2026-11-01", through: ranges.current.end },
    path: "guides/start",
    title: "Start",
    subtitle: "A guide.",
    family: null,
    kind: "guide",
    layout_definition: STANDARD_LAYOUT,
    filters: [],
    exports: ["markdown"],
    csv: false,
    parameter: null,
    actions: [],
    record_types: [],
    sections: [
      {
        blocks: [
          { equation: { metric: ref } },
          { bridge: { metric: ref } },
          { drivers: { metric: ref } },
        ],
      },
    ],
  };
  const viewer = await markdown(person(["viewer"], "explain-security-"), page);
  expect(viewer).toContain("Not visible to you = total_net_sales_excl_vat");
  expect(viewer).toContain("- Not visible to you\n- (=) ");
  expect(viewer).not.toMatch(
    /cost_of_goods|refunds|number_of_orders|\(-\)|points/u,
  );
  expect(asked.join("\n")).not.toMatch(
    /cost_of_goods|refunds|number_of_orders/u,
  );
  const admin = await markdown(person(["admin"], "explain-security-"), page);
  expect(admin).toContain("total_refunds_excl_vat");
  expect(admin).toContain("(-) ");
});

it("answers an area page only to a reader who may see it, and audits it", async () => {
  const rowsOf = async (resource: string) =>
    (
      await migrator.query<{
        action: string;
        decision: string;
        reason: string;
      }>(
        "select action, decision, reason from audit_event where resource_kind = 'page' and resource_id = $1 order by id",
        [resource],
      )
    ).rows;
  const salesBefore = (await rowsOf("book:areas/sales")).length;
  const financeBefore = await rowsOf("book:areas/finance");
  const sales = await get("/book/areas/sales", headers.viewer);
  expect(sales.status).toBe(200);
  expect(sales.headers.get("cache-control")).toBe("no-store");
  expect(await sales.json()).toMatchObject({
    name: "sales",
    question: "Do we sell more?",
    period: { comparison_from: expect.any(String) as unknown },
  });
  const finance = await get("/book/areas/finance", headers.viewer);
  const missing = await get("/book/areas/nowhere", headers.viewer);
  expect(finance.status).toBe(404);
  expect(await wire(finance)).toEqual(await wire(missing));
  const salesRows = await rowsOf("book:areas/sales");
  expect(salesRows).toHaveLength(salesBefore + 1);
  expect(salesRows.at(-1)).toMatchObject({ action: "view", decision: "allow" });
  const financeRows = await rowsOf("book:areas/finance");
  expect(financeRows).toHaveLength(financeBefore.length + 1);
  expect(financeRows.at(-1)).toMatchObject({
    action: "view",
    decision: "deny",
    reason: "page_not_found",
  });
  expect((await get("/book/areas/finance", headers.admin)).status).toBe(200);
  expect((await get("/book/areas/Bad-Name", headers.viewer)).status).toBe(400);
});

it("lists only the guides and areas the caller may see, and no team for a non-member", async () => {
  const viewer = await get("/book?team=finance_team", headers.viewer);
  expect(viewer.status).toBe(200);
  const answer: unknown = await viewer.json();
  expect(answer).toMatchObject({
    guides: [{ path: "guides/start", reading_minutes: 4 }],
    areas: [{ name: "sales" }],
    team: null,
  });
  expect(JSON.stringify(answer)).not.toMatch(/guides\/finance|Finance/u);
  const admin: unknown = await (await get("/book", headers.admin)).json();
  expect(admin).toMatchObject({
    guides: [{ path: "guides/start" }, { path: "guides/finance" }],
    areas: [{ name: "sales" }, { name: "finance" }],
  });
});

/** The book over the governed services, its guide period ending where the fixture's data does. */
function valuedBook(refuseQuery?: string, masking: Masking = {}) {
  const services = governed(refuseQuery, masking);
  const book = createBookService({
    pages,
    pageService: {
      getShell: () => Promise.reject(new Error("The area page reads no shell")),
    },
    catalog: services.catalog,
    queries: services.queries,
    audit,
    // The day after, so that its last complete day is the data's last.
    now: () => new Date("2026-11-01T12:00:00Z"),
  });
  return { ...services, book };
}
const queryRows = async (principal: Principal) =>
  (await auditOf(principal)).filter((row) => row.action === "query");

it("reads an area's values in one decided, audited query per dataset and range", async () => {
  const { book, asked, decided, queries } = valuedBook();
  const viewer = person(["viewer"], "book-values-");
  const area = await book.readArea(viewer, "sales", crypto.randomUUID());
  // Every card of the sales area sits in one dataset: two reads in all.
  expect(asked).toHaveLength(2);
  expect(decided).toEqual([
    { action: "query", dataset: SALES },
    { action: "query", dataset: SALES },
  ]);
  // Each read is the query service's own audit pair: the Cerbos decision,
  // then the query with its AQL hash. Two reads, so two of each.
  const rows = await queryRows(viewer);
  expect(rows).toHaveLength(4);
  const decisions = rows.filter((row) => row.aql_hash === null);
  const reads = rows.filter((row) => row.aql_hash !== null);
  expect(decisions).toHaveLength(2);
  expect(reads.map((row) => row.aql_hash).sort()).toEqual(
    asked.map((aql) => queryHash(aql)).sort(),
  );
  for (const row of rows)
    expect(row).toMatchObject({ decision: "allow", dataset: SALES });
  expect(asked.join("\n")).not.toMatch(/cost_of_goods|ecommerce_profit/u);
  expect(JSON.stringify(area)).not.toMatch(/cost_of_goods/u);
  expect(area.values_truncated).toBe(false);
  // Each value is the one a dashboard reads for the same metric and dates.
  const metrics = area.tiers.flatMap((tier) => tier.metrics);
  expect(metrics.length).toBeGreaterThan(1);
  const period = {
    current: { start: area.period.from, end: area.period.to },
    comparison: {
      start: String(area.period.comparison_from),
      end: String(area.period.comparison_to),
    },
  };
  const dashboard = person(["viewer"], "book-values-dashboard-");
  for (const entry of metrics) {
    const one = async (range: { start: string; end: string }) => {
      const answer = await queries.queryDataset(dashboard, {
        dataset: SALES,
        aql: String(
          rangeValueAql(
            {
              dataset: SALES,
              metric: entry.metric,
              date: values.date,
            },
            range,
          ),
        ),
        limit: 2,
        page_size: 2,
      });
      return numeric(
        answer.result.records[0]?.[answer.result.fields.indexOf("value")],
      );
    };
    const value = await one(period.current);
    const comparison = await one(period.comparison);
    expect(entry.value, entry.metric).toBe(value);
    expect(entry.comparison, entry.metric).toBe(comparison);
    expect(entry.change, entry.metric).toBe(
      value === null || comparison === null || Number(comparison) === 0
        ? null
        : (Number(value) - Number(comparison)) / Math.abs(Number(comparison)),
    );
  }
  expect(metrics.some((entry) => entry.value !== null)).toBe(true);
  // An admin's finance area reads the restricted dataset the same way.
  const admin = person(["admin"], "book-values-");
  const finance = await valuedBook().book.readArea(admin, "finance");
  expect(finance.tiers[0]?.metrics[0]).toMatchObject({
    metric: "total_cost_of_goods_sold_excl_vat",
    value: expect.any(String) as unknown,
  });
  expect(
    (await queryRows(admin))
      .filter((row) => row.aql_hash !== null)
      .map((row) => [row.dataset, row.decision]),
  ).toEqual([
    [PROFIT, "allow"],
    [PROFIT, "allow"],
  ]);
});

it("answers a dataset Cerbos refuses with null values, never an error", async () => {
  const { book, asked } = valuedBook(SALES);
  const viewer = person(["viewer"], "book-values-");
  const area = await book.readArea(viewer, "sales");
  const metrics = area.tiers.flatMap((tier) => tier.metrics);
  expect(metrics.length).toBeGreaterThan(1);
  for (const entry of metrics)
    expect(entry).toMatchObject({
      value: null,
      comparison: null,
      change: null,
    });
  // Refused before anfra: nothing was asked, and each refusal is audited.
  expect(asked).toEqual([]);
  expect(
    (await queryRows(viewer)).map((row) => [row.dataset, row.decision]),
  ).toEqual([
    [SALES, "deny"],
    [SALES, "deny"],
  ]);
});

it("takes one demo token per dataset read and answers nulls once the allowance runs out", async () => {
  const limits = createAnonymousLimits(
    { ...ANONYMOUS_LIMITS, queries: 3 },
    () => Promise.resolve({ bavail: 90, blocks: 100 }),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  const anonymous: Principal = {
    kind: "anonymous",
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "api",
    client_id: null,
  };
  try {
    const run = <T>(work: () => Promise<T>) =>
      limits.run("192.0.2.7", false, new AbortController().signal, work);
    // One area: one dataset, two reads, two of the three tokens.
    const first = valuedBook();
    await run(() => first.book.readArea(anonymous, "sales"));
    expect(first.decided).toHaveLength(2);
    // The next answer gets the last token for its period; its comparison
    // is refused by the allowance and reads null, and the answer is a 200.
    const second = valuedBook();
    const area = await run(() => second.book.readArea(anonymous, "sales"));
    expect(second.decided).toHaveLength(1);
    for (const entry of area.tiers.flatMap((tier) => tier.metrics))
      expect(entry).toMatchObject({ comparison: null, change: null });
  } finally {
    limits.close();
  }
});

it("reads a masked measure as null and its visible siblings as values", async () => {
  // Net sales sums this mart column; the sync publishes its tag after inheritance.
  const column =
    "dbt_column:fct_orders_base__order_lines.net_sales_excl_vat_eur";
  const date = "dimension:dim_ecommerce_high_level__dates.calendar_date";
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'net_sales_excl_vat_eur', '{"policy_tags":["pii"]}'::jsonb, array[$2]),
            ($3, 'dimension', 'semantic', 'calendar_date', '{}'::jsonb, array[$2])`,
    [column, SALES, date],
  );
  try {
    const masking: Masking = {
      maskingKey: maskingKey("0f".repeat(32)),
      tagPolicies: () =>
        Promise.resolve(
          new Map([
            [
              "pii",
              tagPolicy("pii", "Identifies a person.", {
                mask: "sha256",
                aggregates: "count_only",
              }),
            ],
          ]),
        ),
    };
    const { book } = valuedBook(undefined, masking);
    const viewer = person(["viewer"], "book-values-masked-");
    const area = await book.readArea(viewer, "sales", crypto.randomUUID());
    const metrics = area.tiers.flatMap((tier) => tier.metrics);
    const masked = metrics.find(
      (entry) => entry.metric === "total_net_sales_excl_vat",
    );
    expect(masked).toMatchObject({ value: null, comparison: null });
    const siblings = metrics.filter((entry) => entry !== masked);
    expect(siblings.length).toBeGreaterThan(0);
    // The visible siblings still read values, not the refusal's nulls.
    expect(siblings.some((entry) => entry.value !== null)).toBe(true);
    expect(JSON.stringify(area)).not.toMatch(/h_[0-9a-f]{16}/u);
  } finally {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[column, date]],
    );
  }
});

it("reads a refused or masked term as null in bridge and drivers, and an allowed aggregate as the query's own value", async () => {
  // The same mart column and policy tag as the book's masked measure.
  const column =
    "dbt_column:fct_orders_base__order_lines.net_sales_excl_vat_eur";
  const date = "dimension:dim_ecommerce_high_level__dates.calendar_date";
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'net_sales_excl_vat_eur', '{"policy_tags":["pii"]}'::jsonb, array[$2]),
            ($3, 'dimension', 'semantic', 'calendar_date', '{}'::jsonb, array[$2])`,
    [column, SALES, date],
  );
  const [dataset, metric] = ROOT.split(".");
  const ref = { dataset: String(dataset), metric: String(metric) };
  let maskedSeen = 0;
  try {
    for (const policy of [
      { mask: "sha256_number", aggregates: "allowed" },
      { mask: "round", round_step: 1000, aggregates: "allowed" },
      { mask: "sha256", aggregates: "count_only" },
    ]) {
      const masking: Masking = {
        maskingKey: maskingKey("0f".repeat(32)),
        tagPolicies: () =>
          Promise.resolve(
            new Map([
              ["pii", tagPolicy("pii", "Identifies a person.", policy)],
            ]),
          ),
      };
      const { explain, queries, catalog } = governed(undefined, masking);
      const viewer = person(["viewer"], "explain-masked-");
      const valueDate = (await catalog.getMetric(viewer, { name: ROOT })).values
        ?.date;
      if (valueDate === undefined) throw new Error("net sales has no date");
      const aql = String(
        rangeValueAql({ ...ref, date: valueDate }, ranges.current),
      );
      // What one value read answers this caller for the same metric and dates.
      const direct = await queries
        .queryDataset(viewer, {
          dataset: ref.dataset,
          aql,
          limit: 2,
          page_size: 2,
        })
        .catch(() => null);
      const masked =
        direct === null ||
        (direct.masked_fields ?? []).some((entry) => entry.field === "value");
      if (masked) maskedSeen += 1;
      // The one-at-a-time readers (explain past its batch, page Markdown)
      // answer null for a masked read, else the number.
      if (direct !== null)
        expect(readValue(direct), policy.mask).toBe(
          masked ? null : readValue({ ...direct, masked_fields: [] }),
        );
      // The bridge's line for the masked metric reads null, never a hash or
      // a rounded figure, and names no tag or mask.
      const bridge = await explain.bridge(viewer, ref, ranges);
      const line = bridge.lines.find(
        (entry) => entry.visible && entry.metric === ref.metric,
      );
      if (masked)
        expect(line, policy.mask).toMatchObject({
          value: null,
          comparison: null,
        });
      // A policy that allows the aggregate answers the number the query
      // service gives this caller, and nothing else.
      else
        expect(line, policy.mask).toMatchObject({ value: readValue(direct) });
      expect(JSON.stringify(bridge)).not.toMatch(/pii|sha256|round/u);
      const drivers = await explain.drivers(viewer, ref, ranges);
      if (masked)
        expect(drivers, policy.mask).toMatchObject({
          current: null,
          prior: null,
        });
    }
    // count_only refuses the sum; the other two allow it. readValue's own
    // test covers an answer whose value column comes back masked.
    expect(maskedSeen).toBe(1);
  } finally {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[column, date]],
    );
  }
});
