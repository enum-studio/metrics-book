import { DEFAULT_UI } from "../services/ui.js";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { idleEventLoop } from "../../test/event-loop-delay.js";
import {
  createMetricOwnerReader,
  createMetricOwners,
} from "../services/metric-owners.js";
import { createGoalsService, goalsAnswer } from "../services/goals.js";
import type { PlanNode } from "../services/goals-shapes.js";
import { ServiceError } from "../services/service-error.js";
import {
  grantAccess,
  resetAccessFixtures,
} from "../../test/database-grants.js";
import { createHash, randomUUID } from "node:crypto";
import type { Report } from "../access/report-catalog.js";
import { createReportPreviews } from "../services/report-previews.js";
import { databaseRateLimitStorage } from "../http/rate-limit-storage.js";
import { createAdminActions } from "../services/admin-action.js";
import { createAdminPeople } from "../services/admin-people.js";
import {
  noAccessRoles,
  noAssistantRights,
} from "../../test/no-access-roles.js";
import { noActionRights } from "../../test/no-action-rights.js";
import { createConnections } from "../services/connections.js";
import { createAuditRead } from "../services/audit-read.js";
import { createOpsChain } from "../services/ops-chain.js";
import { createOpsJobs } from "../services/ops-jobs.js";
import { createOpsAction } from "../services/ops-action.js";
import { createOpsBudgets } from "../services/ops-budgets.js";
import { createOpsMetrics } from "../services/ops-metrics.js";
import { createOpsWork } from "../services/ops-work.js";
import { createOpsQueries } from "../services/ops-queries.js";
import { createOpsUsage } from "../services/ops-usage.js";
import { createOpsHealth } from "../services/ops-health.js";
import { createMonitoringClient } from "../ops/monitoring-client.js";
import { existsSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { serve } from "@hono/node-server";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { z } from "zod";
import { ROOT_ICON_PATHS } from "../brand/paths.js";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { anonymousMayReach } from "../access/anonymous.js";
import { createBookService } from "../services/book.js";
import { createQualityService } from "../services/quality.js";
import {
  qualityCheck,
  qualityKey,
  seedQuality,
} from "../../test/quality-fixture.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { roleUrl, cerbosUrl } from "../../test/database.js";
import { seedCatalog, type Fixture } from "../../test/catalog-fixture.js";
import {
  declaredDatasets,
  writeProjectCatalog,
} from "../../test/project-catalog.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createMapTiles } from "../services/map-tiles.js";
import { loadConfig } from "../config.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createModelProfiles } from "../services/model-profiles.js";
import { createModelPreviews } from "../services/model-previews.js";
import { createModelSqlService } from "../services/model-sql.js";
import { createModelTestsService } from "../services/model-tests.js";
import { createCatalogService } from "../services/catalog.js";
import { createSearchService } from "../services/search.js";
import { createPageService } from "../services/pages.js";
import { createOpenedPages } from "../services/page-prefetch.js";
import { createPageRead } from "../services/page-read.js";
import { createPageExports } from "../services/page-exports.js";
import { createPageMarkdown } from "../services/page-markdown.js";
import { createAlertService } from "../services/alerts.js";
import {
  createRecordService,
  type RecordService,
} from "../services/records.js";
import type { DatasetCatalog } from "../services/query.js";
import type { CatalogRecordType } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { deployRecordTypes } from "../db/migrate.js";
import { addRecordWriter } from "../../test/records.js";
import { createRecordStore } from "../services/record-store.js";
import { createReportService } from "../services/reports.js";
import { createPreferences } from "../services/preferences.js";
import { createServiceAccountKeys } from "../services/service-account-keys.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createPins, createTargetResolver } from "../services/pins.js";
import { createSaved } from "../services/saved.js";
import { createSavedViews } from "../services/saved-views.js";
import { createAuth, sessionCookieName } from "./auth.js";
import { apiKeyRuntime } from "./api-keys.js";
import { CLI_CLIENT_ID } from "./oauth.js";
import { Hono } from "hono";
import { randomInt } from "node:crypto";
import { createAuthenticate, resourcesFor } from "./authenticate.js";
import { spaRoutes } from "../spa/spa.js";
import { reportFrameRoutes } from "../spa/report-frame.js";
import { createQueryResultLinks } from "../services/query-result-links.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const root = mkdtempSync(resolve("../../.metrics_book/state/anonymous-"));
mkdirSync(join(root, "access"));
writeFileSync(join(root, "access/assignments.yml"), "[]");
rmSync(join(root, "access/assignments.yml"));
writeFileSync(join(root, "access/service_accounts.yml"), "[]");
const gitSha = "900d23db".repeat(5);
const environment = {
  DATABASE_URL: roleUrl("api_rw"),
  DATABASE_ALLOWED_HOSTS: new URL(roleUrl("api_rw")).hostname,
  PUBLIC_BASE_URL: "http://localhost:3000",
  GIT_SHA: gitSha,
  LOG_LEVEL: "error",
  AUTH_SECRET: "0f".repeat(32),
  PROJECT_ROOT: root,
};
const reportPath = `sample-${randomUUID()}.html`;
const samplePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
  "base64",
);
const report: Report = {
  path: reportPath,
  label: "Sample",
  description: "Sample report",
  audience: ["viewer"],
  owner: "sample",
  datasets: [],
  metrics: [],
  template: "ecommerce@1",
  icon: null,
  tags: [],
  endorsed: false,
  og_image: null,
};
const reports = new Map([[reportPath, report]]);
let previewRun: string;
let fixture: Fixture | undefined;
let anfra: AnfraFixture | undefined;
const homes: string[] = [];
const registrationAddress = `10.${[0, 0, 0].map(() => String(randomInt(1, 255))).join(".")}`;
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, pool);
const targets = createTargetResolver({
  ui: DEFAULT_UI,
  pool,
  authorizer: createAuthorizer(cerbosUrl()),
  catalog: { names: () => [], attributes: () => Promise.resolve(null) },
  reports: new Map(),
  linkPages: () => Promise.resolve([]),
});
const GOAL_SALES = "ecommerce_sales.total_net_sales_excl_vat";
const GOAL_MARKETING = "ecommerce_marketing.total_marketing_spend_excl_vat";
const GOAL_OWNER = "goal-owner@anonymous.example.com";
const goal = (metric: string, children: PlanNode[] = []): PlanNode => ({
  metric,
  direction: "higher_is_better",
  target: { kind: "vs_last_year", value: "0.1" },
  children,
});
/**
 * A 2026 company plan: a finance metric viewer may not read at the root, and
 * sales and marketing beneath it, which become siblings in two datasets.
 */
function goalsPages(hidden: string) {
  return {
    shell: { groups: [], filters: [], exports: [], csv: false },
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
        root: hidden,
        file: "goals/2026.yml",
        tree: goal(hidden, [goal(GOAL_SALES), goal(GOAL_MARKETING)]),
        guardrails: [],
        status: {
          at_risk: "0.98",
          off_track: "0.93",
          band: { on_track: "0.03", at_risk: "0.08" },
        },
      },
    ],
  };
}
function start(
  flag?: string,
  trustedProxies: string[] = [],
  extra: { recordService?: RecordService; datasets?: DatasetCatalog } = {},
) {
  if (fixture === undefined || anfra === undefined)
    throw new Error("Anonymous test fixtures did not start");
  const config = loadConfig({
    ...environment,
    ALLOW_ANONYMOUS_ACCESS: flag,
    NODE_ENV: "test",
    ALLOW_DEV_SIGN_IN: "1",
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: config.publicBaseUrl,
    secret: config.authSecret,
    devSignIn: config.devSignIn,
    trustedProxies,
    logger,
    access: config.access,
    providers: {},
    anonymous: config.anonymous,
    readAnonymousDisk: () => Promise.resolve({ bavail: 500, blocks: 1000 }),
  });
  const act = createAdminActions({
    baseUrl: config.publicBaseUrl,
    authorizer,
    audit,
  });
  const ops = createOpsAction({
    authorizer,
    audit,
    limiter: createRateLimiter(pool),
  });
  const common = {
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    audit,
    catalog: extra.datasets ?? fixture.datasetCatalog,
  };
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    authorizer,
    audit,
    limiter: createRateLimiter(pool),
    engine: anfra.engine,
    catalog: loadDatasetCatalog(root),
    publicBaseUrl: auth.baseUrl,
  });
  const pages = {
    shell: { groups: [], filters: [], exports: [], csv: false },
    pages: [],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
  };
  const catalog = createCatalogService(common);
  const pageService = createPageService({
    ...common,
    pool,
    catalogService: catalog,
    pages,
  });
  const reportService = createReportService({
    ui: DEFAULT_UI,
    ...common,
    reports,
    projectRoot: root,
  });
  // The page read's own pages: one only finance viewers open, so an
  // anonymous visitor's read of it is refused as a missing page.
  const readPages = {
    ...pages,
    shell: {
      ...pages.shell,
      groups: [{ name: "Finance", pages: ["finance/costs"] }],
    },
    pages: [
      {
        path: "finance/costs",
        title: "Costs",
        subtitle: "",
        parent: null,
        subpages: [],
        tab: "Costs",
        kind: "dashboard" as const,
        layout_definition: STANDARD_LAYOUT,
        audience: ["finance_viewer"],
        parameter: null,
        dimension: null,
        filters: [],
        exports: [],
        csv: false,
        sections: [],
      },
    ],
  };
  // The demo's sample datasets and the fixture's restricted finance one.
  const served = loadDatasetCatalog(root);
  const seeded = fixture.datasetCatalog;
  const goalDatasets = {
    names: () => [...seeded.names(), ...served.names()],
    attributes: async (dataset: string) =>
      (await seeded.attributes(dataset)) ?? (await served.attributes(dataset)),
  };
  return {
    auth,
    fixture,
    app: createApp({
      pool,
      auth,
      logger,
      gitSha,
      apiKeys: apiKeyRuntime(pool),
      queryLimiter: createRateLimiter(pool),
      ...(extra.recordService && { recordService: extra.recordService }),
      spa: {
        index: new TextEncoder().encode(
          "<!doctype html><html><title>Demo</title>",
        ),
        assets: new Map(),
      },
      preferences: createPreferences({ pool, authorizer, audit }),
      askPrepared: () => Promise.resolve({ name: "Mira", questions: [] }),
      catalog: createCatalogService(common),
      modelProfiles: createModelProfiles({
        ...common,
        pool,
        gitSha,
        allowAnonymous: true,
      }),
      modelPreviews: createModelPreviews({
        ...common,
        pool,
        gitSha,
        allowAnonymous: true,
      }),
      modelSql: createModelSqlService({
        ...common,
        pool,
        datasets: common.catalog,
        gitSha,
        privateEnabled: false,
        publicDemo: true,
        privateCompiledEnabled: false,
      }),
      modelTests: createModelTestsService({
        ...common,
        pool,
        gitSha,
        publicDemo: true,
        testIdKey: new Uint8Array(32),
      }),
      search: createSearchService({
        ...common,
        pool: { ...fixture.pool, query: pool.query.bind(pool) },
        embedder: null,
        limiter: createRateLimiter(pool),
        reports: { names: () => [], attributes: () => Promise.resolve(null) },
      }),
      reports: reportService,
      pageService,
      book: createBookService({ pages, pageService, catalog, queries, audit }),
      quality: createQualityService({ ...common, pages: readPages }),
      mapTiles: createMapTiles({ pool }),
      goals: createGoalsService({
        pages: goalsPages(fixture.ask.margin),
        catalog: createCatalogService({
          ...common,
          catalog: goalDatasets,
        }).withReports(reportService),
        datasets: goalDatasets,
        authorizer,
        audit,
        queries,
        limiter: createRateLimiter(pool),
        // No budget record type is declared: each goal is against last year.
        records: {
          listByAttachment: () =>
            Promise.reject(
              new ServiceError(
                404,
                "record_type_not_found",
                "The demo declares no budget record type.",
              ),
            ),
        },
        owners: createMetricOwnerReader({ pool }),
      }),
      pageRead: createPageRead({
        pages: createPageService({
          ...common,
          pool,
          catalogService: catalog,
          pages: readPages,
        }),
        catalog,
        queries,
        datasets: common.catalog,
        limiter: createRateLimiter(pool),
      }),
      openedPages: createOpenedPages({
        pool,
        audit: common.audit,
        limiter: createRateLimiter(pool),
      }),
      pageExports: createPageExports({
        ui: DEFAULT_UI,
        ...common,
        pool,
        datasets: common.catalog,
        pageService,
        metricCatalog: catalog,
        gitSha,
        pageMarkdown: createPageMarkdown({
          ui: DEFAULT_UI,
          brand: DEFAULT_NUMBER_BRAND,
          queries,
          catalog,
          records: createRecordService({
            ...common,
            pool,
            store: createRecordStore(pool, authorizer, pages),
            recordTypes: [],
          }),
          alerts: createAlertService({
            ...common,
            pool,
            catalog,
            datasets: common.catalog,
            queries,
            rules: [],
            gitSha,
          }),
        }),
      }),
      connections: createConnections({ pool, act, access: config.access }),
      auditRead: createAuditRead({ pool, act }),
      savedViews: createSavedViews({ pool, audit }),
      pins: createPins({ pool, audit, resolve: targets }),
      saved: createSaved({ pool, audit, resolve: targets }),
      adminPeople: createAdminPeople({
        accessRoles: noAccessRoles,
        assistantRights: noAssistantRights,
        actionRights: noActionRights,
        authorizer: createAuthorizer(cerbosUrl()),
        metricOwners: createMetricOwners({
          pool,
          logger,
          authorizer: createAuthorizer(cerbosUrl()),
          baseUrl: new URL("http://localhost:3000"),
          catalog: { names: () => [], attributes: () => Promise.resolve(null) },
        }),
        pool,
        access: config.access,
        act,
        logger,
        audit,
      }),
      opsChain: createOpsChain({
        pool,
        readPool: pool,
        act: ops,
        authorizer,
        declared: { alertRules: 0, syncs: 0 },
      }),
      opsJobs: createOpsJobs({
        pool,
        act: ops,
        authorizer,
        catalog: fixture.datasetCatalog,
        gitSha,
      }),
      opsReads: {
        work: createOpsWork({
          pool,
          act: ops,
          gitSha,
          authorizer,
          catalog: fixture.datasetCatalog,
        }),
        queries: createOpsQueries({
          pool,
          act: ops,
          audit,
          authorizer,
          catalog: fixture.datasetCatalog,
          gitSha,
        }),
        budgets: createOpsBudgets({
          pool,
          act: ops,
          budgets: { entries: [] },
          gitSha,
        }),
        health: createOpsHealth({
          externalCheckUrl: null,
          pool,
          act: ops,
          engine: anfra.engine,
          monitoring: createMonitoringClient(null),
          gitSha,
          projectRoot: root,
          budgets: createOpsBudgets({
            pool,
            act: ops,
            budgets: { entries: [] },
            gitSha,
          }),
        }),
      },
      opsUsage: createOpsUsage({
        pool,
        act: ops,
        monitoring: createMonitoringClient(null),
        budgets: { entries: [] },
        health: createOpsHealth({
          externalCheckUrl: null,
          pool,
          act: ops,
          engine: anfra.engine,
          monitoring: createMonitoringClient(null),
          gitSha,
          projectRoot: root,
          budgets: createOpsBudgets({
            pool,
            act: ops,
            budgets: { entries: [] },
            gitSha,
          }),
        }),
      }),
      opsMetrics: createOpsMetrics({
        eventLoop: idleEventLoop,
        pool,
        act: ops,
        access: config.access,
        budgets: createOpsBudgets({
          pool,
          act: ops,
          budgets: { entries: [] },
          gitSha,
        }),
      }),
      reportPreviews: createReportPreviews({
        ...common,
        pool,
        anonymousLimits: databaseRateLimitStorage(pool, logger),
        reports,
        logger,
        limiter: createRateLimiter(pool),
        gitSha,
      }),
      queries,
      serviceAccountKeys: createServiceAccountKeys({
        baseUrl: config.publicBaseUrl,
        pool,
        authorizer,
        audit,
        access: config.access,
      }),
    }),
  };
}
beforeAll(async () => {
  fixture = await seedCatalog(migrator);
  const run = await migrator.query<{ id: string }>(
    "insert into run (job,trigger,git_sha,status) values ('report_previews','manual',$1,'passed') returning id",
    [gitSha],
  );
  const id = run.rows[0]?.id;
  if (id === undefined) throw new Error("missing preview run");
  previewRun = id;
  await migrator.query(
    "insert into report_preview (report_path,role,theme,png,sha256,rendered_at,run_id) values ($1,'viewer','light',$2,$3,now(),$4)",
    [
      reportPath,
      samplePng,
      createHash("sha256").update(samplePng).digest("hex"),
      previewRun,
    ],
  );
  anfra = await warmAnfraFixture();
  writeProjectCatalog(root, {
    datasets: [
      {
        name: "ecommerce_sales",
        tags: ["domain:sales"],
        template: "ecommerce@1",
      },
    ],
  });
}, 240000);
afterAll(async () => {
  await resetAccessFixtures();
  anfra?.close();
  await migrator.query("delete from oauth_client where name=$1", [
    "blocked-demo",
  ]);
  await migrator.query("delete from rate_limit where key like $1", [
    `%${registrationAddress}%`,
  ]);
  await migrator.query("delete from access_assignment where email=$1", [
    "operator@anonymous.example.com",
  ]);
  await migrator.query('delete from "user" where email=$1', [
    "operator@anonymous.example.com",
  ]);
  await migrator.query(
    "delete from query_rate where principal_kind = 'anonymous'",
  );
  await fixture?.remove();
  await migrator.query("delete from report_preview where report_path = $1", [
    reportPath,
  ]);
  await migrator.query("delete from run where id = $1", [previewRun]);
  await migrator.query(
    "delete from query_result where principal_kind = 'anonymous'",
  );
  await migrator.query(
    "delete from audit_event where principal_kind = 'anonymous'",
  );
  await Promise.all([pool.end(), migrator.end(), auditPool.end()]);
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});
function file(open: boolean) {
  const path = join(root, "access/anonymous.yml");
  if (open) writeFileSync(path, "version: 1\nroles: [viewer]\n");
  else rmSync(path, { force: true });
}
it("keeps each lock shut independently and fails startup for a flag without a file", async () => {
  for (const present of [false, true]) {
    file(present);
    const { app } = start();
    expect((await app.request("/api/v1/me")).status).toBe(401);
    expect(
      (await app.request("/catalog", { headers: { accept: "text/html" } }))
        .status,
    ).toBe(302);
  }
  file(false);
  expect(() => start("1")).toThrow(
    /ALLOW_ANONYMOUS_ACCESS.*access\/anonymous.yml/,
  );
});
it("opens demo screens and me without granting access to settings data", async () => {
  file(true);
  const { app } = start("1");
  const closed = start().app;
  for (const screen of [
    "/catalog",
    "/settings",
    "/settings/connections",
    "/settings/notifications",
    "/settings/alerts",
    "/settings/following",
    "/settings/quality",
    "/admin/access",
    "/admin/people",
    "/admin/service-accounts",
    "/admin/connections",
    "/admin/audit",
    "/admin/ops",
    "/admin/curation",
    "/admin/warehouse-resources",
  ]) {
    expect(
      (await app.request(screen, { headers: { accept: "text/html" } })).status,
      screen,
    ).toBe(200);
    if (screen === "/catalog") continue;
    expect(
      (await closed.request(screen, { headers: { accept: "text/html" } }))
        .status,
      screen,
    ).toBe(302);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(anonymousMayReach(method, screen), method + " " + screen).toBe(
        false,
      );
    }
  }
  for (const privatePath of [
    "/settings/sample",
    "/admin/sample",
    "/admin/access/sample",
    "/admin/people/sample",
    "/admin/warehouse-resources/sample",
    "/api/v1/settings/warehouse-resources",
    "/api/v1/me/connections",
    "/api/v1/me/notification-settings",
    "/api/v1/me/alert-recipients",
    "/api/v1/me/alerts",
    "/api/v1/me/views",
    "/api/v1/me/pins",
    "/api/v1/me/saved",
    "/api/v1/me/saved/state",
    "/api/v1/me/metrics",
    "/api/v1/me/work",
    "/api/v1/admin/people",
    "/api/v1/admin/access/assignments",
    "/api/v1/admin/service-accounts",
    "/api/v1/admin/policy-tags/pii/people",
    "/api/v1/admin/connections",
    "/api/v1/admin/audit",
    "/api/v1/admin/secrets",
    "/api/v1/admin/secrets/hints",
    "/api/v1/ops/top",
  ]) {
    expect((await app.request(privatePath)).status, privatePath).toBe(401);
  }
  for (const write of [
    { method: "PUT", path: "/api/v1/me/notification-settings" },
    { method: "POST", path: "/api/v1/me/alerts" },
    { method: "POST", path: "/api/v1/me/alert-recipients" },
    { method: "POST", path: "/api/v1/me/views" },
    { method: "POST", path: "/api/v1/me/pins" },
    { method: "PUT", path: "/api/v1/me/pins" },
    { method: "DELETE", path: "/api/v1/me/pins" },
    { method: "POST", path: "/api/v1/me/saved/folders" },
    { method: "PUT", path: "/api/v1/me/saved/items" },
    { method: "DELETE", path: "/api/v1/me/saved/items" },
    { method: "PATCH", path: "/api/v1/me/saved/items" },
    { method: "POST", path: "/api/v1/me/saved/blocks" },
    {
      method: "DELETE",
      path: "/api/v1/me/views/7ca1354f-579a-4a72-9802-a2747c12a4c2",
    },
    {
      method: "DELETE",
      path: "/api/v1/me/alerts/7ca1354f-579a-4a72-9802-a2747c12a4c2",
    },
    {
      method: "PATCH",
      path: "/api/v1/me/alerts/7ca1354f-579a-4a72-9802-a2747c12a4c2",
    },
    {
      method: "POST",
      path: "/api/v1/me/alerts/7ca1354f-579a-4a72-9802-a2747c12a4c2/reset",
    },
    { method: "PUT", path: "/api/v1/settings/warehouse-resources" },
    { method: "DELETE", path: "/api/v1/settings/warehouse-resources" },
    { method: "DELETE", path: "/api/v1/admin/connections/sample" },
    { method: "POST", path: "/api/v1/admin/access/changes" },
    { method: "PUT", path: "/api/v1/admin/access/pauses/app/purchasing" },
    { method: "DELETE", path: "/api/v1/admin/access/pauses/app/purchasing" },
  ]) {
    expect(
      (await app.request(write.path, { method: write.method })).status,
      write.path,
    ).toBe(401);
  }
  const me = await app.request("/api/v1/me");
  expect(me.status).toBe(200);
  const profile: unknown = await me.json();
  expect(profile).toMatchObject({
    kind: "anonymous",
    id: "anonymous",
    may_admin: false,
    may_open_secrets: false,
  });
  expect(Reflect.get(profile as object, "access_version")).toMatch(
    /^[0-9a-f]{16}$/,
  );
});
it("serves only the anonymous viewer's sample PNG and audits its role", async () => {
  file(true);
  const { app } = start("1");
  const url = `/api/v1/reports/${reportPath}/preview?theme=light`;
  const response = await app.request(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-report-role")).toBe("viewer");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(samplePng);
  const recorded = await migrator.query(
    "select principal_kind, principal_id, roles, reason, decision from audit_event where resource_id = $1 and status = 'ok'",
    [`report:${reportPath}`],
  );
  expect(recorded.rows).toEqual([
    {
      principal_kind: "anonymous",
      principal_id: "anonymous",
      roles: ["viewer"],
      reason: "role:viewer",
      decision: "allow",
    },
  ]);
  reports.set(reportPath, { ...report, audience: ["finance_viewer"] });
  try {
    const hidden = await app.request(url);
    const missing = await app.request(
      "/api/v1/reports/missing.html/preview?theme=light",
    );
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());
  } finally {
    reports.set(reportPath, report);
  }
  expect((await start().app.request(url)).status).toBe(401);
  expect(
    (await app.request(url, { headers: { authorization: "Bearer junk" } }))
      .status,
  ).toBe(401);
});

it("accepts only the literal flag and ignores every bad file with the flag shut", () => {
  file(true);
  for (const flag of ["0", ""]) expect(start(flag).auth.anonymous).toBeNull();
  for (const flag of ["true", "yes", " 1"])
    expect(() => start(flag)).toThrow(/ALLOW_ANONYMOUS_ACCESS/);
  const path = join(root, "access/anonymous.yml");
  for (const text of ["version: 1\nroles: [admin]", "[", ""]) {
    writeFileSync(path, text);
    expect(() => start("1")).toThrow();
    expect(start().auth.anonymous).toBeNull();
  }
  rmSync(path);
  mkdirSync(path);
  try {
    expect(start().auth.anonymous).toBeNull();
    expect(() => start("1")).toThrow();
  } finally {
    rmSync(path, { recursive: true });
    file(true);
  }
});
it("requires a nonempty, entirely template-labelled catalog before opening", () => {
  file(true);
  const path = join(root, "catalog/datasets.json");
  for (const datasets of [
    [],
    [{ name: "private", tags: [], template: null }],
    [{ name: "private", tags: [], template: "" }],
    [{ name: "private", tags: [], template: "invented-template" }],
  ]) {
    // Declared as mb build writes them, so only the template rule refuses.
    writeFileSync(
      path,
      JSON.stringify({ datasets: declaredDatasets(datasets) }),
    );
    expect(() => start("1")).toThrow(/catalog\/datasets.json/);
    expect(() => start()).not.toThrow();
  }
  writeProjectCatalog(root, {
    datasets: [
      {
        name: "ecommerce_sales",
        tags: ["domain:sales"],
        template: "ecommerce@1",
      },
    ],
  });
});
it("checks the inner authentication and screen lists without the app gate", async () => {
  file(true);
  const { auth } = start("1");
  const inner = new Hono();
  const authenticate = createAuthenticate(auth, null);
  inner.all("*", async (c) =>
    c.json(await authenticate(c, resourcesFor(auth.baseUrl).api)),
  );
  for (const path of [
    "/api/v1/admin/audit",
    "/api/v1/admin/secrets",
    "/api/v1/ops/metrics",
    "/api/v1/new-read",
  ])
    expect((await inner.request(path)).status).toBe(401);
  expect(
    (await reportFrameRoutes(start().auth, DEFAULT_UI).request("/report-frame"))
      .status,
  ).toBe(401);
  const screens = spaRoutes(
    { index: new TextEncoder().encode("demo"), assets: new Map() },
    auth,
    logger,
    ["light", "dark"],
    DEFAULT_UI,
  );
  expect((await screens.request("/admin/people")).status).toBe(200);
  const old = await screens.request(
    "/admin/people?view=automatic&q=reader%40example.test",
    {
      headers: { accept: "text/html" },
    },
  );
  expect(old.status).toBe(302);
  expect(old.headers.get("location")).toBe("/admin/access?tab=rules");
  expect(old.headers.get("referrer-policy")).toBe("no-referrer");
  expect(old.headers.get("cache-control")).toBe("no-store");
  expect(await old.text()).toBe("");
  expect((await screens.request("/admin/access?tab=rules")).status).toBe(200);
  expect((await screens.request("/admin/unknown")).status).toBe(401);
  for (const path of ["/catalog", "/assets/x", "/admin/people"])
    expect(
      (
        await screens.request(path, {
          headers: { authorization: "Bearer junk" },
        })
      ).status,
    ).toBe(401);
});
/**
 * The screens a visitor is sent to sign-in from. Each is about one person or
 * needs an account's rights; an app opens to guests alone, where its file
 * says so (rest/app-guests_security_test.ts).
 */
const SIGN_IN_SCREENS = [
  "/admin/ai-spending",
  "/admin/usage",
  "/apps/sample/sample",
  "/inbox",
  "/questions",
  "/questions/sample",
  "/requests/sample",
  "/saved",
  "/sent",
  "/settings/secrets",
];
it("opens every page address of the app to a visitor, or sends them to sign-in from a screen named here", async () => {
  // The addresses come from the web app's own route table, so a new screen
  // that would send a visitor to sign-in fails here until it is opened or
  // named above. One under an address that is open with all below it, such as
  // /catalog/, opens as they do: the shell holds no data, and each API route
  // decides on its own.
  const routes = readFileSync(resolve("../web/src/router.tsx"), "utf8");
  const addresses = [...routes.matchAll(/^\s+path: "([^"]+)",$/gmu)].map(
    ([, path = ""]) =>
      `/${path.replace(/^\//u, "").replaceAll(/\$\w*/gu, "sample")}`,
  );
  expect(addresses).toHaveLength(routes.match(/\bpath:/gu)?.length ?? 0);
  expect(addresses).toEqual(expect.arrayContaining(["/", "/guides"]));
  file(true);
  const { app } = start("1");
  const closed = start().app;
  const signIn: string[] = [];
  for (const address of addresses) {
    const headers = { accept: "text/html" };
    const opened = await app.request(address, { headers });
    if (opened.status === 200)
      expect(await opened.text(), address).toContain("<title>Demo</title>");
    else {
      expect(opened.status, address).toBe(302);
      expect(opened.headers.get("location"), address).toBe(
        `/sign-in?return=${encodeURIComponent(address)}`,
      );
      signIn.push(address);
    }
    expect((await closed.request(address, { headers })).status, address).toBe(
      302,
    );
  }
  expect(signIn.sort()).toEqual(SIGN_IN_SCREENS);
  expect((await app.request("/guides", { method: "HEAD" })).status).toBe(200);
  // The overview opened, and nothing beside it.
  for (const path of ["/guides/", "/guides/sample", "/guidesx"])
    expect((await app.request(path)).status, path).toBe(401);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"])
    expect(anonymousMayReach(method, "/guides"), method).toBe(false);
});
it("uses Cerbos and writes the anonymous data audit, hiding restricted datasets", async () => {
  file(true);
  const { app, fixture } = start("1");
  const response = await app.request(`/api/v1/datasets/${fixture.sales}`);
  expect(response.status).toBe(200);
  const hidden = await app.request(`/api/v1/datasets/${fixture.finance}`);
  const missing = await app.request("/api/v1/datasets/not_here");
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
  const { rows } = await migrator.query(
    "select principal_kind, principal_id, via, client_id, decision from audit_event where resource_id = $1 and principal_kind = 'anonymous'",
    [`dataset:${fixture.sales}`],
  );
  expect(rows).toContainEqual(
    expect.objectContaining({
      principal_kind: "anonymous",
      principal_id: "anonymous",
      via: "api",
      client_id: null,
      decision: "allow",
    }),
  );
});
it("shows the demo's policy tags as far as the anonymous viewer sees, with no owner, role or person", async () => {
  file(true);
  const { app, fixture } = start("1");
  await fixture.db.query("savepoint policy_tags");
  try {
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:demo_tag', 'policy_tag', 'semantic', 'demo_tag', 'Identifies a person.',
               '{"name":"demo_tag","description":"Identifies a person.","applies_when":"At the source.","examples":["email"],"mask":"sha256","aggregates":"count_only","owner":"privacy@example.com"}')`,
    );
    await fixture.db.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["demo_tag"]}' where id = any($1::text[])`,
      [[fixture.id.netSales, fixture.id.margin]],
    );
    const listed = await app.request("/api/v1/catalog/policy-tags");
    expect(listed.status).toBe(200);
    const shown = await app.request("/api/v1/catalog/policy-tags/demo_tag");
    expect(shown.status).toBe(200);
    const text = (await listed.text()) + (await shown.clone().text());
    expect(text).toContain(fixture.id.netSales);
    expect(text).not.toContain(fixture.id.margin);
    expect(text).not.toContain("privacy@example.com");
    expect(await shown.json()).toMatchObject({
      counts: { metrics: 1 },
      masked: true,
      owner: null,
      readers: null,
    });
    expect(
      (await app.request("/api/v1/admin/policy-tags/demo_tag/people")).status,
    ).toBe(401);
  } finally {
    await fixture.db.query("rollback to savepoint policy_tags");
  }
});
it("shows the demo's quality score only for resources the anonymous viewer may see", async () => {
  file(true);
  const { app, fixture } = start("1");
  const visible = qualityKey(fixture.id.netSales);
  const hidden = qualityKey(fixture.id.margin);
  await fixture.db.query("savepoint quality");
  try {
    await seedQuality(fixture, [
      {
        kind: "metric",
        key: visible,
        area: "Sales",
        weight: 1,
        score: 40,
        checks: [qualityCheck("Definition", 10, 0)],
      },
      {
        kind: "metric",
        key: hidden,
        area: "Finance",
        weight: 1,
        score: 10,
        checks: [qualityCheck("Definition", 40, 0)],
      },
      {
        kind: "model",
        key: qualityKey(fixture.id.martFinance),
        weight: 1,
        score: 10,
        checks: [qualityCheck("Grain", 45, 0)],
      },
      {
        kind: "page",
        key: "finance/costs",
        weight: 1,
        score: 0,
        checks: [qualityCheck("question", 50, 0)],
      },
    ]);
    const overview = await app.request("/api/v1/quality");
    expect(overview.status).toBe(200);
    const answer = z
      .object({
        gaps: z.array(z.object({ resource: z.object({ key: z.string() }) })),
        areas: z.array(z.object({ area: z.string() })),
      })
      .parse(await overview.json());
    expect(answer.gaps.map(({ resource }) => resource.key)).toEqual([visible]);
    expect(answer.areas.map(({ area }) => area)).toEqual(["Sales"]);
    expect(
      (await app.request(`/api/v1/quality/metric/${visible}`)).status,
    ).toBe(200);
    const missing = await app.request("/api/v1/quality/metric/sales.missing");
    expect(missing.status).toBe(404);
    const missingBody: unknown = await missing.json();
    for (const path of [
      `/api/v1/quality/metric/${hidden}`,
      `/api/v1/quality/model/${qualityKey(fixture.id.martFinance)}`,
      "/api/v1/quality/page/finance/costs",
    ]) {
      const refused = await app.request(path);
      expect(refused.status, path).toBe(404);
      expect(await refused.json(), path).toEqual(missingBody);
    }
    const { rows } = await fixture.db.query<{ decision: string }>(
      "select decision from audit_event where principal_kind = 'anonymous' and resource_id = $1",
      [`quality:metric:${visible}`],
    );
    expect(rows).toEqual([{ decision: "allow" }]);
  } finally {
    await fixture.db.query("rollback to savepoint quality");
  }
});
it("shows the demo's goals the anonymous viewer may read, without owners or hidden goals", async () => {
  file(true);
  // Two sample datasets, so two sibling goals read two batches in one request.
  const sampleDatasets = (marketing: boolean) => {
    writeProjectCatalog(root, {
      datasets: [
        {
          name: "ecommerce_sales",
          tags: ["domain:sales"],
          template: "ecommerce@1",
        },
        ...(marketing
          ? [
              {
                name: "ecommerce_marketing",
                tags: ["domain:marketing"],
                template: "ecommerce@1",
              },
            ]
          : []),
      ],
    });
  };
  sampleDatasets(true);
  const { app, fixture } = start("1");
  const hidden = fixture.ask.margin;
  // Committed: the owner reader and catalog run on the API role's own pool.
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values('metric:' || $1,'metric','semantic','total_net_sales_excl_vat','ecommerce_sales','{ecommerce_sales}',$3::jsonb),('metric:' || $2,'metric','semantic','total_marketing_spend_excl_vat','ecommerce_marketing','{ecommerce_marketing}',$3::jsonb)",
    [
      GOAL_SALES,
      GOAL_MARKETING,
      JSON.stringify({
        tags: ["direction:higher_is_better", "rollup:sum"],
        values: {
          date: "dim_ecommerce_high_level__dates.calendar_date",
          periods: ["28d"],
          period: "28d",
          grain: "day",
          compare: "none",
          breakdowns: {},
          breakdown: "none",
          matures_after_days: 0,
        },
      }),
    ],
  );
  try {
    await migrator.query(
      "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
      [GOAL_SALES, GOAL_OWNER],
    );
    await migrator.query(
      "insert into person_title(email,title,set_by) values($1,'Head of demo sales','test')",
      [GOAL_OWNER],
    );
    for (const format of ["json", "csv"]) {
      const response = await app.request(
        `/api/v1/goals?year=2026&format=${format}`,
      );
      const body = await response.text();
      expect(response.status, body).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      // The finance goal is neither named nor counted by name; the owner never shows.
      for (const secret of [hidden, GOAL_OWNER, "Head of demo sales"])
        expect(body, `${format} ${secret}`).not.toContain(secret);
      if (format === "csv") {
        expect(body).toContain("total_net_sales_excl_vat");
        continue;
      }
      const answer = goalsAnswer.parse(JSON.parse(body));
      // The two batches run on free slots side by side; the plan keeps its order.
      expect(answer.tree.map((node) => node.metric.key)).toEqual([
        GOAL_SALES,
        GOAL_MARKETING,
      ]);
      for (const node of answer.tree) {
        expect(node.metric.owner, node.metric.key).toBeNull();
        expect(node.unavailable, node.metric.key).toBe(false);
        expect(node.so_far, node.metric.key).not.toBeNull();
      }
      expect(answer.left_out).toBe(1);
      expect(answer.plans.map((plan) => plan.root)).toEqual([null]);
    }
    const { rows } = await migrator.query(
      "select decision, metrics from audit_event where principal_kind = 'anonymous' and resource_kind = 'goals' and resource_id = '2026/company'",
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ decision: "allow" });
    // No write reaches goals, budgets, curation or access for the anonymous viewer.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(anonymousMayReach(method, "/api/v1/goals"), method).toBe(false);
      expect(
        (await app.request("/api/v1/goals", { method })).status,
        method,
      ).toBe(401);
    }
    for (const candidate of [
      "/api/v1/goals/2026",
      "/api/v1/goalsx",
      "/goals/extra",
    ])
      expect(anonymousMayReach("GET", candidate), candidate).toBe(false);
  } finally {
    await migrator.query("delete from person_title where email=$1", [
      GOAL_OWNER,
    ]);
    await migrator.query("delete from metric_owner where metric_key=$1", [
      GOAL_SALES,
    ]);
    await migrator.query("delete from catalog_node where id=any($1::text[])", [
      [`metric:${GOAL_SALES}`, `metric:${GOAL_MARKETING}`],
    ]);
    sampleDatasets(false);
  }
});
it("gives a visitor no annotations on a metric, its values or MCP get_metric", async () => {
  file(true);
  const metric = "total_net_sales_excl_vat";
  const key = `ecommerce_sales.${metric}`;
  const node = `metric:${key}`;
  const types: CatalogRecordType[] = [
    {
      name: "annotation",
      attach: { metrics: "any", date: "range", narrow_by: [] },
      fields: [{ name: "text", type: "text", max: 280 }],
      edit: "role",
    },
  ];
  await deployRecordTypes(roleUrl("migrator"), types);
  const datasets = loadDatasetCatalog(root);
  const store = createRecordStore(pool, authorizer, {
    actions: [],
    record_types: types,
  });
  const recordService = createRecordService({
    store,
    authorizer,
    catalog: datasets,
    recordTypes: types,
    pool,
    audit,
  });
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
      values ($1, 'metric', 'semantic', $2, $3::jsonb, 'ecommerce_sales', array['ecommerce_sales'])`,
    [
      node,
      metric,
      JSON.stringify({
        tags: ["rollup:sum", "direction:higher_is_better"],
        values: {
          date: "dim_ecommerce_high_level__dates.calendar_date",
          freshness_date: "fct_orders_base__orders.order_created_date",
          periods: ["28d", "12m"],
          period: "12m",
          compare: "none",
          grain: "auto",
          breakdowns: {},
          breakdown: "none",
        },
      }),
    ],
  );
  const writer = await addRecordWriter(migrator);
  const person = (roles: string[]): Principal => ({
    kind: "person",
    id: writer.id,
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
  });
  let id: string | undefined;
  try {
    ({ id } = await store.createRecord(
      person(["admin"]),
      randomUUID(),
      "annotation",
      {
        attach_metric: metric,
        attach_from: "2000-01-01",
        attach_to: "2099-12-31",
      },
      { text: "launch" },
    ));
    // A signed-in viewer reads the note, so its absence below is the visitor's.
    expect(
      (
        await recordService.metricNotes(person(["viewer"]), metric, {
          from: "0001-01-01",
          to: "9999-12-31",
        })
      ).annotations.map((record) => record.id),
    ).toEqual([id]);
    const { app } = start("1", [], { recordService, datasets });
    const none = { annotations: [], annotations_truncated: 0 };
    const described = await app.request(`/api/v1/metrics/${key}`);
    expect(described.status).toBe(200);
    expect(await described.json()).toMatchObject(none);
    const values = await app.request(`/api/v1/metrics/${key}/values`);
    expect(values.status).toBe(200);
    expect(await values.json()).toMatchObject(none);
    const rpc = await app.request("http://localhost:3000/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost:3000",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_metric", arguments: { name: key } },
      }),
    });
    expect(rpc.status).toBe(200);
    const answer = (await rpc.json()) as {
      result?: { isError?: boolean; structuredContent?: unknown };
    };
    expect(answer.result?.isError).toBeFalsy();
    expect(answer.result?.structuredContent).toMatchObject(none);
    expect(JSON.stringify(answer)).not.toContain(id);
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [node]);
    // Records are insert-only: hide the note so later reads never meet it.
    if (id !== undefined)
      await store.hideRecord(person(["admin"]), randomUUID(), "annotation", id);
  }
});
it("never rescues a bad bearer, API key, empty Authorization or dead session", async () => {
  file(true);
  const { app, auth } = start("1");
  for (const authorization of ["Bearer junk", "Bearer mb_sk_invalid", ""]) {
    expect(
      (await app.request("/api/v1/me", { headers: { authorization } })).status,
    ).toBe(401);
    expect(
      (await app.request("/api/mcp", { headers: { authorization } })).status,
    ).toBe(401);
  }
  const cookie = `${sessionCookieName(auth)}=dead`;
  for (const path of ["/catalog", "/assets/x", "/report-frame"]) {
    for (const headers of [{ authorization: "Bearer junk" }, { cookie }])
      expect(
        (
          await app.request(path, {
            headers: { ...headers, accept: "text/html" },
          })
        ).status,
      ).toBe(path === "/catalog" && "cookie" in headers ? 302 : 401);
  }
  expect((await start().app.request("/report-frame")).status).toBe(401);
  expect(
    (await app.request("/api/v1/me", { headers: { cookie } })).status,
  ).toBe(401);
  expect(
    (
      await app.request("/catalog", {
        headers: { cookie, accept: "text/html" },
      })
    ).status,
  ).toBe(302);
});
it("opens MCP without a challenge and disables client registration and metadata fetching", async () => {
  file(true);
  const { app, auth } = start("1", ["127.0.0.1"]);
  const response = await app.request("http://localhost:3000/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "localhost:3000",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "demo", version: "1" },
      },
    }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("www-authenticate")).toBeNull();
  expect(
    (
      await app.request("/api/auth/oauth2/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await auth.handler(
        new Request("http://localhost:3000/api/auth/oauth2/register", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `${registrationAddress}, 127.0.0.1`,
          },
          body: JSON.stringify({
            client_name: "blocked-demo",
            redirect_uris: ["https://demo.example/callback"],
            token_endpoint_auth_method: "none",
          }),
        }),
      )
    ).status,
  ).toBe(403);
  expect(
    (await auth.$context).options.plugins.map((plugin) => plugin.id),
  ).not.toContain("cimd");
});
it("offers an MCP client no sign-in while the project is open, and takes no credential it did not take before", async () => {
  file(true);
  const metadata = "/.well-known/oauth-protected-resource/api/mcp";
  const { app } = start("1");
  // What codex mcp add asks for, in its order. A document here, or a challenge
  // that names one, would start a sign-in that registration then refuses.
  const found = await app.request(metadata);
  expect(found.status).toBe(404);
  expect(await found.json()).toEqual({ error: "not_found" });
  expect(found.headers.get("cache-control")).toBe("no-store");
  for (const path of [
    "/api/mcp/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server/api/mcp",
    "/.well-known/openid-configuration/api/mcp",
    "/api/mcp/.well-known/openid-configuration",
    "/.well-known/oauth-authorization-server",
  ]) {
    const answer = await app.request(path);
    expect([401, 404], path).toContain(answer.status);
    expect(answer.headers.get("www-authenticate") ?? "", path).not.toContain(
      "resource_metadata",
    );
  }
  // A bad credential is refused as before, and still never becomes a visitor.
  for (const authorization of ["Bearer junk", "Bearer mb_sk_invalid", ""]) {
    const refused = await app.request("/api/mcp", {
      method: "POST",
      headers: { authorization },
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toMatch(/^Bearer/u);
    expect(refused.headers.get("www-authenticate")).not.toContain(
      "resource_metadata",
    );
  }
  // The same project closed offers it to everyone who has to sign in.
  const closed = start().app;
  const offered = await closed.request(metadata);
  expect(offered.status).toBe(200);
  expect(await offered.json()).toMatchObject({
    resource: "http://localhost:3000/api/mcp",
  });
  const challenged = await closed.request("/api/mcp", { method: "POST" });
  expect(challenged.status).toBe(401);
  expect(challenged.headers.get("www-authenticate")).toContain(
    `resource_metadata="http://localhost:3000${metadata}"`,
  );
});
it("refuses an anonymous page read, plan or stream, of a page the visitor may not open as a missing page", async () => {
  file(true);
  const { app } = start("1", ["127.0.0.1"]);
  let address = 0;
  for (const path of ["finance/costs", "finance/no-such-page"])
    for (const body of [{}, { plan: true }]) {
      address++;
      const response = await app.request(
        `/api/v1/pages/${path}/read`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `198.51.100.${String(address)}`,
          },
          body: JSON.stringify(body),
        },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
      expect(response.status, `${path} ${JSON.stringify(body)}`).toBe(404);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(await response.json()).toMatchObject({
        error: "page_not_found",
      });
    }
});
it("walks every registered route and refuses every non-allowlisted route before writes", async () => {
  file(true);
  const { app, auth } = start("1", ["127.0.0.1"]);
  // The device plugin seeds the fixed CLI client in the background at startup.
  await auth.$context;
  await expect
    .poll(
      async () =>
        (
          await migrator.query(
            "select 1 from oauth_client_resource where client_id=$1",
            [CLI_CLIENT_ID],
          )
        ).rowCount,
    )
    .toBeGreaterThan(0);
  expect(
    [
      ...new Set(app.routes.map(({ method, path }) => `${method} ${path}`)),
    ].sort(),
  ).toMatchSnapshot();
  const before = await migrator.query(
    "select (select md5(coalesce(jsonb_agg(k order by id)::text, '[]')) from service_account_key k) as keys, (select md5(coalesce(jsonb_agg(k order by id)::text, '[]')) from service_account_api_key k) as api_keys, (select md5(coalesce(jsonb_agg(j order by id)::text, '[]')) from job_request j) as jobs, (select md5(coalesce(jsonb_agg(c order by id)::text, '[]')) from oauth_client c) as clients, (select md5(coalesce(jsonb_agg(u order by id)::text, '[]')) from \"user\" u) as people",
  );
  const opened = new Set<string>();
  let address = 0;
  for (const route of app.routes) {
    if (route.method === "ALL" && route.path === "/*") continue;
    if (
      route.path.startsWith("/api/auth") ||
      ["/sign-in", "/consent", "/device", "/health"].includes(route.path) ||
      route.path.startsWith("/brand/") ||
      ROOT_ICON_PATHS.includes(route.path) ||
      (["GET", "HEAD"].includes(route.method) &&
        (route.path === "/docs" || route.path.startsWith("/docs/"))) ||
      route.path.startsWith("/.well-known/")
    )
      continue;
    const path = route.path
      .replace("/raw-tables/:name/", "/raw-tables/raw_sample_ecommerce.sample/")
      .replace("/quality/:kind/", "/quality/metric/")
      .replace("/:version/:z/:x/:y", "/0123456789abcdef/0/0/0")
      .replace(/:path\{[^}]+\}/g, "folder/sample.html")
      .replace(/:[^/]+/g, "sample")
      .replace(/\*/g, "sample");
    const method = route.method === "ALL" ? "GET" : route.method;
    // A route's own credential check can mask a widened anonymous allowlist.
    if (
      route.path.startsWith("/api/v1/admin/") ||
      route.path.startsWith("/api/v1/me/") ||
      route.path.startsWith("/api/v1/ops/")
    ) {
      for (const verb of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])
        expect(anonymousMayReach(verb, path), `${verb} ${path}`).toBe(false);
    }
    // Probe each route independently of the shared per-address flood allowance.
    address++;
    const response = await app.request(
      path,
      {
        method,
        headers: {
          "x-forwarded-for": `198.18.${String(Math.floor(address / 250))}.${String((address % 250) + 1)}`,
        },
      },
      {
        incoming: { socket: { remoteAddress: "127.0.0.1" } },
      },
    );
    if (response.status !== 401) opened.add(`${method} ${route.path}`);
  }
  expect([...opened].sort()).toEqual(
    [
      "GET /",
      "GET /api/mcp",
      // The demo's prepared questions. They ask no model and take no input.
      "GET /api/v1/ask-in-search/prepared",
      "GET /api/v1/catalog/models",
      "GET /api/v1/catalog/models/folders",
      "GET /api/v1/catalog/models/:name/pages",
      "GET /api/v1/catalog/models/:name/preview",
      "GET /api/v1/catalog/models/:name/profile",
      "GET /api/v1/catalog/models/:name/sql",
      "GET /api/v1/catalog/models/:name/tests",
      "GET /api/v1/catalog/policy-tags",
      "GET /api/v1/catalog/policy-tags/:name",
      "GET /api/v1/catalog/raw-tables/:name/preview",
      "GET /api/v1/catalog/raw-tables/:name/profile",
      "GET /api/v1/catalog/sources",
      "GET /api/v1/catalog/syncs",
      "GET /api/v1/catalog/tree",
      "GET /api/v1/book",
      "GET /api/v1/book/areas/:area",
      "GET /api/v1/quality",
      "GET /api/v1/quality/:kind/:key{.+}",
      "GET /api/v1/goals",
      "GET /api/v1/datasets/:name",
      "GET /api/v1/lineage/:node",
      "GET /api/v1/map-tiles",
      "GET /api/v1/map-tiles/:version/:z/:x/:y",
      "GET /api/v1/me",
      "GET /api/v1/metrics/:name",
      "GET /api/v1/metrics/:name/values",
      "GET /api/v1/metrics/:dataset/:metric/bridge",
      "GET /api/v1/metrics/:dataset/:metric/drivers",
      "GET /api/v1/query-results/:csv_id{[^\\x2f]+\\.csv}",
      "GET /api/v1/query-results/:id",
      "POST /api/v1/query",
      // Queries of the visitor's own, as POST /api/v1/query.
      "POST /api/v1/metrics/:name/rows",
      "GET /api/v1/reports",
      "GET /api/v1/reports/:path{.+\\.html}",
      "GET /api/v1/reports/:path{.+\\.html}/definition",
      "GET /api/v1/reports/:path{.+\\.html}/preview",
      "GET /api/v1/pages/:path{.+?}",
      "POST /api/v1/pages/:path{.+}/export",
      "POST /api/v1/pages/:path{.+}/read",
      "GET /api/v1/search",
      "GET /api/v1/shell",
      "GET /api/v1/terms/:name",
      "GET /assets/:name",
      "GET /book/*",
      "GET /catalog/*",
      "GET /goals",
      "GET /guides",
      "GET /nav-frame",
      "GET /pages/*",
      "GET /report-frame",
      "GET /reports/*",
      "GET /search",
      // A public path whose token is its credential; 404 here, where
      // stack.yml does not declare password (password_security_test.ts).
      "GET /set-password",
      "POST /set-password",
    ].sort(),
  );
  for (const method of ["POST", "PUT", "PATCH", "DELETE"])
    for (const path of [
      "/api/v1/catalog/tree",
      "/api/v1/catalog/models/folders",
      "/api/v1/catalog/models",
    ])
      expect((await app.request(path, { method })).status, path).toBe(401);
  expect((await app.request("/api/v1/new-read-route")).status).toBe(401);
  // Nothing else of Ask AI opens to a visitor, whatever the verb.
  for (const verb of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
    for (const rest of [
      "",
      "/ask",
      "/ask/read",
      "/use",
      "/limits",
      "/1/rating",
    ])
      expect(
        anonymousMayReach(verb, `/api/v1/ask-in-search${rest}`),
        `${verb} ${rest}`,
      ).toBe(false);
    expect(anonymousMayReach(verb, "/api/v1/ask-in-search/prepared")).toBe(
      ["GET", "HEAD"].includes(verb),
    );
  }
  const unrelatedRawProfile =
    "/api/v1/catalog/raw-tables/raw_shop.sample/profile";
  expect(anonymousMayReach("GET", unrelatedRawProfile)).toBe(false);
  expect((await app.request(unrelatedRawProfile)).status).toBe(401);
  for (const verb of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])
    expect(anonymousMayReach(verb, "/api/v1/page-exports/sample")).toBe(false);
  for (const candidate of [
    "/api/v1/quality/report/sample",
    "/api/v1/quality/metric",
    "/api/v1/quality/metric/sample/extra",
    "/api/v1/quality/metric/",
    "/api/v1/quality/page",
    "/api/v1/quality/page/",
    "/api/v1/qualityx",
  ])
    expect(anonymousMayReach("GET", candidate), candidate).toBe(false);
  for (const verb of ["POST", "PUT", "PATCH", "DELETE"])
    expect(anonymousMayReach(verb, "/api/v1/quality")).toBe(false);
  for (const candidate of [
    "/api/v1/pages/folder/page/actions",
    "/api/v1/pages/folder/page/export/extra",
    "/api/v1/page-export-render/exchange",
    "/api/v1/metrics/sample",
    "/api/v1/metrics/sample/owner",
    "/api/v1/metrics/sample/rows/extra",
    "/api/v1/metrics/sample/more/rows",
  ])
    expect(anonymousMayReach("POST", candidate), candidate).toBe(false);
  for (const verb of ["GET", "PUT", "PATCH", "DELETE"])
    expect(anonymousMayReach(verb, "/api/v1/metrics/sample/rows")).toBe(false);
  expect(
    (
      await app.request("/api/v1/me/preferences", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: '{"theme":"dark"}',
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await migrator.query(
        "select (select md5(coalesce(jsonb_agg(k order by id)::text, '[]')) from service_account_key k) as keys, (select md5(coalesce(jsonb_agg(k order by id)::text, '[]')) from service_account_api_key k) as api_keys, (select md5(coalesce(jsonb_agg(j order by id)::text, '[]')) from job_request j) as jobs, (select md5(coalesce(jsonb_agg(c order by id)::text, '[]')) from oauth_client c) as clients, (select md5(coalesce(jsonb_agg(u order by id)::text, '[]')) from \"user\" u) as people",
      )
    ).rows,
  ).toEqual(before.rows);
});
it("queries real anfra and downloads its stored sample result anonymously", async () => {
  file(true);
  const { app } = start("1");
  const response = await app.request("/api/v1/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      dataset: "ecommerce_sales",
      aql: "explore { measures { total_net_sales_excl_vat } }",
    }),
  });
  expect(response.status).toBe(200);
  const result = z
    .object({
      csv_url: z.string(),
      result_id: z.string(),
      total_rows: z.number(),
    })
    .parse(await response.json());
  expect(result.total_rows).toBeGreaterThan(0);
  const {
    rows: [foreign],
  } = await migrator.query<{ id: string }>(
    "insert into query_result(principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,created_at,expires_at) select 'person','foreign',dataset,aql_hash,sql_hash,columns,total_rows,bytes,created_at,created_at + interval '24 hours' from query_result where id=$1 returning id",
    [result.result_id],
  );
  if (!foreign) throw new Error("No foreign result");
  try {
    await expect(
      createQueryResultLinks({ pool, auth: start("1").auth }).mint(
        foreign.id,
        {
          kind: "anonymous",
          id: "anonymous",
          roles: ["viewer"],
          attributes: {},
          via: "api",
          client_id: null,
        },
        undefined,
      ),
    ).rejects.toThrow();
  } finally {
    await migrator.query("delete from query_result where id=$1", [foreign.id]);
  }
  const csv = await app.request(result.csv_url);
  expect(csv.status).toBe(200);
  expect(await csv.text()).toContain("total_net_sales_excl_vat");
  expect(
    (await app.request(`/api/v1/query-results/${result.result_id}`)).status,
  ).toBe(200);
});
it("runs CLI reads without a stored credential and retains the 401 login suggestion", async () => {
  for (const flag of [undefined, "1"]) {
    file(true);
    const { app, fixture } = start(flag);
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening");
    try {
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("No listener");
      const origin = `http://127.0.0.1:${String(address.port)}`;
      const home = realpathSync(
        mkdtempSync(join(tmpdir(), "mb-anonymous-cli-")),
      );
      homes.push(home);
      const linkedHome = join(root, `cli-home-${String(homes.length)}`);
      symlinkSync(home, linkedHome, "dir");
      const script =
        "import json,sys; from metrics_book.remote.client import ApiClient; from metrics_book.output.refusal import RefusalError; client=ApiClient(sys.argv[1]);\ntry:\n reply=client.call('get_dataset',path_parameters={'name':sys.argv[2]}); from typer.testing import CliRunner; from metrics_book.cli import app; listed=CliRunner().invoke(app,['metric','list','--url',sys.argv[1],'--json']); print(json.dumps({'status':reply.status_code,'bearer':client.credential.bearer,'cli':json.loads(listed.stdout)}))\nexcept RefusalError as error:\n print(json.dumps({'code':error.refusals[0].code,'suggestion':error.refusals[0].suggestion}))";
      const result = await promisify(execFile)(
        "uv",
        ["run", "python", "-c", script, origin, fixture.sales],
        {
          cwd: resolve("../.."),
          env: { PATH: process.env.PATH, HOME: linkedHome },
          timeout: 30_000,
        },
      );
      expect(existsSync(join(home, ".config/mb"))).toBe(false);
      const answer: unknown = JSON.parse(result.stdout);
      if (flag === "1")
        expect(
          z
            .object({ cli: z.object({ refusals: z.array(z.unknown()) }) })
            .parse(answer).cli.refusals,
        ).toEqual([]);
      expect(answer).toMatchObject(
        flag === "1"
          ? {
              status: 200,
              bearer: null,
              cli: { command: "metric list", ok: true },
            }
          : {
              code: "auth.missing",
              suggestion: `Run mb login --url ${origin}.`,
            },
      );
    } finally {
      await new Promise<void>((done, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else done();
        }),
      );
    }
  }
});
it("keeps assigned operators signed in and refuses their bad bearer before the cookie", async () => {
  file(true);
  writeFileSync(
    join(root, "access/assignments.yml"),
    "- email: operator@anonymous.example.com\n  roles: [admin]\n",
  );
  rmSync(join(root, "access/assignments.yml"));
  await grantAccess([
    {
      email: "operator@anonymous.example.com",
      provider: "dev",
      roles: ["admin"],
    },
  ]);
  const { app } = start("1");
  const response = await app.request("/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "operator@anonymous.example.com" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  if (!cookie) throw new Error("No operator session");
  const closed = start().app;
  expect(
    (
      await closed.request("/api/v1/me", {
        headers: { cookie, authorization: "" },
      })
    ).status,
  ).toBe(200);
  expect((await app.request("/sign-in")).status).toBe(200);
  expect(
    await (await app.request("/api/v1/me", { headers: { cookie } })).json(),
  ).toMatchObject({ email: "operator@anonymous.example.com" });
  expect(
    (await app.request("/api/v1/admin/connections", { headers: { cookie } }))
      .status,
  ).toBe(200);
  expect(
    (
      await app.request("/api/v1/me", {
        headers: { cookie, authorization: "Bearer junk" },
      })
    ).status,
  ).toBe(401);
  await migrator.query("delete from access_assignment where email=$1", [
    "operator@anonymous.example.com",
  ]);
  await migrator.query('delete from "user" where email=$1', [
    "operator@anonymous.example.com",
  ]);
});

it("refuses an embedding provider before opening the demo", () => {
  file(true);
  const supplied = {
    ...environment,
    MB_SEARCH_PROVIDER: "openai",
    MB_SEARCH_MODEL: "text-embedding-3-large",
    OPENAI_API_KEY: "anonymous-test-only",
  };
  expect(loadConfig(supplied).search).not.toBeNull();
  expect(() =>
    loadConfig({ ...supplied, ALLOW_ANONYMOUS_ACCESS: "1" }),
  ).toThrow(/MB_SEARCH_PROVIDER/);
  expect(
    loadConfig({ ...environment, ALLOW_ANONYMOUS_ACCESS: "1" }).search,
  ).toBeNull();
});

it("names the missing checked configuration on a closed image", () => {
  file(true);
  writeFileSync(join(root, "access/anonymous.yml"), "\n");
  expect(() => start("1")).toThrow(/needs access\/anonymous.yml/);
  file(true);
});
