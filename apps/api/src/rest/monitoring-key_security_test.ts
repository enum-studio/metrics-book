import { DEFAULT_UI } from "../services/ui.js";
import { idleEventLoop } from "../../test/event-loop-delay.js";
import { createOpsUsage } from "../services/ops-usage.js";
import { createOpsChain } from "../services/ops-chain.js";
import { createOpsJobs } from "../services/ops-jobs.js";
import { createConnections } from "../services/connections.js";
import { createServiceAccountKeys } from "../services/service-account-keys.js";
import { createAdminActions } from "../services/admin-action.js";
import { createOpsAction } from "../services/ops-action.js";
import { createOpsBudgets } from "../services/ops-budgets.js";
import { createOpsMetrics } from "../services/ops-metrics.js";
import { createOpsWork } from "../services/ops-work.js";
import { createOpsQueries } from "../services/ops-queries.js";
import { createOpsHealth } from "../services/ops-health.js";
import { createMonitoringClient } from "../ops/monitoring-client.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { seedCatalog, type Fixture } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  BASE,
  build,
  from,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { loadReportCatalog } from "../access/report-catalog.js";
import { createApp } from "../app.js";
import { createAuditLog, type AuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { logger } from "../../test/log-sink.js";
import { createCatalogService } from "../services/catalog.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { createQueryService } from "../services/query.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createReportService } from "../services/reports.js";
import { createSearchService } from "../services/search.js";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";

const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "monitoring-key-"));
const api = deadlinedPool(roleUrl("api_rw"));
const auditPool = deadlinedPool(roleUrl("audit_writer"));
const migrator = deadlinedPool(roleUrl("migrator"));
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const limiter = createRateLimiter(api, { limit: 1000, windowSeconds: 86400 });
let fixture: Fixture;
let account: Awaited<ReturnType<typeof withApiKeys>>;
let app: ReturnType<typeof createApp>;
let headers: Record<string, Record<string, string>>;
let anfra: AnfraFixture | undefined;
let engine: SemanticEngine;
const SALES = "explore { measures { total_net_sales_excl_vat } }";

beforeAll(async () => {
  anfra = await warmAnfraFixture();
  engine = anfra.engine;
  account = await withApiKeys({ roles: ["ops_reader"] });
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
  mkdirSync(join(root, "catalog"), { recursive: true });
  mkdirSync(join(root, "semantic/apps/folder"), { recursive: true });
  writeFileSync(
    join(root, "semantic/apps/folder/sales.html"),
    "<script>alert('project HTML')</script>",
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
  app = appWith(audit);
});

function appWith(audit: AuditLog, issued = account) {
  const reports = loadReportCatalog(root);
  const common = { authorizer, audit, catalog: fixture.datasetCatalog };
  return createApp({
    pool: api,
    auth: issued.built.auth,
    opsJobs: createOpsJobs({
      pool: api,
      act: createOpsAction({ authorizer, audit, limiter }),
      authorizer,
      catalog: fixture.datasetCatalog,
      gitSha: "a".repeat(40),
    }),
    connections: createConnections({
      pool: api,
      access: issued.built.access,
      act: createAdminActions({
        baseUrl: issued.built.auth.baseUrl,
        authorizer,
        audit,
      }),
    }),
    serviceAccountKeys: createServiceAccountKeys({
      baseUrl: issued.built.auth.baseUrl,
      pool: api,
      access: issued.built.access,
      authorizer,
      audit,
    }),
    apiKeys: apiKeyRuntime(api),
    gitSha: "910b92c",
    logger,
    catalog: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      ...common,
      pool: fixture.pool,
    }),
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
    reports: createReportService({
      ui: DEFAULT_UI,
      ...common,
      pool: api,
      reports,
      projectRoot: root,
    }),
    queries: createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      authorizer,
      audit,
      limiter,
      engine,
      catalog: loadDatasetCatalog(root),
      publicBaseUrl: new URL(BASE),
    }),
  });
}

afterEach(() => fixture.remove());

afterAll(async () => {
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
  anfra?.close();
  rmSync(root, { recursive: true, force: true });
});

it.each(["ops_reader", "monitoring"])(
  "keeps an issued %s key out of every data route",
  async (role) => {
    const issued = await withApiKeys({ roles: [role] });
    app = appWith(audit, issued);
    const key = { authorization: `Bearer ${(await issued.make()).key}` };
    const paths = [
      `/metrics/${fixture.ask.netSales}`,
      `/datasets/${fixture.sales}`,
      `/terms/${fixture.id.channel}`,
      `/lineage/${fixture.id.netSales}?direction=up&level=column`,
      "/reports/folder/sales.html/definition",
      "/reports/folder/sales.html",
      "/query-results/missing",
      "/query-results/missing.csv",
    ];
    for (const path of paths) {
      const response = await from(app, `/api/v1${path}`, { headers: key });
      expect(response.status, path).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    for (const path of [
      `/search?q=${fixture.id.netSales}&kinds=metric`,
      "/reports",
    ]) {
      const response = await from(app, `/api/v1${path}`, { headers: key });
      expect(response.status).toBe(200);
      const result: unknown = await response.json();
      const items = Array.isArray(result)
        ? result
        : z.object({ anchors: z.array(z.unknown()) }).parse(result).anchors;
      expect(items).toEqual([]);
    }
    const query = (credential: Record<string, string>) =>
      from(app, "/api/v1/query", {
        method: "POST",
        headers: { ...credential, "content-type": "application/json" },
        body: JSON.stringify({
          dataset: "ecommerce_sales",
          aql: SALES,
          limit: 2,
        }),
      });
    expect((await query(key)).status).toBe(404);
    expect(
      (
        await from(
          app,
          "/api/v1/ops/requests/00000000-0000-4000-8000-000000000001",
          { headers: key },
        )
      ).status,
    ).toBe(role === "monitoring" ? 403 : 404);
    for (const [job, body] of Object.entries({
      ops_explain: { target: fixture.ask.netSales },
      ops_disk: {},
      bench: { scale: 1 },
      rollback: {},
      restore_test: { backup_id: "00000000-0000-4000-8000-000000000001" },
    })) {
      expect(
        (
          await from(app, `/api/v1/ops/jobs/${job}`, {
            method: "POST",
            headers: { ...key, "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).status,
        job,
      ).toBe(403);
    }
    expect(
      (await from(app, "/api/v1/admin/connections", { headers: key })).status,
    ).toBe(403);
    expect(
      (
        await from(
          app,
          `/api/v1/admin/service-accounts/${issued.name}/api-keys`,
          {
            method: "POST",
            headers: { ...key, "content-type": "application/json" },
            body: "{}",
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await from(app, "/api/mcp", {
          method: "POST",
          headers: {
            ...key,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).status,
    ).toBe(401);

    const viewer = headers.viewer;
    if (viewer === undefined) throw new Error("missing viewer control");
    const result = await query(viewer);
    expect(result.status).toBe(200);
    const stored = z
      .object({ result_id: z.string() })
      .parse(await result.json());
    for (const suffix of ["", ".csv"]) {
      const response = await from(
        app,
        `/api/v1/query-results/${stored.result_id}${suffix}`,
        { headers: key },
      );
      expect(response.status).toBe(404);
      await response.text();
    }
  },
  60_000,
);

it("allows a real monitoring role key only the metrics scrape among ops routes", async () => {
  const monitoring = await withApiKeys({ roles: ["monitoring"] });
  const key = { authorization: `Bearer ${(await monitoring.make()).key}` };
  const act = createOpsAction({ authorizer, audit, limiter });
  const gitSha = "a".repeat(40);
  const budgets = createOpsBudgets({
    pool: api,
    act,
    budgets: { entries: [] },
    gitSha,
  });
  const guarded = createApp({
    pool: api,
    auth: monitoring.built.auth,
    apiKeys: apiKeyRuntime(api),
    logger,
    gitSha,
    opsChain: createOpsChain({
      pool: api,
      readPool: api,
      act,
      authorizer,
      declared: { alertRules: 0, syncs: 0 },
    }),
    opsJobs: createOpsJobs({
      pool: api,
      act,
      authorizer,
      catalog: fixture.datasetCatalog,
      gitSha,
    }),
    opsMetrics: createOpsMetrics({
      eventLoop: idleEventLoop,
      pool: api,
      act,
      budgets,
      access: monitoring.built.access,
    }),
    opsUsage: createOpsUsage({
      pool: api,
      act,
      monitoring: createMonitoringClient(null),
      budgets: { entries: [] },
      health: createOpsHealth({
        externalCheckUrl: null,
        pool: api,
        act,
        gitSha,
        budgets,
        engine,
        monitoring: createMonitoringClient(null),
        projectRoot: root,
      }),
    }),
    opsReads: {
      work: createOpsWork({
        pool: api,
        act,
        gitSha,
        authorizer,
        catalog: fixture.datasetCatalog,
      }),
      queries: createOpsQueries({
        pool: api,
        act,
        authorizer,
        audit,
        catalog: fixture.datasetCatalog,
        gitSha,
      }),
      budgets,
      health: createOpsHealth({
        externalCheckUrl: null,
        pool: api,
        act,
        gitSha,
        budgets,
        engine,
        monitoring: createMonitoringClient(null),
        projectRoot: root,
      }),
    },
  });
  expect(
    (await from(guarded, "/api/v1/ops/metrics", { headers: key })).status,
  ).toBe(200);
  expect(
    [
      ...new Set(
        guarded.routes
          .filter((route) => route.path.startsWith("/api/v1/ops/"))
          .map((route) => `${route.method} ${route.path}`),
      ),
    ].sort(),
  ).toEqual([
    "GET /api/v1/ops/chain",
    "GET /api/v1/ops/check",
    "GET /api/v1/ops/diff/:sha",
    "GET /api/v1/ops/disk/:request_id",
    "GET /api/v1/ops/doctor",
    "GET /api/v1/ops/metrics",
    "GET /api/v1/ops/queries",
    "GET /api/v1/ops/requests/:id",
    "GET /api/v1/ops/rollback/current",
    "GET /api/v1/ops/runs/:id",
    "GET /api/v1/ops/top",
    "GET /api/v1/ops/usage",
    "GET /api/v1/ops/whoami",
    "POST /api/v1/ops/chain",
    "POST /api/v1/ops/jobs/:job",
  ]);

  for (const path of [
    "/chain",
    "/rollback/current",
    "/usage",
    "/requests/00000000-0000-4000-8000-000000000001",
    "/top",
    "/rollback/current",
    "/runs/00000000-0000-4000-8000-000000000001",
    "/queries",
    `/diff/${gitSha}`,
    "/doctor",
    "/whoami",
    "/check",
    "/disk/00000000-0000-4000-8000-000000000001",
  ]) {
    expect(
      (await from(guarded, `/api/v1/ops${path}`, { headers: key })).status,
      path,
    ).toBe(403);
  }
  for (const path of ["/chain", "/jobs/ops_disk"])
    expect(
      (
        await from(guarded, `/api/v1/ops${path}`, {
          method: "POST",
          headers: { ...key, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
      path,
    ).toBe(403);
});
