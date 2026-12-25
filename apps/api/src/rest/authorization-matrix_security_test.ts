import { DEFAULT_UI } from "../services/ui.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { createTeamAlerts } from "../services/team-alerts.js";
import { createAlertEditors } from "../services/alert-editors.js";
import { brandJson } from "../../test/brand.js";
import { grantAccess } from "../../test/database-grants.js";
import { createPreferences } from "../services/preferences.js";
import { createSecrets } from "../services/secrets.js";
import { generateOpenApiDocument } from "../../scripts/openapi.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateSpecs } from "hono-openapi";
import { decodeJwt } from "jose";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { seedCatalog, type Fixture } from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import {
  BASE,
  body,
  build,
  enrolled,
  from,
  MCP,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { loadReportCatalog } from "../access/report-catalog.js";
import { createApp } from "../app.js";
import { createAuditLog, type AuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { loadBrand } from "../brand/load.js";
import { logger } from "../../test/log-sink.js";
import {
  createCatalogService,
  type CatalogService,
} from "../services/catalog.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { createBookService } from "../services/book.js";
import { createGoalsService, goalsAnswer } from "../services/goals.js";
import { ServiceError } from "../services/service-error.js";
import type { PlanNode } from "../services/goals-shapes.js";
import { createPageService } from "../services/pages.js";
import { createQualityService } from "../services/quality.js";
import { qualityKey, seedQuality } from "../../test/quality-fixture.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createQueryService } from "../services/query.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createReportService } from "../services/reports.js";
import { databaseRateLimitStorage } from "../http/rate-limit-storage.js";
import { createReportPreviews } from "../services/report-previews.js";
import { createSearchService } from "../services/search.js";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "rest-"));
const api = deadlinedPool(roleUrl("api_rw"));
// Definer writes use the API pool for audit, so the stalled-audit matrix bounds that lane too.
const teamPool = deadlinedPool(roleUrl("api_rw"), 300);
const auditPool = deadlinedPool(roleUrl("audit_writer"));
const migrator = deadlinedPool(roleUrl("migrator"));
const policy = startCerbosPolicy({});
const authorizer = createAuthorizer(policy.url);
const audit = createAuditLog(auditPool, api);
const limiter = createRateLimiter(api, { limit: 1000, windowSeconds: 86400 });
let fixture: Fixture;
let account: Awaited<ReturnType<typeof withApiKeys>>;
let app: ReturnType<typeof createApp>;
let headers: Record<string, Record<string, string>>;
let anfra: AnfraFixture | undefined;
let engine: SemanticEngine;
let metricReads = 0;
let teamRule: { id: string; revision: string };
const SALES = "explore { measures { total_net_sales_excl_vat } }";
const PROFIT = "explore { measures { total_cost_of_goods_sold_excl_vat } }";

beforeAll(async () => {
  anfra = await warmAnfraFixture();
  engine = anfra.engine;
  account = await withApiKeys({ roles: ["viewer"] });
  const session = build([]);
  headers = {};
  for (const [name, roles] of Object.entries({
    viewer: ["viewer"],
    sales_viewer: ["sales_viewer"],
    admin: ["admin"],
    none: [],
  }))
    headers[name] = { cookie: await signIn(session, roles), origin: BASE };
  headers.service = { authorization: `Bearer ${(await account.make()).key}` };
});

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"term\":true}'::jsonb where id = $1",
    [fixture.id.financeDimension],
  );
  // A label of this fixture's own, so parallel fixtures never share a row.
  await fixture.db.query(
    "insert into catalog_label (name, description, applies_when) values ($1, 'Sales work.', 'Label sales work.')",
    [`l${fixture.prefix}`],
  );
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs, datasets)
     values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'Test tag.',
             jsonb_build_object('name', $1::text, 'description', 'Test tag.',
               'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
               'mask', 'sha256', 'aggregates', 'count_only'), '{}')`,
    [`t${fixture.prefix}`],
  );
  mkdirSync(join(root, "catalog"), { recursive: true });
  mkdirSync(join(root, "brand"), { recursive: true });
  writeFileSync(
    join(root, "brand/brand.json"),
    JSON.stringify(
      brandJson({
        name: "Test project",
        sign_in_line: "",
        support: "",
        paths: {},
        currency: "DKK",
        locale: "da-DK",
        week_starts: "monday",
      }),
    ),
  );
  mkdirSync(join(root, "semantic/apps/folder"), { recursive: true });
  writeFileSync(
    join(root, "semantic/apps/folder/sales.html"),
    "<script>alert('project HTML')</script>",
  );
  writeFileSync(
    join(root, "catalog/secrets.json"),
    JSON.stringify({
      secrets: [
        {
          position: 1,
          name: "SOURCES__SHOP__TOKEN",
          description: "Made up.",
          how_to_get: "",
          required: true,
          rotate_days: 90,
          containers: ["jobs"],
          held_by: "",
          hint_allowed: true,
          origin: "project",
          area: "pipelines",
          used_by: ["shop"],
        },
      ],
    }),
  );
  writeFileSync(
    join(root, "catalog/reports.json"),
    JSON.stringify({
      reports: [
        {
          path: "folder/sales.html",
          label: "Sales",
          description: "Sales report.",
          icon: null,
          tags: [],
          endorsed: false,
          og_image: null,
          audience: ["viewer"],
          owner: "test",
          template: null,
          datasets: [fixture.sales],
          metrics: [],
        },
      ],
    }),
  );
  writeProjectCatalog(
    root,
    {
      datasets: [
        { name: "ecommerce_sales", tags: ["domain:sales"], template: null },
        {
          name: "ecommerce_profit",
          tags: ["domain:finance"],
          template: null,
        },
      ],
    },
    ["finance"],
  );
  // One statement behind a savepoint: these ids are fixed, and a hook past its
  // timeout must not write them after the transaction has ended.
  await fixture.db.query("savepoint values_seed");
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
     select 'dataset:' || name, 'dataset', 'semantic', name, '{}'::jsonb, name, array[name]
       from unnest(array['ecommerce_sales', 'ecommerce_profit']) as name`,
  );
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
     select 'metric:' || dataset || '.' || metric, 'metric', 'semantic', metric,
            $1::jsonb, dataset, array[dataset]
       from (values ('ecommerce_sales', 'total_net_sales_excl_vat'),
                    ('ecommerce_profit', 'total_cost_of_goods_sold_excl_vat'))
            as served(dataset, metric)`,
    [
      {
        tags: ["rollup:sum"],
        values: {
          date: "dim_ecommerce_high_level__dates.calendar_date",
          periods: ["28d"],
          period: "28d",
          compare: "none",
          grain: "week",
          breakdowns: {},
          breakdown: "none",
        },
      },
    ],
  );
  await migrator.query("delete from team_alert_rule where role='viewer'");
  await migrator.query("delete from team_alert_editor where role='viewer'");
  await migrator.query("delete from team_alert_editor_set where role='viewer'");
  const row = await migrator.query<{ id: string; revision: string }>(
    `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by) values('viewer','Matrix','ecommerce_sales.total_net_sales_excl_vat','{"below":1}','day','warning','matrix','matrix') returning id,revision`,
  );
  if (!row.rows[0]) throw new Error("Missing team rule");
  teamRule = row.rows[0];
  // The finance metric joins the finance domain, so the book has a finance area only admin reads.
  await fixture.db.query(
    'update catalog_node set attrs = attrs || \'{"tags":["domain:finance"]}\'::jsonb where id = $1',
    [fixture.id.margin],
  );
  // Scores for a sales metric the viewer sees and a finance metric it does not.
  await seedQuality(fixture, [
    {
      kind: "metric",
      key: qualityKey(fixture.id.netSales),
      area: "Sales",
      weight: 1,
      score: 40,
    },
    {
      kind: "metric",
      key: qualityKey(fixture.id.margin),
      area: "Finance",
      weight: 1,
      score: 10,
    },
  ]);
  app = appWith(audit);
});

/** One guide for everyone, one for admins, and a sales and a finance area. */
const bookPages: PageCatalog = {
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

/**
 * One company plan for 2026: the finance metric only admins read at the root,
 * the sales metric every role but none reads beneath it.
 */
const GOAL_SALES = "ecommerce_sales.total_net_sales_excl_vat";
const GOAL_FINANCE = "ecommerce_profit.total_cost_of_goods_sold_excl_vat";
const goal = (metric: string, children: PlanNode[] = []): PlanNode => ({
  metric,
  direction: "higher_is_better",
  target: { kind: "vs_last_year", value: "0.1" },
  children,
});
const goalsPages: PageCatalog = {
  shell: { groups: [], filters: [], exports: [], csv: true },
  pages: [],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
  goals: [
    {
      year: 2026,
      team: null,
      title: "Plan",
      objective: "Grow",
      root: GOAL_FINANCE,
      file: "goals/2026.yml",
      tree: goal(GOAL_FINANCE, [goal(GOAL_SALES)]),
      guardrails: [],
      status: {
        at_risk: "0.98",
        off_track: "0.93",
        band: { on_track: "0.03", at_risk: "0.08" },
      },
    },
  ],
};

function appWith(audit: AuditLog, auth = account.built.auth) {
  const reports = loadReportCatalog(root);
  // The seed's datasets, and the two real anfra answers for: the values route reads both.
  const served = loadDatasetCatalog(root);
  const common = {
    authorizer,
    audit,
    catalog: {
      names: () => [...fixture.datasetCatalog.names(), ...served.names()],
      attributes: async (dataset: string) =>
        (await fixture.datasetCatalog.attributes(dataset)) ??
        (await served.attributes(dataset)),
    },
  };
  const observe = (catalog: CatalogService): CatalogService => ({
    ...catalog,
    getMetric: (...args) => {
      metricReads += 1;
      return catalog.getMetric(...args);
    },
    withReports: (reports) => observe(catalog.withReports(reports)),
  });
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool: api,
    results: createQueryResultStore(api),
    authorizer,
    audit,
    limiter,
    engine,
    catalog: served,
    publicBaseUrl: new URL(BASE),
  });
  const bookCatalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    ...common,
    pool: fixture.pool,
  });
  const reportService = createReportService({
    ui: DEFAULT_UI,
    pool: fixture.pool,
    ...common,
    reports,
    projectRoot: root,
  });
  return createApp({
    pool: api,
    queryLimiter: limiter,
    book: createBookService({
      pages: bookPages,
      pageService: createPageService({
        pool: api,
        pages: bookPages,
        authorizer,
        catalog: common.catalog,
        catalogService: bookCatalog,
        audit,
      }),
      catalog: bookCatalog,
      queries,
      audit,
    }),
    goals: createGoalsService({
      pages: goalsPages,
      // As main.ts wires it: the catalog decides report visibility too.
      catalog: bookCatalog.withReports(reportService),
      datasets: common.catalog,
      authorizer,
      audit,
      queries,
      limiter,
      // The matrix declares no budget record type, so every goal is against
      // last year and its budget read finds no type, which reads as none.
      records: {
        listByAttachment: () =>
          Promise.reject(
            new ServiceError(
              404,
              "record_type_not_found",
              "The matrix declares no budget record type.",
            ),
          ),
      },
    }),
    quality: createQualityService({
      pool: fixture.pool,
      authorizer,
      catalog: common.catalog,
      pages: bookPages,
      audit,
    }),
    teamAlerts: createTeamAlerts({
      teams: [],
      weekStarts: "monday",
      pool: teamPool,
      audit,
      authorizer,
      datasets: common.catalog,
      gitSha: "910b92c",
      catalog: createCatalogService({
        commit: "910b92c",
        ...common,
        pool: fixture.pool,
      }),
    }),
    alertEditors: createAlertEditors({
      teams: [],
      pool: teamPool,
      authorizer,
      baseUrl: new URL(BASE),
    }),
    brand: loadBrand(root),
    preferences: createPreferences({ pool: api, authorizer, audit }),
    secrets: createSecrets({
      pool: api,
      authorizer,
      audit,
      projectRoot: root,
      gitSha: "a".repeat(40),
      baseUrl: new URL(BASE),
    }),
    auth,
    apiKeys: apiKeyRuntime(api),
    gitSha: "910b92c",
    logger,
    catalog: observe(
      createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        ...common,
        pool: fixture.pool,
      }),
    ),
    search: createSearchService({
      ...common,
      pool: { ...fixture.pool, query: api.query.bind(api) },
      limiter,
      embedder: null,
      reports: {
        names: () => [...reports.keys()],
        attributes: (path) => {
          const report = reports.get(path);
          return Promise.resolve(
            report === undefined ? null : { audience: [...report.audience] },
          );
        },
      },
    }),
    reports: reportService,
    reportPreviews: createReportPreviews({
      ...common,
      anonymousLimits: databaseRateLimitStorage(api, logger),
      limiter,
      gitSha: "sample",
      reports,
      pool: api,
      logger,
    }),
    queries,
  });
}

afterEach(() => fixture.remove());

afterAll(async () => {
  policy.close();
  await Promise.all([
    api.end(),
    teamPool.end(),
    auditPool.end(),
    migrator.end(),
  ]);
  anfra?.close();
  rmSync(root, { recursive: true, force: true });
});

function routes(): ({
  path: string;
  allowed: string[];
  method?: string;
  list?: boolean;
  forbidden?: boolean;
  body?: unknown;
  status?: Record<string, number>;
} & (
  { hidden: string; missing: string } | { hidden?: never; missing?: string }
))[] {
  const writeStatus = {
    viewer: 403,
    sales_viewer: 404,
    admin: 404,
    none: 404,
    service: 403,
  };
  return [
    {
      path: "/teams/viewer/alerts",
      method: "POST",
      body: {
        label: "Matrix",
        metric: "ecommerce_sales.total_net_sales_excl_vat",
        when: { below: 1 },
        grain: "day",
        severity: "warning",
      },
      allowed: [],
      status: writeStatus,
    },
    {
      path: `/teams/viewer/alerts/${teamRule.id}`,
      method: "PATCH",
      body: { revision: teamRule.revision, label: "Changed" },
      allowed: [],
      status: writeStatus,
    },
    {
      path: `/teams/viewer/alerts/${teamRule.id}?revision=${teamRule.revision}`,
      method: "DELETE",
      allowed: [],
      status: writeStatus,
    },
    {
      path: `/teams/viewer/alerts/${teamRule.id}/reset`,
      method: "POST",
      allowed: [],
      status: writeStatus,
    },
    {
      path: `/teams/viewer/alerts/${teamRule.id}/history`,
      allowed: ["viewer"],
      status: { service: 403 },
    },
    {
      path: `/me/team-alerts/${teamRule.id}/mute`,
      method: "PUT",
      body: { muted: true },
      allowed: ["viewer"],
      status: { service: 403 },
    },
    { path: "/curation/alert-editors", allowed: ["admin"], forbidden: true },
    {
      path: "/curation/alert-editors",
      method: "POST",
      body: { role: "viewer", revision: "0", people: [] },
      allowed: ["admin"],
      forbidden: true,
    },
    {
      path: `/search?q=${fixture.id.netSales}&kinds=metric`,
      allowed: ["viewer", "sales_viewer", "admin", "service"],
      list: true,
    },
    // The book lists what the caller may see, so every signed-in caller gets
    // it; an area page needs a metric the caller may see, and a hidden area
    // answers like a missing one (metric-explain_security_test.ts).
    {
      path: "/book",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: "/book/areas/sales",
      hidden: "/book/areas/finance",
      missing: "/book/areas/nowhere",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    // The quality score names only resources the caller may see, so every
    // signed-in caller gets it; a hidden resource answers like a missing one
    // (quality_security_test.ts).
    {
      path: "/quality",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: `/quality/metric/${qualityKey(fixture.id.netSales)}`,
      hidden: `/quality/metric/${qualityKey(fixture.id.margin)}`,
      missing: "/quality/metric/sales.missing",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    // Goals are read by people and the demo's anonymous viewer only: a service
    // account is refused, and each reader gets the goals whose metrics it may
    // read (goals_security_test.ts, anonymous_security_test.ts).
    {
      path: "/goals?year=2026",
      allowed: ["viewer", "sales_viewer", "admin", "none"],
      forbidden: true,
    },
    // Admins alone, as people, by the shipped policy (services/secrets_security_test.ts).
    { path: "/admin/secrets", allowed: ["admin"], forbidden: true },
    { path: "/admin/secrets/hints", allowed: ["admin"], forbidden: true },
    // Everyone signed in gets a tree; what is in it is the caller's (catalog-tree_security_test.ts).
    {
      path: "/catalog/tree",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    // Labels are declared for everyone; what each counts and names is the
    // caller's (labels_security_test.ts).
    {
      path: "/labels",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: `/labels/l${fixture.prefix}`,
      missing: "/labels/missing_label",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    // Policy tags are declared for everyone; what each counts and names is the
    // caller's (policy-tag-catalog_security_test.ts).
    {
      path: "/catalog/policy-tags",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: `/catalog/policy-tags/t${fixture.prefix}`,
      missing: "/catalog/policy-tags/missing_tag",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    // Everyone signed in gets the model folders and list; which models they
    // hold is the caller's (catalog-models_security_test.ts).
    {
      path: "/catalog/models/folders?path=models",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: "/catalog/models?q=orders&only=failing",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: `/catalog/models/${fixture.prefix}_fct_sales/pages`,
      hidden: `/catalog/models/${fixture.prefix}_fct_finance/pages`,
      missing: "/catalog/models/missing/pages",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    {
      path: "/catalog/sources",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: "/catalog/syncs",
      allowed: ["viewer", "sales_viewer", "admin", "none", "service"],
    },
    {
      path: `/metrics/${fixture.ask.netSales}`,
      hidden: `/metrics/${fixture.ask.margin}`,
      missing: "/metrics/missing",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    {
      path: "/metrics/ecommerce_sales.total_net_sales_excl_vat/values",
      hidden:
        "/metrics/ecommerce_profit.total_cost_of_goods_sold_excl_vat/values",
      missing: "/metrics/missing/values",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    // Queries of the caller's own: a metric they may not see answers like a
    // missing one (metric-rows_security_test.ts).
    {
      path: "/metrics/ecommerce_sales.total_net_sales_excl_vat/rows",
      method: "POST",
      body: {},
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    {
      path: "/metrics/ecommerce_profit.total_cost_of_goods_sold_excl_vat/rows",
      method: "POST",
      body: {},
      allowed: ["admin"],
    },
    {
      path: `/datasets/${fixture.sales}`,
      hidden: `/datasets/${fixture.finance}`,
      missing: "/datasets/missing",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    {
      path: `/terms/${fixture.id.channel}`,
      hidden: `/terms/${fixture.id.financeDimension}`,
      missing: "/terms/missing",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    {
      path: `/lineage/${fixture.id.netSales}?direction=up&level=column`,
      hidden: `/lineage/${fixture.id.margin}?direction=up&level=column`,
      missing: "/lineage/missing?direction=up&level=column",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    {
      path: "/query",
      method: "POST",
      allowed: ["viewer", "sales_viewer", "admin", "service"],
    },
    {
      path: "/me",
      allowed: ["viewer", "sales_viewer", "admin", "none"],
      forbidden: true,
    },
    {
      path: "/me/preferences",
      method: "PUT",
      allowed: ["viewer", "sales_viewer", "admin", "none"],
      forbidden: true,
    },
    { path: "/query-results/missing", allowed: [] },
    { path: "/query-results/missing.csv", allowed: [] },
    {
      path: "/reports/folder/sales.html/preview?theme=light",
      missing: "/reports/missing.html/preview?theme=light",
      allowed: [],
    },
    { path: "/reports", allowed: ["viewer", "admin", "service"], list: true },
    {
      path: "/reports/folder/sales.html/definition",
      missing: "/reports/missing.html/definition",
      allowed: ["viewer", "admin", "service"],
    },
    {
      path: "/reports/folder/sales.html",
      missing: "/reports/missing.html",
      allowed: ["viewer", "admin", "service"],
    },
  ];
}
function request(
  path: string,
  credential: Record<string, string> = {},
  method = "GET",
  body?: unknown,
) {
  return from(app, `/api/v1${path}`, {
    method,
    headers: { ...credential, "content-type": "application/json" },
    ...(["POST", "PUT", "PATCH"].includes(method) && {
      body: JSON.stringify(
        body ??
          (method === "PUT"
            ? { theme: "system" }
            : { dataset: "ecommerce_sales", aql: SALES, limit: 2 }),
      ),
    }),
  });
}
async function wire(response: Response) {
  return {
    status: response.status,
    headers: [...response.headers]
      .filter(([name]) => name !== "x-request-id")
      .sort(([left], [right]) => left.localeCompare(right)),
    body: await response.text(),
  };
}

it.each(["viewer", "sales_viewer", "admin", "none", "service"])(
  "checks every route for %s, with byte-equal hidden and missing refusals",
  async (role) => {
    const credential = headers[role];
    if (credential === undefined) throw new Error("missing test identity");
    for (const route of routes()) {
      const response = await request(
        route.path,
        credential,
        route.method,
        route.body,
      );
      expect(response.headers.get("cache-control"), route.path).toBe(
        "no-store",
      );
      const allowed = route.allowed.includes(role);
      expect(response.status, `${role} ${route.path}`).toBe(
        route.status?.[role] ??
          (allowed || route.list ? 200 : route.forbidden ? 403 : 404),
      );
      const shown = await wire(response.clone());
      const result: unknown = await response.json();
      if (route.list) {
        const items = Array.isArray(result)
          ? result
          : z.object({ anchors: z.array(z.unknown()) }).parse(result).anchors;
        expect(items.length, route.path).toBe(allowed ? 1 : 0);
        expect(JSON.stringify(result)).not.toContain('"cached"');
      } else if (!allowed && route.missing) {
        expect(shown).toEqual(
          await wire(await request(route.missing, credential)),
        );
      }
      if (route.hidden) {
        const hidden = await request(route.hidden, credential);
        if (role === "admin") expect(hidden.status, route.hidden).toBe(200);
        else
          expect(await wire(hidden)).toEqual(
            await wire(await request(route.missing, credential)),
          );
      }
      if (route.path === "/query") {
        if (allowed) {
          expect(
            z.object({ sql_hash: z.string() }).parse(result).sql_hash,
          ).toMatch(/^[a-f0-9]{64}$/);
          expect(result).not.toHaveProperty("sql");
          const { result_id, csv_url, csv_expires_at } = z
            .object({
              result_id: z.string(),
              csv_url: z.string(),
              csv_expires_at: z.string(),
            })
            .parse(result);
          expect(Number.isFinite(Date.parse(csv_expires_at))).toBe(true);
          const download = await from(app, csv_url, { headers: credential });
          expect(download.status).toBe(200);
          await download.text();
          for (const suffix of ["", ".csv"]) {
            const stored = await request(
              `/query-results/${result_id}${suffix}`,
              credential,
            );
            expect(stored.status).toBe(200);
            if (suffix === "") {
              const page = z
                .object({ csv_url: z.string(), csv_expires_at: z.string() })
                .parse(await stored.json());
              expect(page.csv_url === csv_url).toBe(
                credential.cookie !== undefined,
              );
            } else await stored.text();
          }
        }
        const hidden = await request("/query", credential, "POST", {
          dataset: "ecommerce_profit",
          aql: PROFIT,
        });
        if (role === "admin") expect(hidden.status).toBe(200);
        else
          expect(await wire(hidden)).toEqual(
            await wire(
              await request("/query", credential, "POST", {
                dataset: "missing",
                aql: PROFIT,
              }),
            ),
          );
      }
    }
  },
  60_000,
);

it("shows each role only the goals whose metrics it may read", async () => {
  const seen: Record<string, unknown> = {};
  for (const role of ["viewer", "sales_viewer", "admin", "none"]) {
    const response = await request("/goals?year=2026", headers[role]);
    expect(response.status, `${role} ${await response.clone().text()}`).toBe(
      200,
    );
    const answer = goalsAnswer.parse(await response.json());
    const keys = (nodes: typeof answer.tree): string[] =>
      nodes.flatMap((node) => [node.metric.key, ...keys(node.children)]);
    seen[role] = {
      goals: keys(answer.tree),
      left_out: answer.left_out,
      root: answer.plans[0]?.root ?? null,
      values: answer.tree.every((node) => node.so_far !== null),
    };
    // Only admin may read the finance metric; no one else gets its name.
    if (role !== "admin")
      expect(JSON.stringify(answer), role).not.toContain(GOAL_FINANCE);
    // A person who reads neither metric gets no metric key at all.
    if (role === "none")
      expect(JSON.stringify(answer), role).not.toContain(GOAL_SALES);
  }
  expect(seen).toEqual({
    // The finance root is left out and its readable child moves up.
    viewer: { goals: [GOAL_SALES], left_out: 1, root: null, values: true },
    sales_viewer: {
      goals: [GOAL_SALES],
      left_out: 1,
      root: null,
      values: true,
    },
    admin: {
      goals: [GOAL_FINANCE, GOAL_SALES],
      left_out: 0,
      root: GOAL_FINANCE,
      values: true,
    },
    // No role reads neither metric: an empty tree, both counted, none named.
    none: { goals: [], left_out: 2, root: null, values: true },
  });
  expect((await request("/goals?year=2026", headers.service)).status).toBe(403);
});

it("has no route that writes a goal", async () => {
  // Goals change in git (rule 6): /goals answers GET only, for every caller.
  for (const role of ["viewer", "sales_viewer", "admin", "none", "service"])
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(
        (await request("/goals", headers[role], method, {})).status,
        `${role} ${method}`,
      ).toBe(404);
  const spec = await generateSpecs(app, {
    exclude: [/^(?!\/api\/v1\/).*/, /\/admin\//],
  });
  expect(Object.keys(spec.paths["/api/v1/goals"] ?? {})).toEqual(["get"]);
});

it("requires a credential on every route, before validation", async () => {
  for (const route of routes()) {
    const credentials: Record<string, string>[] = [
      {},
      { authorization: "Bearer junk" },
    ];
    for (const credential of credentials) {
      const response = await request(
        route.path,
        credential,
        route.method,
        route.body,
      );
      expect(response.status, route.path).toBe(401);
      expect(response.headers.get("cache-control"), route.path).toBe(
        "no-store",
      );
    }
  }
});

it("refuses an MCP-audience token on values before calling the service", async () => {
  const client = await enrolled({ roles: ["viewer"] });
  const issued = await client.token(undefined, { resource: MCP });
  expect(issued.status).toBe(200);
  const token = await body(issued);
  expect(decodeJwt(String(token.access_token)).aud).toBe(MCP);
  app = appWith(audit, client.built.auth);
  const before = metricReads;
  const response = await request(
    "/metrics/ecommerce_sales.total_net_sales_excl_vat/values",
    {
      authorization: `Bearer ${String(token.access_token)}`,
    },
  );
  expect(response.status).toBe(401);
  expect(metricReads).toBe(before);
});

it("refuses a removed person on values before calling the service", async () => {
  const built = account.built;
  const count = built.access.assignments.length;
  const cookie = await signIn(built, ["viewer"]);
  const allowed = await request(
    "/metrics/ecommerce_sales.total_net_sales_excl_vat/values",
    { cookie },
  );
  expect(allowed.status).toBe(200);
  await allowed.text();
  const removed = built.access.assignments.splice(count);
  await grantAccess(built.access.assignments);
  try {
    const before = metricReads;
    const response = await request(
      "/metrics/ecommerce_sales.total_net_sales_excl_vat/values",
      { cookie },
    );
    expect(response.status).toBe(403);
    expect(metricReads).toBe(before);
  } finally {
    built.access.assignments.push(...removed);
    await grantAccess(built.access.assignments);
  }
});

it.each(["cross-site", "same-site"])(
  "refuses %s values before calling the service",
  async (site) => {
    const before = metricReads;
    const response = await request(
      "/metrics/ecommerce_sales.total_net_sales_excl_vat/values?format=png",
      {
        ...headers.viewer,
        "sec-fetch-site": site,
      },
    );
    expect(response.status).toBe(403);
    expect(metricReads).toBe(before);
  },
);

it.each<Record<string, string>>([
  {},
  { "accept-language": "ja-JP", "x-locale": "ja-JP", "x-currency": "JPY" },
])(
  "serves nested report definitions as JSON and never renders project HTML (%j)",
  async (overrides) => {
    const response = await request("/reports/folder/sales.html/definition", {
      ...headers.viewer,
      ...overrides,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toStrictEqual({
      path: "folder/sales.html",
      html: "<script>alert('project HTML')</script>",
      brand: { currency: "DKK", locale: "da-DK" },
    });
  },
);

it.each([
  ["/search?q=x&limit=51", "limit"],
  ["/search?q=x&limit=1.5", "limit"],
  ["/search?q=x&kinds=secret", "kinds"],
  ["/search?q=x&include_templates=yes", "include_templates"],
  ["/search?q=", "q"],
  ["/search?q=x&extra=true", "extra"],
  ["/search?q=x&kinds=" + "x".repeat(130), "kinds"],
  ["/reports/folder/sales.html/definition?currency=JPY", "currency"],
  ["/reports/folder/sales.html/definition?locale=ja-JP", "locale"],
  ["/lineage/node?direction=left&level=table", "direction"],
  ["/lineage/node?direction=up&level=bad", "level"],
  ["/lineage/node?direction=up&level=table&depth=11", "depth"],
  ["/catalog/sources?day=2026-02-31", "day"],
  ["/catalog/sources?day=2020-01-01", "day"],
  ["/catalog/sources?since=2026-01-01&until=2026-12-31", "until"],
  ["/catalog/sources?since=2026-12-18&until=2026-12-01", "since"],
  ["/catalog/sources?day=2026-12-17&since=2026-12-01", "day"],
  ["/catalog/sources?tz=Mars/Olympus", "tz"],
  ["/catalog/sources?tz=UTC';select+1;--", "tz"],
  ["/catalog/sources?until=2026-12-17", "until"],
  ["/catalog/sources?hours=24", "hours"],
])("refuses invalid query parameters on %s", async (path, field) => {
  const response = await request(path, headers.viewer);
  expect(response.status).toBe(400);
  const result = z.record(z.string(), z.unknown()).parse(await response.json());
  expect(result).toMatchObject({
    error: "invalid_input",
    field,
  });
  expect(
    z
      .object({ rule: z.string().min(1), suggestion: z.string().min(1) })
      .safeParse(result).success,
  ).toBe(true);
  expect(String(result.value).length).toBeLessThanOrEqual(120);
});

it.each([
  { dataset: "ecommerce_sales", aql: SALES, limit: 0 },
  { dataset: "ecommerce_sales", aql: SALES, limit: "2" },
  { dataset: "ecommerce_sales", aql: "" },
  { dataset: "ecommerce_sales", aql: SALES, sql: "select 1" },
])("refuses an invalid query body %j", async (body) => {
  const response = await request("/query", headers.viewer, "POST", body);
  expect(response.status).toBe(400);
  const refusal = z.object({
    error: z.literal("invalid_input"),
    field: z.string().min(1),
    rule: z.string().min(1),
    suggestion: z.string().min(1),
  });
  expect(refusal.safeParse(await response.json()).success).toBe(true);
});

it("refuses malformed JSON with the same validation shape", async () => {
  const response = await from(app, "/api/v1/query", {
    method: "POST",
    headers: { ...headers.viewer, "content-type": "application/json" },
    body: "{",
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "invalid_input",
    field: "body",
  });
});

it("refuses cross-site session queries and accepts a machine request without Origin", async () => {
  const extras: Record<string, string>[] = [
    { origin: "https://evil.example" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { origin: "" },
  ];
  for (const extra of extras)
    expect(
      (await request("/query", { ...headers.viewer, ...extra }, "POST")).status,
    ).toBe(403);
  expect((await request("/query", headers.service, "POST")).status).toBe(200);
});

/**
 * The routes of one part of the stalled-audit test. Each route waits out the
 * audit pool's deadline, so the parts share the list and its time.
 */
const STALLED_PARTS = [1, 2, 3];
function stalledPart(all: ReturnType<typeof routes>, part: number) {
  return all.filter((_, index) => index % STALLED_PARTS.length === part - 1);
}

it("walks every route once across the stalled-audit parts", () => {
  const all = routes();
  const key = (route: (typeof all)[number]) => JSON.stringify(route);
  const parts = STALLED_PARTS.map((part) => stalledPart(all, part));
  for (const part of parts) expect(part.length).toBeGreaterThan(0);
  expect(parts.flat().map(key).sort()).toEqual(all.map(key).sort());
});

it.each(STALLED_PARTS)(
  "fails closed with 503 when the audit database cannot answer any route, part %i",
  async (part) => {
    const stalledAudit = deadlinedPool(roleUrl("audit_writer"), 300);
    app = appWith(createAuditLog(stalledAudit, api));
    const locker = await migrator.connect();
    try {
      await locker.query("begin");
      await locker.query("lock table audit_event in access exclusive mode");
      for (const route of stalledPart(routes(), part)) {
        const response = await request(
          route.path,
          headers.viewer,
          route.method,
          route.body,
        );
        expect(response.status, route.path).toBe(503);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toMatchObject({ error: "unavailable" });
      }
    } finally {
      await locker.query("rollback");
      locker.release();
      await stalledAudit.end();
    }
  },
  15_000,
);

it("does not distinguish hidden search hits from missing hits, and exposes standalone terms to signed-in callers", async () => {
  for (const role of ["viewer", "sales_viewer", "none", "service"]) {
    const credential = headers[role];
    expect(
      await wire(
        await request(
          `/search?q=${fixture.id.margin}&kinds=metric`,
          credential,
        ),
      ),
    ).toEqual(
      await wire(
        await request("/search?q=nonexistent&kinds=metric", credential),
      ),
    );
    expect(
      (await request(`/terms/${fixture.id.term}`, credential)).status,
    ).toBe(200);
  }
});

it("times only the named routes: a query, never a search", async () => {
  const query = await request("/query", headers.service, "POST");
  expect(query.status).toBe(200);
  expect(query.headers.get("server-timing")).toMatch(/^total;dur=/u);
  // A search leaves out what the caller may not see, and its timing would
  // show that something was left out (http/timing.ts, TIMED_ROUTES).
  const search = await request(
    `/search?q=${fixture.id.margin}&kinds=metric`,
    headers.viewer,
  );
  expect(search.status).toBe(200);
  expect(search.headers.get("server-timing")).toBeNull();
});

it("generates the catalog, query, report and export routes from their validated shapes", async () => {
  const spec = await generateSpecs(app, {
    exclude: [/^(?!\/api\/v1\/).*/, /\/admin\//],
  });
  expect(Object.keys(spec.paths)).toHaveLength(41);
  expect(spec.paths["/api/v1/catalog/sources"]?.get?.operationId).toBe(
    "list_catalog_sources",
  );
  expect(spec.paths["/api/v1/catalog/syncs"]?.get?.operationId).toBe(
    "list_catalog_syncs",
  );
  expect(
    spec.paths["/api/v1/page-export-render/exchange"]?.post?.operationId,
  ).toBe("exchange_page_export_render");
  expect(spec.paths["/api/v1/reports/{path}/preview"]?.get?.operationId).toBe(
    "get_report_preview",
  );

  expect(
    spec.paths["/api/v1/downloads/{download_token}"]?.get?.operationId,
  ).toBe("download_query_link");
  const parameters = z
    .array(
      z.object({
        name: z.string(),
        required: z.boolean().optional(),
        schema: z.record(z.string(), z.unknown()),
      }),
    )
    .parse(spec.paths["/api/v1/search"]?.get?.parameters);
  expect(parameters.find((parameter) => parameter.name === "q")?.required).toBe(
    true,
  );
  expect(
    parameters.find((parameter) => parameter.name === "limit")?.schema.maximum,
  ).toBe(50);
  expect(spec.paths["/api/v1/query"]?.post?.operationId).toBe("query");
  expect(
    spec.paths["/api/v1/reports/{path}/definition"]?.get?.operationId,
  ).toBe("get_report_definition");
});

it("fails POST atomically when a CSV link cannot be stored", async () => {
  const before = await api.query(
    "select count(*)::int as count from query_result",
  );
  await migrator.query(
    "revoke insert (connection) on query_result_link from api_rw",
  );
  try {
    const response = await request("/query", headers.service, "POST");
    expect(response.status).toBe(503);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ error: "unavailable" });
    expect(body).not.toHaveProperty("csv_url");
    expect(
      (await api.query("select count(*)::int as count from query_result")).rows,
    ).toEqual(before.rows);
  } finally {
    await migrator.query(
      "grant insert (connection) on query_result_link to api_rw",
    );
  }
});

it("documents token downloads with the CSV suffix and their own credential", async () => {
  const spec = await generateOpenApiDocument();
  const operation = spec.paths["/api/v1/downloads/{token}.csv"]?.get;
  expect(operation?.operationId).toBe("download_query_link");
  expect(operation?.security).toEqual([]);
  expect(operation?.parameters).toContainEqual({
    in: "path",
    name: "token",
    required: true,
    schema: { type: "string" },
  });
  const limited = operation?.responses["429"];
  expect(
    limited && !("$ref" in limited)
      ? limited.content?.["application/json"]?.schema
      : undefined,
  ).toMatchObject({
    anyOf: [
      { $ref: "#/components/schemas/Refusal" },
      { $ref: "#/components/schemas/AuthMessageRefusal" },
    ],
  });
  expect(
    limited && !("$ref" in limited)
      ? limited.headers?.["Retry-After"]
      : undefined,
  ).toMatchObject({ schema: { type: "integer" } });
  const success = operation?.responses["200"];
  expect(
    success && !("$ref" in success) ? Object.keys(success.content ?? {}) : [],
  ).toEqual(["text/csv"]);
});

it.each(["viewer", "sales_viewer", "admin", "none", "service"])(
  "requires a download token even when %s presents an API credential",
  async (role) => {
    const response = await request("/downloads/missing.csv", headers[role]);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "not_found" });
  },
);

it.each([
  ["GET", "/admin/people"],
  ["GET", "/admin/access/roles"],
  ["GET", "/admin/people/missing_person/access"],
  ["GET", "/admin/access/actions"],
  ["GET", "/admin/people/missing_person/actions"],
  ["GET", "/admin/assistants"],
  ["GET", "/admin/people/missing_person/assistants"],
  ["POST", "/admin/access-test"],
  ["GET", "/admin/service-accounts"],
  ["GET", "/me/connections"],
  ["DELETE", "/me/connections/consent_missing"],
  ["POST", "/me/sign-out-everywhere"],
])(
  "checks the admin and own-session matrix for %s %s",
  async (method, path) => {
    for (const roles of [["viewer"], ["sales_viewer"], ["admin"], []]) {
      const cookie = await signIn(account.built, roles);
      const own = path.startsWith("/me/");
      const response = await from(account.built.app, `/api/v1${path}`, {
        method,
        headers: { cookie, origin: BASE, "content-type": "application/json" },
        ...(method === "POST" && {
          body: JSON.stringify({ email: "matrix@example.com" }),
        }),
      });
      if (own && method === "DELETE")
        expect(await response.clone().json()).toMatchObject({
          error: "connection_not_found",
        });
      expect(response.status).toBe(
        own
          ? method === "DELETE"
            ? 404
            : 200
          : roles.includes("admin")
            ? // Nobody has this id: an admin gets past the decision.
              path.includes("missing_person")
              ? 404
              : 200
            : 403,
      );
    }
  },
);

it("documents the team alert authorization surface", async () => {
  const spec = await generateOpenApiDocument();
  for (const [path, method, operationId] of [
    ["/api/v1/curation/alert-editors", "get", "list_alert_editors"],
    ["/api/v1/curation/alert-editors", "post", "set_alert_editors"],
    ["/api/v1/teams/{role}/alerts", "post", "create_team_alert"],
    ["/api/v1/teams/{role}/alerts/{id}", "patch", "update_team_alert"],
    ["/api/v1/teams/{role}/alerts/{id}", "delete", "delete_team_alert"],
    ["/api/v1/teams/{role}/alerts/{id}/reset", "post", "reset_team_alert"],
    ["/api/v1/teams/{role}/alerts/{id}/history", "get", "team_alert_history"],
    ["/api/v1/me/team-alerts/{id}/mute", "put", "mute_team_alert"],
  ] as const) {
    const operation = spec.paths[path]?.[method];
    expect(operation?.operationId).toBe(operationId);
    expect(operation?.responses).toHaveProperty("401");
    expect(operation?.responses).toHaveProperty("403");
    if (operationId === "list_alert_editors") {
      // The collection lists visible teams, including an empty list.
      expect(operation?.responses).toHaveProperty("200");
      expect(operation?.responses).not.toHaveProperty("404");
    } else {
      expect(operation?.responses).toHaveProperty("404");
    }
  }
});
