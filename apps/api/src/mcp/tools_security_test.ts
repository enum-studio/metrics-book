import { clockDays } from "../services/clock-days.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import { DEFAULT_UI } from "../services/ui.js";
import { DEFAULT_NUMBER_BRAND, sentence } from "@metrics-book/charts";
import type { CatalogRecordType, PageCatalog } from "../access/page-catalog.js";
import { maskCell, maskingKey, tagPolicy } from "../services/masking.js";
import { createPageService } from "../services/pages.js";
import { createPageExports } from "../services/page-exports.js";
import { createPageMarkdown } from "../services/page-markdown.js";
import { createRecordService } from "../services/records.js";
import { createRecordStore } from "../services/record-store.js";
import { createAlertService } from "../services/alerts.js";
import { createQueryEvidence } from "../services/query-evidence.js";
import { createHash, randomUUID } from "node:crypto";
import { createAdminActions } from "../services/admin-action.js";
import { createAlertEditors } from "../services/alert-editors.js";
import { createAuditRead } from "../services/audit-read.js";
import { createConnections } from "../services/connections.js";
import { createModelPreviews } from "../services/model-previews.js";
import { createModelProfiles } from "../services/model-profiles.js";
import { createPreferences } from "../services/preferences.js";
import { createQualityService } from "../services/quality.js";
import { createTeamAlerts } from "../services/team-alerts.js";
import { createMyMetrics } from "../services/my-metrics.js";
import { createGoalsService } from "../services/goals.js";
import { createMetricOwnerReader } from "../services/metric-owners.js";
import { goalsAnswer } from "../services/goals-shapes.js";
import { createMetricValuesService } from "../services/metric-values.js";
import { createNotifications } from "../services/alert-checks.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { parse as parseYaml } from "yaml";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { seedCatalog, type Fixture } from "../../test/catalog-fixture.js";
import { seedTemplateCatalog } from "../../test/template-catalog.js";
import {
  tagWithheld,
  unaccompanied,
  walkRoutes,
  withheld,
} from "../../test/assistant-ceiling.js";
import { countingCerbos } from "../../test/cerbos-counting-proxy.js";
import { cerbosUrl, roleUrl, superuserUrl } from "../../test/database.js";
import { policiesBefore } from "../../test/policies-before.js";
import {
  API,
  approve,
  auth,
  BASE,
  connect,
  declareApp,
  mcp,
  redeem,
  register,
  send,
  signIn,
  type Connection,
} from "../../test/mcp-harness.js";
import { createAuthorizer } from "../access/authorize.js";
import { CLI_CLIENT_ID } from "../auth/client-ids.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { loadReportCatalog } from "../access/report-catalog.js";
import { type AppDeps, createApp } from "../app.js";
import { createAuditLog, type AuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import type { ToolServices } from "./result.js";
import { createCatalogService } from "../services/catalog.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { createQueryService } from "../services/query.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createReportService } from "../services/reports.js";
import { createSearchService } from "../services/search.js";
import { seedMetricLinks } from "../../test/catalog-fixture.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "mcp-tools-"));
const api = deadlinedPool(roleUrl("api_rw"));
const auditPool = deadlinedPool(roleUrl("audit_writer"));
const migrator = deadlinedPool(roleUrl("migrator"));
const audit = createAuditLog(auditPool, api);
const shipped = createAuthorizer(cerbosUrl());
// What every service below asks. A test about the ceiling on assistants sets one
// over other policies, or one that records, and builds the app again.
let authorizer = shipped;
// The ceiling of a project that keeps one thing each from people's assistants.
const ceilings = policiesBefore({
  dataset: {
    "assistant.yaml": withheld(
      'R.attr.kind == "dataset" && "domain:sales" in R.attr.tags',
    ),
  },
  page: {
    "assistant.yaml": withheld(
      'R.attr.kind == "page" && R.attr.name.endsWith("/sales")',
    ),
  },
  report: {
    "assistant.yaml": withheld(
      'R.attr.kind == "report" && R.attr.name.endsWith("/sales.html")',
    ),
  },
  tag: { "assistant.yaml": tagWithheld("pii") },
});
const limiter = createRateLimiter(api, { limit: 1000, windowSeconds: 86400 });
const logs: string[] = [];
const identities = new Map<string, Connection>();
/** A page's answers, as mb build writes them. */
const aboutOf = (name: string) => [
  [
    {
      section: "question",
      name: "Question",
      origin: "core" as const,
      text: `What of ${name}?`,
    },
    {
      section: "decision",
      name: "Decision",
      origin: "core" as const,
      text: `${name} decides.`,
    },
  ],
  // A section the project added stands in a row of its own, and asks nothing.
  [
    {
      section: "agenda_item",
      name: "Agenda item",
      origin: "project" as const,
      text: "Monday meeting",
    },
  ],
];
const ROLES = [
  "viewer",
  "sales_viewer",
  "finance_viewer",
  "admin",
  "unassigned",
  "ops_reader",
  "none",
];
const TOOLS = [
  "search",
  "get_metric",
  "get_metric_rows",
  "draft_alert_rule",
  "get_dataset",
  "get_term",
  "trace_lineage",
  "query",
  "get_query_page",
  "list_reports",
  "get_report",
  "get_page",
  "my_metrics",
  "get_goals",
  "list_labels",
  "get_label",
  "list_policy_tags",
  "get_policy_tag",
];
const SALES = "explore { measures { total_net_sales_excl_vat } }";
const PROFIT = "explore { measures { total_cost_of_goods_sold_excl_vat } }";
let fixture: Fixture;
let anfra: AnfraFixture | undefined;
let app: ReturnType<typeof createApp>;
let services: ToolServices;
// A pivot page over the pii-tagged customer, and the policy that masks it,
// are added to the app while a test sets this.
let maskedPivot = false;
const ORDERS = "fct_orders_base__orders";
const CUSTOMER = `${ORDERS}.customer_id`;
const PII = tagPolicy(
  "pii",
  "Identifies or contacts a single person, alone or with other columns.",
  { mask: "sha256", aggregates: "count_only" },
);

it.each(["viewer", "sales_viewer", "finance_viewer", "admin", "unassigned"])(
  "get_goals omits unreadable metrics for %s before querying",
  async (role) => {
    const visible = "ecommerce_sales.total_net_sales_excl_vat";
    const hidden = "ecommerce_profit.total_cost_of_goods_sold_excl_vat";
    // Committed, not in fixture.db's open transaction: the owner reader runs
    // on the API role's own pool, as in production, and must see these rows.
    await migrator.query(
      `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
    values('metric:' || $1,'metric','semantic','total_net_sales_excl_vat','ecommerce_sales','{ecommerce_sales}',$3::jsonb),
    ('metric:' || $2,'metric','semantic','total_cost_of_goods_sold_excl_vat','ecommerce_profit','{ecommerce_profit}',$3::jsonb)`,
      [
        visible,
        hidden,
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
        "insert into metric_owner(metric_key,email,assigned_by) values($1,'visible-owner@example.com','test'),($2,'hidden-owner@example.com','test') on conflict (metric_key) do update set email=excluded.email",
        [visible, hidden],
      );
      await migrator.query(
        "insert into person_title(email,title,set_by) values('visible-owner@example.com','Head of sales','test'),('hidden-owner@example.com','Head of finance','test')",
      );
      if (["viewer", "sales_viewer", "unassigned"].includes(role)) {
        const refused = await call(role, "get_goals", {
          year: 2026,
          period: "2026-Q4",
          split: [`${hidden}:country`],
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused)).toContain("goals.split_not_offered");
      }
      const result = await call(role, "get_goals", {
        year: 2026,
        period: "2026-Q4",
      });
      expect(result.isError).toBeUndefined();
      const answer = goalsAnswer.parse(result.structuredContent);
      const count = role === "admin" ? 2 : role === "unassigned" ? 0 : 1;
      expect(answer.summary.goals).toBe(count);
      expect(answer.left_out).toBe(2 - count);
      if (["viewer", "sales_viewer", "unassigned"].includes(role))
        expect(JSON.stringify(result)).not.toContain(hidden);
      // The owners service refuses MCP's channel, so the plain owner read must
      // carry the visible owner, by name and title only: MCP gets no addresses.
      if (["viewer", "sales_viewer"].includes(role))
        expect(answer.tree[0]?.metric.owner).toEqual({
          name: null,
          title: "Head of sales",
        });
      if (role !== "admin")
        expect(JSON.stringify(result)).not.toContain(
          "hidden-owner@example.com",
        );
      // finance_viewer may read the profit metric, and so its owner's title.
      if (["viewer", "sales_viewer", "unassigned"].includes(role))
        expect(JSON.stringify(result)).not.toContain("Head of finance");
      expect(JSON.stringify(result)).not.toContain("owner@example.com");
      const owners = (nodes: typeof answer.tree): unknown[] =>
        nodes.flatMap((node) => [node.metric.owner, ...owners(node.children)]);
      expect(
        JSON.stringify(owners([...answer.tree, ...answer.guardrails])),
      ).not.toContain("@");
      if (role === "viewer") {
        expect(answer.tree[0]?.metric.key).toBe(visible);
        expect(answer.tree[0]?.so_far).not.toBeNull();
        expect(answer.plans[0]?.root).toBeNull();
      }
    } finally {
      await migrator.query(
        "delete from metric_owner where metric_key=any($1::text[])",
        [[visible, hidden]],
      );
      await migrator.query(
        "delete from person_title where email=any($1::text[])",
        [["visible-owner@example.com", "hidden-owner@example.com"]],
      );
      await migrator.query(
        "delete from catalog_node where id=any($1::text[])",
        [[`metric:${visible}`, `metric:${hidden}`]],
      );
    }
  },
);

beforeAll(async () => {
  anfra = await warmAnfraFixture();
  for (const role of ROLES) {
    const signedIn = await signIn(role === "none" ? [] : [role]);
    identities.set(
      role,
      await connect(undefined, { signedIn, client: await register() }),
    );
  }
}, 180_000);

beforeEach(async () => {
  logs.length = 0;
  fixture = await seedCatalog(migrator);
  await fixture.db.query(
    "insert into catalog_label (name, description, applies_when, color) values ($1, 'Work.', 'Label work.', null)",
    [labelName()],
  );
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs, datasets)
     values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'Test tag.',
             jsonb_build_object('name', $1::text, 'description', 'Test tag.',
               'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
               'mask', 'sha256', 'aggregates', 'count_only'), '{}')`,
    [tagName()],
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"term\":true}'::jsonb where id = $1",
    [fixture.id.financeDimension],
  );
  mkdirSync(join(root, "catalog"), { recursive: true });
  writeFileSync(
    join(root, "catalog/reports.json"),
    JSON.stringify({
      reports: [
        {
          path: `${fixture.prefix}/sales.html`,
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
          metrics: [fixture.ask.netSales],
        },
        {
          path: `${fixture.prefix}/finance.html`,
          label: "Finance",
          description: "Finance report.",
          icon: null,
          tags: [],
          endorsed: false,
          og_image: null,
          audience: ["finance_viewer"],
          owner: "test",
          template: null,
          datasets: [fixture.finance],
          metrics: [fixture.ask.margin],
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

function appWith(
  log: AuditLog,
  contentAuthorizer = authorizer,
  recordService?: AppDeps["recordService"],
  queryPool = api,
  more: Partial<AppDeps> = {},
) {
  if (anfra === undefined) throw new Error("anfra has not started");
  const reports = loadReportCatalog(root);
  const common = { authorizer, audit: log, catalog: fixture.datasetCatalog };
  const reportService = createReportService({
    ui: DEFAULT_UI,
    pool: fixture.pool,
    ...common,
    authorizer: contentAuthorizer,
    reports,
    projectRoot: root,
  });
  const application = {
    pool: api,
    auth,
    gitSha: "062ae2f",
    logger: createLogger("info", (line) => logs.push(line)),
  };
  services = {
    catalog: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      ...common,
      pool: fixture.pool,
      reports: reportService,
    }),
    search: createSearchService({
      ...common,
      pool: { ...fixture.pool, query: api.query.bind(api) },
      limiter,
      embedder: null,
      reports: reportService,
    }),
    reports: reportService,
    queries: createQueryService({
      ui: DEFAULT_UI,
      pool: queryPool,
      evidence: createQueryEvidence(migrator, fixture.gitSha),
      results: createQueryResultStore(api),
      authorizer,
      audit: log,
      limiter,
      engine: anfra.engine,
      catalog: loadDatasetCatalog(root),
      publicBaseUrl: new URL(BASE),
      ...(maskedPivot && {
        maskingKey: maskingKey("2d".repeat(32)),
        tagPolicies: () => Promise.resolve(new Map([[PII.tag, PII]])),
      }),
    }),
  };
  const datasets = loadDatasetCatalog(root);
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    ...common,
    catalog: datasets,
    pool: fixture.pool,
    reports: reportService,
  });
  const pages: PageCatalog = {
    shell: {
      groups: [
        {
          name: "Pages",
          pages: ["sales", "finance"].map(
            (name) => `${fixture.prefix}/${name}`,
          ),
        },
      ],
      filters: [],
      exports: ["markdown"],
      csv: true,
    },
    // Finance's sub page is everyone's; only its parent hides it.
    pages: ["sales", "finance", "finance/by-market"].map((name) => ({
      path: `${fixture.prefix}/${name}`,
      title: name,
      subtitle: "",
      parent: name === "finance/by-market" ? `${fixture.prefix}/finance` : null,
      subpages:
        name === "finance" ? [`${fixture.prefix}/finance/by-market`] : [],
      tab: name,
      kind: "guide",
      layout_definition: STANDARD_LAYOUT,
      parameter: null,
      dimension: null,
      audience:
        name === "finance/by-market"
          ? "everyone"
          : name === "finance"
            ? ["finance_viewer"]
            : ["viewer", "sales_viewer"],
      filters: [],
      exports: ["markdown"],
      csv: true,
      sections: [{ blocks: [{ prose: { text: "Page documentation." } }] }],
      // The sub page has no answers of its own: mb build gives it its parent's.
      about: aboutOf(name.split("/")[0] ?? name),
    })),
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
  };
  if (maskedPivot)
    pages.pages.push({
      path: "sales/pivot",
      title: "Pivot",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Pivot",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      parameter: null,
      dimension: null,
      audience: "everyone",
      filters: [],
      exports: ["markdown"],
      csv: true,
      sections: [
        {
          blocks: [
            {
              pivot: {
                rows: CUSTOMER,
                columns: `${ORDERS}.channel`,
                metrics: [
                  {
                    dataset: "ecommerce_sales",
                    metric: "total_net_sales_excl_vat",
                  },
                ],
                dataset: "ecommerce_sales",
                totals: true,
              },
            },
          ],
        },
      ],
    });
  const pageService = createPageService({
    ...common,
    authorizer: contentAuthorizer,
    pool: api,
    pages,
    // The pivot's dataset is the project's, not the fixture's, and it reads
    // the weeks the sample data holds.
    ...(maskedPivot && {
      catalog: datasets,
      days: clockDays(() => new Date("2026-10-20T12:00:00Z")),
    }),
    catalogService: maskedPivot ? catalog : services.catalog,
  });
  services.pageExports = createPageExports({
    ui: DEFAULT_UI,
    gitSha: fixture.gitSha,
    // The pivot reads the weeks the sample data holds.
    ...(maskedPivot && { now: () => new Date("2026-10-20T12:00:00Z") }),
    pageService,
    datasets: maskedPivot ? datasets : fixture.datasetCatalog,
    authorizer,
    audit: log,
    pageMarkdown: createPageMarkdown({
      ui: DEFAULT_UI,
      brand: DEFAULT_NUMBER_BRAND,
      ...(maskedPivot && { now: () => new Date("2026-10-20T12:00:00Z") }),
      queries: services.queries,
      catalog: maskedPivot ? catalog : services.catalog,
      records: createRecordService({
        ...common,
        pool: api,
        recordTypes: [],
        store: createRecordStore(api, authorizer, pages),
      }),
      alerts: createAlertService({
        pool: api,
        gitSha: fixture.gitSha,
        rules: [],
        queries: services.queries,
        catalog: services.catalog,
        datasets: fixture.datasetCatalog,
        authorizer,
        audit: log,
      }),
    }),
  });
  const personalPages: PageCatalog = {
    shell: {
      groups: [],
      filters: [{ name: "compare", kind: "compare", default: "prior_period" }],
      exports: [],
      csv: false,
    },
    pages: ["everyone", "finance_viewer"].map((audience) => ({
      path: `sales/${audience}`,
      title: "Sales",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Sales",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      parameter: null,
      dimension: null,
      filters: [],
      exports: [],
      csv: false,
      audience: audience === "everyone" ? "everyone" : [audience],
      sections: [
        {
          blocks: [
            {
              kpi_tiles: {
                metrics: [
                  {
                    dataset: "ecommerce_sales",
                    metric: "total_net_sales_excl_vat",
                  },
                ],
              },
            },
          ],
        },
      ],
    })),
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
  };
  services.myMetrics = createMyMetrics({
    pool: fixture.db,
    authorizer,
    datasets,
    audit: log,
    catalog,
    values: createMetricValuesService({
      catalog,
      queries: services.queries,
      publicBaseUrl: new URL(BASE),
    }),
    alerts: createAlertService({
      pool: api,
      gitSha: fixture.gitSha,
      rules: personalPages.alert_rules,
      queries: services.queries,
      catalog,
      datasets,
      authorizer,
      audit: log,
    }),
    notifications: createNotifications(api, {
      ui: DEFAULT_UI,
      gitSha: fixture.gitSha,
      authorizer,
      datasets,
      audit: log,
    }),
    records: createRecordService({
      pool: api,
      authorizer,
      catalog: datasets,
      audit: log,
      recordTypes: [],
      store: createRecordStore(api, authorizer, personalPages),
    }),
    pages: personalPages,
    pageService: createPageService({
      pool: api,
      pages: personalPages,
      authorizer,
      catalog: datasets,
      catalogService: catalog,
      audit: log,
    }),
  });
  personalPages.goals = [
    {
      year: 2026,
      team: null,
      title: "Plan",
      objective: "Grow",
      root: "ecommerce_profit.total_cost_of_goods_sold_excl_vat",
      file: "goals/2026.yml",
      tree: {
        metric: "ecommerce_profit.total_cost_of_goods_sold_excl_vat",
        direction: "lower_is_better",
        target: { kind: "vs_last_year", value: "0.1" },
        children: [
          {
            metric: "ecommerce_sales.total_net_sales_excl_vat",
            direction: "higher_is_better",
            target: { kind: "vs_last_year", value: "0.1" },
            children: [],
          },
        ],
      },
      guardrails: [],
      status: {
        at_risk: "0.98",
        off_track: "0.93",
        band: { on_track: "0.03", at_risk: "0.08" },
      },
    },
  ];
  services.goals = createGoalsService({
    pages: personalPages,
    catalog,
    datasets,
    authorizer,
    audit: log,
    queries: services.queries,
    limiter,
    records: createRecordService({
      pool: api,
      authorizer,
      catalog: datasets,
      audit: log,
      recordTypes: [],
      store: createRecordStore(api, authorizer, personalPages),
    }),
    owners: createMetricOwnerReader({ pool: api }),
    now: () => new Date("2026-10-20T12:00:00Z"),
  });
  return createApp({
    ...application,
    ...services,
    pageService,
    recordService,
    queryLimiter: limiter,
    ...more,
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await fixture.remove();
});
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where client_id = any($1::text[])",
    [[...identities.values()].map((identity) => identity.client)],
  );
  await migrator.query(
    "delete from query_rate where principal_id = any($1::text[])",
    [[...identities.values()].map((identity) => identity.claims.sub)],
  );
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
  anfra?.close();
  rmSync(root, { recursive: true, force: true });
});

function identity(role: string) {
  const found = identities.get(role);
  if (found === undefined) throw new Error(`missing identity ${role}`);
  return found;
}

it("enforces the same assigned rows through its REST session, MCP token and declared app token after reassignment", async () => {
  const dataset = "ecommerce_sales";
  const field = "fct_orders_base__orders.shipping_country_code";
  const digest = fixtureSemanticDigest();
  const row_rules = [
    {
      field,
      attribute: "markets",
      table: "marts.fct_orders_base__orders",
      column: "shipping_country_code",
    },
  ];
  writeProjectCatalog(root, {
    semantic_source_digest: digest,
    datasets: [
      {
        name: dataset,
        tags: ["domain:sales"],
        template: null,
        row_rules,
        row_joins: [],
      },
    ],
  });
  const user = identity("viewer");
  const input = {
    dataset,
    aql: `explore { dimensions { country: ${field} } }`,
  };
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,attrs,dataset,datasets) values($1,'dataset','semantic',$2,$3,$2,array[$2::text])",
    [
      `dataset:${dataset}`,
      dataset,
      JSON.stringify({ row_scoped: true, semantic_source_digest: digest }),
    ],
  );
  app = appWith(audit);
  // The person's token for an app the project declares (access/apps.yml).
  const portal = await declareApp();
  const granted = await approve(
    portal.client,
    user.cookie,
    "metrics:read",
    API,
  );
  const exchanged = await redeem(
    portal.client,
    granted.code,
    granted.verifier,
    API,
  );
  expect(exchanged.status).toBe(200);
  const appToken = z
    .object({ access_token: z.string() })
    .parse(await exchanged.json()).access_token;
  try {
    for (const assigned of ["DK", "SE"]) {
      const updated = await migrator.query(
        "update access_assignment set attributes=$1::jsonb where lower(email)=lower($2)",
        [JSON.stringify({ markets: [assigned] }), user.email],
      );
      expect(updated.rowCount).toBeGreaterThan(0);
      const rest = await send(
        "/api/v1/query",
        {
          method: "POST",
          headers: {
            cookie: user.cookie,
            origin: BASE,
            "content-type": "application/json",
          },
          body: JSON.stringify(input),
        },
        undefined,
        app,
      );
      expect(rest.status).toBe(200);
      expect(storedPage.parse(await rest.json()).result.records).toEqual([
        [assigned],
      ]);
      const fromApp = await send(
        "/api/v1/query",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${appToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(input),
        },
        undefined,
        app,
      );
      expect(fromApp.status).toBe(200);
      expect(storedPage.parse(await fromApp.json()).result.records).toEqual([
        [assigned],
      ]);
      const mcpResult = await call("viewer", "query", input);
      expect(mcpResult.isError).not.toBe(true);
      expect(
        storedPage.parse(mcpResult.structuredContent).result.records,
      ).toEqual([[assigned]]);
    }
  } finally {
    await migrator.query(
      "update access_assignment set attributes='{}' where lower(email)=lower($1)",
      [user.email],
    );
    await migrator.query("delete from catalog_node where id=$1", [
      `dataset:${dataset}`,
    ]);
  }
});
it.each(["viewer", "finance_viewer"])(
  "redacts report descriptions and answers through REST and MCP for %s",
  async (role) => {
    const reports = new Map(loadReportCatalog(root));
    const path = `${fixture.prefix}/sales.html`;
    const report = reports.get(path);
    if (!report) throw new Error("Missing sales report");
    const key = fixture.id.margin.slice(fixture.id.margin.lastIndexOf(".") + 1);
    const description = `Compares ${key} with net sales. It also reads ${fixture.id.margin} and ${fixture.ask.margin}.`;
    reports.set(path, {
      ...report,
      description,
      owner: "sam@example.com",
      audience: ["viewer", "finance_viewer"],
      datasets: [fixture.sales, fixture.finance],
      metrics: [fixture.ask.netSales, fixture.ask.margin],
    });
    writeFileSync(
      join(root, "catalog/reports.json"),
      JSON.stringify({ reports: [...reports.values()] }),
    );
    app = appWith(audit);
    const shape = z.object({
      path: z.string(),
      description: z.string(),
      answers: z.string(),
      metrics: z.array(z.string()),
      owner: z.string().optional(),
    });
    const detail = await send(
      `/api/v1/reports/${path}`,
      { headers: { cookie: identity(role).cookie } },
      undefined,
      app,
    );
    const list = await send(
      "/api/v1/reports",
      { headers: { cookie: identity(role).cookie } },
      undefined,
      app,
    );
    expect(detail.status).toBe(200);
    expect(list.status).toBe(200);
    const answers = [
      shape.parse(await detail.json()),
      z
        .array(shape)
        .parse(await list.json())
        .find((item) => item.path === path),
      shape.parse((await call(role, "get_report", { path })).structuredContent),
      z
        .array(shape)
        .parse((await call(role, "list_reports")).structuredContent.reports)
        .find((item) => item.path === path),
    ];
    // The reader's own session is told the owner's address, a connector not.
    expect(answers.map((answer) => answer?.owner)).toEqual([
      "sam@example.com",
      "sam@example.com",
      undefined,
      undefined,
    ]);
    for (const answer of answers) {
      expect(answer).toBeDefined();
      expect(answer?.description).toBe(
        role === "viewer"
          ? "Compares another metric with net sales. It also reads another metric and another metric."
          : description,
      );
      expect(answer?.answers).toBe(
        role === "viewer"
          ? "Compares another metric with net sales."
          : `Compares ${key} with net sales.`,
      );
      expect(answer?.metrics.includes(fixture.ask.margin)).toBe(
        role === "finance_viewer",
      );
    }
  },
);
it("get_metric carries the newest notes on the metric, read under the caller's own rights", async () => {
  const asked: unknown[] = [];
  const note = {
    id: "00000000-0000-4000-8000-000000000003",
    key: null,
    fields: { text: "Tax change moved the total" },
    author: "person",
    version: 1,
    hidden: false,
    metric: fixture.id.netSales.split(".").at(-1) ?? "",
    from: "2022-01-01",
    to: "2022-12-31",
    attach_grain: null,
    narrow: { country: "AE" },
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
  };
  const recordService = {
    metricNotes: (_principal: unknown, metric: string, window: object) => {
      asked.push({ metric, ...window });
      return Promise.resolve({ annotations: [note], annotations_truncated: 4 });
    },
  } as unknown as AppDeps["recordService"];
  let result;
  try {
    app = appWith(audit, authorizer, recordService);
    result = await call("sales_viewer", "get_metric", {
      name: fixture.id.netSales,
    });
  } finally {
    app = appWith(audit);
  }
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    annotations: [note],
    annotations_truncated: 4,
  });
  expect(asked).toEqual([
    {
      metric: fixture.id.netSales.split(".").at(-1),
      from: "0001-01-01",
      to: "9999-12-31",
    },
  ]);
});

// Spec 2026-11-28 decision 5: get_metric's notes mask a tagged narrow per
// caller, as a query masks the dimension, and audit what they masked.
it("get_metric masks a note's tagged narrow for a caller without the tag, shows it to one who may unmask it, and keeps a denied note", async () => {
  const metric = fixture.id.netSales.split(".").at(-1) ?? "";
  const dimension = fixture.id.customerKey.slice("dimension:".length);
  const narrowKey = maskingKey("6c".repeat(32));
  const policy = (mask: "sha256" | "deny") =>
    fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'Identifies a person.',
         jsonb_build_object('name', 'pii', 'description', 'Identifies a person.',
           'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
           'not_examples', '[]'::jsonb, 'owner', null, 'mask', $1::text,
           'aggregates', case when $1 = 'deny' then 'deny' else 'count_only' end))
       on conflict (id) do update set attrs = excluded.attrs`,
      [mask],
    );
  // Seeded in the fixture's session, so it goes when the fixture does.
  await fixture.db.query(
    `update catalog_node set attrs = attrs || '{"policy_tags":["pii"]}'::jsonb where id = $1`,
    [fixture.id.customerKey],
  );
  await policy("sha256");
  const notes: CatalogRecordType = {
    name: "annotation",
    attach: {
      metrics: [{ metric, dataset: fixture.sales }],
      date: "range",
      narrow_by: [dimension],
    },
    fields: [{ name: "text", type: "text", max: 280 }],
    edit: "role",
  };
  // Records are insert only: the note stays, on this fixture's own metric.
  await migrator.query(
    "insert into record_type(name,attach,fields,edit,deployed_at) values($1,$2,$3,$4,now()) on conflict(name) do update set attach=excluded.attach",
    [
      notes.name,
      JSON.stringify(notes.attach),
      JSON.stringify(notes.fields),
      notes.edit,
    ],
  );
  const real = "customer-4711";
  const id = randomUUID();
  await migrator.query(
    `insert into record(id,type,attach_metric,attach_from,attach_to,narrow,created_by,created_by_kind)
     values($1,'annotation',$2,'2026-03-10','2026-03-12',$3,'fixture','person')`,
    [id, metric, JSON.stringify({ [dimension]: real })],
  );
  await migrator.query(
    `insert into record_version(record_id,version,fields,author) values($1,1,'{"text":"One customer"}','fixture')`,
    [id],
  );
  onTestFinished(() => {
    app = appWith(audit);
  });
  app = appWith(
    audit,
    authorizer,
    createRecordService({
      // The fixture's session holds the metric and the tagged dimension;
      // narrow masking's snapshot is a savepoint inside it.
      pool: { query: fixture.db.query.bind(fixture.db), ...fixture.pool },
      authorizer,
      catalog: fixture.datasetCatalog,
      audit,
      recordTypes: [notes],
      store: createRecordStore(api, authorizer, {
        actions: [],
        record_types: [notes],
      }),
      maskingKey: narrowKey,
    }),
  );
  const hashed = maskCell(
    real,
    tagPolicy("pii", null, { mask: "sha256", aggregates: "count_only" }),
    "text",
    narrowKey,
  );
  expect(hashed).toMatch(/^h_[0-9a-f]{16}$/u);
  const noteShape = z.object({
    annotations: z.array(
      z.looseObject({
        id: z.string(),
        narrow: z.record(z.string(), z.string()),
        masked_fields: z.array(z.unknown()).optional(),
      }),
    ),
  });
  const read = async (role: string) => {
    const result = await call(role, "get_metric", {
      name: fixture.id.netSales,
    });
    expect(result.isError).toBeFalsy();
    const { rows } = await migrator.query<{ after: unknown }>(
      "select after from audit_event where resource_kind='record_read' and client_id=$1 order by id desc limit 1",
      [identity(role).client],
    );
    return {
      note: noteShape
        .parse(result.structuredContent)
        .annotations.find((each) => each.id === id),
      audit: rows.map((row) => row.after),
    };
  };
  const listed = (mask: string) => [
    {
      field: `narrow.${dimension}`,
      tag: "pii",
      mask,
      semantic_field: dimension,
    },
  ];
  const plain = await read("sales_viewer");
  expect(plain.note?.narrow).toEqual({ [dimension]: hashed });
  expect(plain.note?.masked_fields).toEqual(listed("sha256"));
  expect(plain.audit).toEqual([{ unmasked: [], masked: ["pii"] }]);
  // admin may unmask every tag.
  const clear = await read("admin");
  expect(clear.note?.narrow).toEqual({ [dimension]: real });
  expect(clear.note?.masked_fields).toBeUndefined();
  expect(clear.audit).toEqual([{ unmasked: ["pii"], masked: [] }]);
  // deny leaves the value out, lists it, and keeps the note.
  await policy("deny");
  const denied = await read("sales_viewer");
  expect(denied.note?.narrow).toEqual({});
  expect(denied.note?.masked_fields).toEqual(listed("deny"));
  expect(denied.audit).toEqual([{ unmasked: [], masked: ["pii"] }]);
  expect((await read("admin")).note?.narrow).toEqual({ [dimension]: real });
  // A real connector token is told who wrote the note by name, never by address.
  const writer = identity("admin").claims.sub;
  const before = await migrator.query<{ name: string; email: string }>(
    'select name,email from "user" where id=$1',
    [writer],
  );
  await migrator.query(
    `insert into record_version(record_id,version,fields,author) values($1,2,'{"text":"One customer"}',$2)`,
    [id, writer],
  );
  const rename = (name: string | undefined) =>
    migrator.query('update "user" set name=$2 where id=$1', [writer, name]);
  onTestFinished(async () => {
    await rename(before.rows[0]?.name);
  });
  await rename("Sam Reyes");
  expect((await read("sales_viewer")).note?.author_name).toBe("Sam Reyes");
  await rename(before.rows[0]?.email);
  expect((await read("sales_viewer")).note?.author_name).toBe(null);
});

it.each(["sales_viewer", "finance_viewer"])(
  "get_metric redacts inaccessible links for %s",
  async (role) => {
    await seedMetricLinks(fixture);
    const own =
      role === "sales_viewer" ? fixture.id.netSales : fixture.id.margin;
    const hidden =
      role === "sales_viewer" ? fixture.id.margin : fixture.id.netSales;
    const result = await call(role, "get_metric", { name: own });
    const text = JSON.stringify(result);
    expect(text).toContain("another metric");
    expect(text).not.toContain(hidden.split(".").at(-1));
    const { rows } = await fixture.db.query<{ label: string | null }>(
      "select label from catalog_node where id = $1",
      [hidden],
    );
    if (rows[0]?.label) expect(text).not.toContain(rows[0].label);
  },
);

it.each(["sales_viewer", "admin"])(
  "withholds a definition naming a metric %s may not see on REST, get_metric and get_page",
  async (role) => {
    const key = (id: string) => id.slice(id.lastIndexOf(".") + 1);
    // The parent minus a visible sibling minus a hidden one: with the hidden
    // name alone replaced, a reader could subtract the hidden value.
    const definition = `${key(fixture.id.projectRevenue)} - ${key(fixture.id.margin)}`;
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('aql', $2::text, 'formula', $2::text) where id = $1",
      [fixture.id.netSales, definition],
    );
    const rest = await send(
      `/api/v1/metrics/${fixture.ask.netSales}`,
      { headers: { cookie: identity(role).cookie } },
      undefined,
      app,
    );
    expect(rest.status).toBe(200);
    const mcp = await call(role, "get_metric", { name: fixture.ask.netSales });
    const hidden = role === "sales_viewer";
    for (const answer of [await rest.json(), mcp.structuredContent]) {
      if (hidden) {
        expect(answer).toMatchObject({
          aql: null,
          formula: null,
          definition_hidden: true,
        });
        expect(JSON.stringify(answer)).not.toContain(
          `${key(fixture.id.projectRevenue)} - `,
        );
      } else {
        expect(answer).toMatchObject({
          aql: definition,
          formula: definition,
        });
        expect(answer).not.toHaveProperty("definition_hidden");
      }
    }
    const markdown = await createPageMarkdown({
      ui: DEFAULT_UI,
      brand: DEFAULT_NUMBER_BRAND,
      queries: services.queries,
      catalog: services.catalog,
      records: { listByKeys: () => Promise.reject(new Error("unused")) },
      alerts: { evaluate: () => Promise.reject(new Error("unused")) },
    })(
      {
        kind: "person",
        id: identity(role).claims.sub ?? "mcp-person",
        roles: [role],
        attributes: {},
        via: "mcp",
        client_id: identity(role).client,
        // As get_page's own token principal, so its audit rows match it.
        sid: String(identity(role).claims.sid),
      },
      {
        days: await clockDays().read({ datasets: new Set() }),
        path: `${fixture.prefix}/sales`,
        title: "Sales",
        subtitle: "",
        kind: "guide",
        layout_definition: STANDARD_LAYOUT,
        family: null,
        filters: [],
        exports: ["markdown"],
        csv: false,
        parameter: null,
        actions: [],
        record_types: [],
        sections: [
          {
            blocks: [
              {
                metric_card: {
                  metric: {
                    dataset: fixture.sales,
                    metric: key(fixture.id.netSales),
                  },
                },
              },
            ],
          },
        ],
      },
    );
    if (hidden) {
      expect(markdown).toContain("Formula: Not visible to you.");
      expect(markdown).not.toContain(`${key(fixture.id.projectRevenue)} - `);
    } else expect(markdown).toContain(definition);
  },
);

it.each([
  ["sales_viewer", "the same formula"],
  ["admin", "the same formula"],
  ["sales_viewer", "only the built Formula section"],
] as const)(
  "withholds the built Formula section %s may not read whole, with %s naming a hidden metric",
  async (role, where) => {
    const key = (id: string) => id.slice(id.lastIndexOf(".") + 1);
    // The parent minus a visible sibling minus a hidden one, written as the
    // metric's description writes it and built into its documentation.
    const formula = `[[${key(fixture.id.projectRevenue)}]] minus [[${key(fixture.id.margin)}]]`;
    const arrangement = `[[${key(fixture.id.projectRevenue)}]] minus`;
    const attrs = where === "the same formula" ? formula : "Visible only.";
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('aql', $2::text, 'formula', $2::text) where id = $1",
      [fixture.id.netSales, attrs],
    );
    const documentation = {
      Definition: "Net sales of the shop.",
      Formula: formula,
    };
    const original = fixture.datasetCatalog.metricDocumentation?.bind(
      fixture.datasetCatalog,
    );
    fixture.datasetCatalog.metricDocumentation = (dataset, metric) =>
      dataset === fixture.sales && metric === key(fixture.id.netSales)
        ? {
            dataset,
            who_may_see: "People with the sales_viewer role",
            where_it_sits: null,
            documentation: { ...documentation },
            moves_with: [],
          }
        : null;
    try {
      const rest = await send(
        `/api/v1/metrics/${fixture.ask.netSales}`,
        { headers: { cookie: identity(role).cookie } },
        undefined,
        app,
      );
      expect(rest.status).toBe(200);
      const mcp = await call(role, "get_metric", {
        name: fixture.ask.netSales,
      });
      const hidden = role === "sales_viewer";
      const markdown = await createPageMarkdown({
        ui: DEFAULT_UI,
        brand: DEFAULT_NUMBER_BRAND,
        queries: services.queries,
        catalog: services.catalog,
        records: { listByKeys: () => Promise.reject(new Error("unused")) },
        alerts: { evaluate: () => Promise.reject(new Error("unused")) },
      })(
        {
          kind: "person",
          id: identity(role).claims.sub ?? "mcp-person",
          roles: [role],
          attributes: {},
          via: "mcp",
          client_id: identity(role).client,
          sid: String(identity(role).claims.sid),
        },
        {
          days: await clockDays().read({ datasets: new Set() }),
          path: `${fixture.prefix}/sales`,
          title: "Sales",
          subtitle: "",
          kind: "guide",
          layout_definition: STANDARD_LAYOUT,
          family: null,
          filters: [],
          exports: ["markdown"],
          csv: false,
          parameter: null,
          actions: [],
          record_types: [],
          sections: [
            {
              blocks: [
                {
                  metric_card: {
                    metric: {
                      dataset: fixture.sales,
                      metric: key(fixture.id.netSales),
                    },
                  },
                },
              ],
            },
          ],
        },
      );
      for (const answer of [await rest.json(), mcp.structuredContent]) {
        if (hidden) {
          expect(answer).toMatchObject({
            aql: null,
            formula: null,
            definition_hidden: true,
            documentation: { Definition: "Net sales of the shop." },
          });
          expect(answer).not.toHaveProperty("documentation.Formula");
          expect(JSON.stringify(answer)).not.toContain(arrangement);
        } else {
          expect(answer).toMatchObject({ documentation });
          expect(answer).not.toHaveProperty("definition_hidden");
        }
      }
      if (hidden) {
        expect(markdown).toContain("Formula: Not visible to you.");
        expect(markdown).not.toContain("### Formula");
        expect(markdown).not.toContain(arrangement);
        // The export reads links as names, so the withheld formula must not
        // show in that form either.
        expect(markdown).not.toContain(
          `${sentence(key(fixture.id.projectRevenue))} minus`,
        );
      } else
        // The export is read as words: each link is its metric's name, and
        // "Metrics on this page" gives each key.
        expect(markdown).toContain(
          `### Formula\n\n${sentence(key(fixture.id.projectRevenue))} minus ${sentence(key(fixture.id.margin))}`,
        );
    } finally {
      fixture.datasetCatalog.metricDocumentation = original;
    }
  },
);

it("finds a published house style term by its Danish alias and returns its Danish label", async () => {
  // As the sync stores a term file whose front matter names it in Danish:
  // the file stem is the name, the Danish word its label and alias. The alias
  // carries the fixture prefix, as every alias here does.
  const id = `term:${fixture.prefix}_aarsomsaetning`;
  const danish = `${fixture.prefix} Årsomsætning`;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, label, description, attrs, datasets)
     values ($1, 'term', 'semantic', $2, $3, $4, $5::jsonb, '{}')`,
    [
      id,
      `${fixture.prefix}_aarsomsaetning`,
      "Årsomsætning",
      "Omsætning for et kalenderår.",
      JSON.stringify({ aliases: [danish] }),
    ],
  );
  for (const name of [id, danish]) {
    const term = await call("viewer", "get_term", { name });
    expect(term.isError, JSON.stringify(term)).toBeUndefined();
    expect(term.structuredContent.name).toBe(
      `${fixture.prefix}_aarsomsaetning`,
    );
    expect(term.structuredContent.label).toBe("Årsomsætning");
  }
  const found = await call("viewer", "search", {
    query: danish,
    kinds: ["term"],
    include_templates: false,
  });
  expect(
    z
      .array(z.object({ id: z.string() }))
      .parse(found.structuredContent.anchors)
      .map((anchor) => anchor.id),
  ).toContain(id);
});

const textMatcher: unknown = expect.any(String);
const resultShape = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()),
});
async function call(
  role: string,
  name: string,
  args: Record<string, unknown> = {},
  rpcId: string | number = 2,
) {
  const response = await mcp(identity(role).accessToken, {
    app,
    body: {
      jsonrpc: "2.0",
      id: rpcId,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
  expect(response.status).toBe(200);
  const { result } = z
    .object({ result: resultShape })
    .parse(await response.json());
  expect(result.content).toHaveLength(1);
  if (!result.isError)
    expect(result.content[0]?.text).toBe(
      JSON.stringify(result.structuredContent),
    );
  else
    expect(Object.keys(result.structuredContent).sort()).toEqual([
      "code",
      "field",
      "rule",
      "suggestion",
      "value",
    ]);
  expect(JSON.stringify(result)).not.toMatch(
    /"(?:cached|sql|tokens_estimated)"\s*:/,
  );
  return result;
}

const draftOptions = {
  name: "sales_drop",
  when: { change: "-10%", against: "prior_period" },
  grain: "week",
};

const labelName = () => `l${fixture.prefix}`;
const tagName = () => `t${fixture.prefix}`;
/** The arguments of the tools that have no row in cases(). */
const labelArgs = (name: string) =>
  name === "get_label"
    ? { name: labelName() }
    : name === "get_policy_tag"
      ? { name: tagName() }
      : name === "get_metric_rows"
        ? { name: fixture.ask.netSales }
        : {};

function cases(finance = false) {
  const name = finance ? fixture.finance : fixture.sales;
  return [
    {
      name: "search",
      args: {
        query: finance ? fixture.id.margin : fixture.id.netSales,
        kinds: ["metric"],
        include_templates: false,
      },
      missing: { query: "nonexistent", kinds: ["metric"] },
      list: "anchors",
    },
    {
      name: "get_metric",
      args: { name: finance ? fixture.ask.margin : fixture.ask.netSales },
      missing: { name: "missing" },
    },
    {
      name: "draft_alert_rule",
      args: {
        ...draftOptions,
        metric: finance ? fixture.ask.margin : fixture.ask.netSales,
      },
      missing: { ...draftOptions, metric: "missing" },
    },
    { name: "get_dataset", args: { name }, missing: { name: "missing" } },
    {
      name: "get_term",
      args: {
        name: finance ? fixture.id.financeDimension : fixture.id.channel,
      },
      missing: { name: "missing" },
    },
    {
      name: "trace_lineage",
      args: {
        node: finance ? fixture.id.margin : fixture.id.netSales,
        direction: "up",
        level: "column",
      },
      missing: { node: "missing", direction: "up", level: "column" },
    },
    {
      name: "query",
      args: {
        dataset: finance ? "ecommerce_profit" : "ecommerce_sales",
        aql: finance ? PROFIT : SALES,
        limit: 2,
      },
      missing: { dataset: "missing", aql: SALES },
    },
    {
      name: "get_page",
      args: { path: `${fixture.prefix}/${finance ? "finance" : "sales"}` },
      missing: { path: "missing" },
    },
    {
      name: "get_report",
      args: { path: `${fixture.prefix}/${finance ? "finance" : "sales"}.html` },
      missing: { path: "missing.html" },
    },
  ];
}

it("answers a hidden field, another dataset's field and no field alike in get_dataset", async () => {
  const field = (id: string) => id.slice("dimension:".length);
  const gone = `${field(fixture.id.channel)}_gone`;
  await fixture.db.query(
    "update catalog_node set description = 'Short. Secret text.', attrs = attrs || jsonb_build_object('summary', 'Short.'::text, 'defined_in_dataset', false, 'hidden', id = $2) where id = any($1)",
    [
      [fixture.id.channel, fixture.id.customerKey, fixture.id.financeDimension],
      fixture.id.customerKey,
    ],
  );
  const read = await call("sales_viewer", "get_dataset", {
    name: fixture.sales,
    fields: [
      fixture.id.channel,
      field(fixture.id.customerKey),
      field(fixture.id.financeDimension),
      gone,
    ],
  });
  expect(read.isError).toBeUndefined();
  expect(read.structuredContent.fields).toEqual([
    expect.objectContaining({
      name: field(fixture.id.channel),
      summary: "Short.",
      details: "Secret text.",
    }),
  ]);
  expect(read.structuredContent.not_found).toEqual([
    field(fixture.id.customerKey),
    field(fixture.id.financeDimension),
    gone,
  ]);
  const outline = await call("sales_viewer", "get_dataset", {
    name: fixture.sales,
  });
  expect(JSON.stringify(outline.structuredContent)).not.toContain(
    "Secret text.",
  );
  // A join may still name its hidden key, as in the whole answer.
  const models = JSON.stringify(outline.structuredContent.models);
  expect(models).toContain(field(fixture.id.channel).split(".")[1]);
  expect(models).not.toContain(field(fixture.id.customerKey).split(".")[1]);
  // Picking fields decides and answers like the dataset itself.
  const fields = [field(fixture.id.financeDimension)];
  const refused = await call("sales_viewer", "get_dataset", {
    name: fixture.finance,
    fields,
  });
  const missing = await call("sales_viewer", "get_dataset", {
    name: "missing",
    fields,
  });
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent).toEqual(missing.structuredContent);
  for (const [picked, rule] of [
    [Array(51).fill("orders.channel"), "Name at most 50 fields in one call."],
    [["channel"], "Name a field as model.field."],
  ]) {
    const over = await call("sales_viewer", "get_dataset", {
      name: fixture.sales,
      fields: picked,
    });
    expect(over.isError).toBe(true);
    expect(over.structuredContent.code).toBe("invalid_input");
    expect(over.structuredContent.rule).toBe(rule);
  }
});

it.each(ROLES)(
  "authorizes the connector tools for %s and audits the OAuth principal",
  async (role) => {
    for (const finance of [false, true]) {
      for (const tool of cases(finance)) {
        const allowed =
          role === "admin" ||
          (finance
            ? role === "finance_viewer"
            : tool.name === "get_report"
              ? role === "viewer"
              : ["viewer", "sales_viewer"].includes(role));
        const result = await call(role, tool.name, tool.args);
        if (tool.list) {
          expect(
            z.array(z.unknown()).parse(result.structuredContent[tool.list]),
          ).toHaveLength(allowed ? 1 : 0);
        } else expect(Boolean(result.isError), tool.name).toBe(!allowed);
        const missing = await call(role, tool.name, tool.missing);
        if (tool.list) expect(missing.structuredContent.anchors).toEqual([]);
        else expect(missing.isError).toBe(true);
        if (!allowed) {
          expect(JSON.stringify(result.content)).toBe(
            JSON.stringify(missing.content),
          );
          expect(JSON.stringify(result.structuredContent)).toBe(
            JSON.stringify(missing.structuredContent),
          );
        }
        if (tool.name === "query" && allowed)
          expect(result.structuredContent.sql_hash).toMatch(/^[a-f0-9]{64}$/);
        if (tool.name === "get_report") {
          const found = await call(role, "search", {
            query: finance ? fixture.id.financeReport : fixture.id.salesReport,
            kinds: ["report"],
          });
          expect(
            z.array(z.unknown()).parse(found.structuredContent.anchors),
          ).toHaveLength(allowed ? 1 : 0);
        }
      }
    }
    const mine = await call(role, "my_metrics");
    expect(mine.isError).toBeUndefined();
    expect(mine.structuredContent).toEqual({
      metrics: [],
      next_cursor: null,
      alerts_truncated: false,
    });
    expect(
      (
        await api.query(
          "select decision,status from audit_event where client_id=$1 and resource_kind='my_metrics'",
          [identity(role).client],
        )
      ).rows,
    ).toContainEqual({ decision: "allow", status: "ok" });
    const reports = await call(role, "list_reports");
    const paths = z
      .array(z.object({ path: z.string() }))
      .parse(reports.structuredContent.reports)
      .map((report) => report.path);
    expect(paths).toEqual(
      role === "admin"
        ? [`${fixture.prefix}/sales.html`, `${fixture.prefix}/finance.html`]
        : role === "viewer"
          ? [`${fixture.prefix}/sales.html`]
          : role === "finance_viewer"
            ? [`${fixture.prefix}/finance.html`]
            : [],
    );
    expect(
      (await call(role, "get_term", { name: fixture.id.term })).isError,
    ).toBeUndefined();
    const { rows } = await api.query<{
      via: string;
      session_id: string;
      principal_id: string;
      decision: string;
    }>(
      "select via, session_id, principal_id, decision from audit_event where client_id = $1",
      [identity(role).client],
    );
    expect(rows.length).toBeGreaterThanOrEqual(18);
    for (const row of rows)
      expect(row).toMatchObject({
        via: "mcp",
        session_id: identity(role).claims.sid,
        principal_id: identity(role).claims.sub,
      });
    expect(rows.some((row) => row.decision === "allow")).toBe(true);
    expect(rows.some((row) => row.decision === "deny")).toBe(true);
  },
);

it("drafts project alert YAML and refuses invalid rule names through MCP", async () => {
  const requests = [
    {
      when: { change: "-10%", against: "prior_period" },
      expectRangeSetup: false,
    },
    { when: { below: 1200.5 }, expectRangeSetup: false },
    { when: { outside: "expected" }, expectRangeSetup: true },
  ];
  const ambiguity = await call("viewer", "draft_alert_rule", {
    ...draftOptions,
    metric: fixture.ask.revenue,
  });
  expect(ambiguity.structuredContent).toMatchObject({ code: "ambiguous_name" });

  const input = { ...draftOptions, metric: fixture.ask.turnover };
  for (const { when, expectRangeSetup } of requests) {
    const result = await call("viewer", "draft_alert_rule", { ...input, when });
    expect(
      result.isError,
      JSON.stringify(result.structuredContent),
    ).toBeUndefined();
    const {
      status,
      path,
      yaml,
      activation_steps: steps,
    } = z
      .object({
        status: z.literal("draft"),
        path: z.string(),
        yaml: z.string(),
        activation_steps: z.array(z.string()),
      })
      .parse(result.structuredContent);
    expect(status).toBe("draft");
    expect(path).toBe("alerts/sales_drop.yml");
    expect(parseYaml(yaml)).toEqual({
      metric: fixture.ask.netSales,
      when,
      grain: "week",
      severity: "warning",
      notify: ["owner"],
    });
    expect(steps).toContain(
      "Submit the change for review and deploy the reviewed project.",
    );
    expect(
      steps.some((step) =>
        step.includes("mb alerts test sales_drop --dry-run --json"),
      ),
    ).toBe(true);
    expect(
      steps.some((step) => step.includes("semantic/metric_values.yml")),
    ).toBe(expectRangeSetup);
  }
  const mine = await call("viewer", "draft_alert_rule", {
    ...input,
    notify_me: true,
  });
  const mineRule = z
    .object({ notify: z.array(z.string()) })
    .parse(
      parseYaml(
        z.object({ yaml: z.string() }).parse(mine.structuredContent).yaml,
      ),
    );
  expect(mineRule.notify).toHaveLength(1);
  expect(mineRule.notify[0]).toMatch(/^person:/u);
  const both = await call("viewer", "draft_alert_rule", {
    ...input,
    notify: ["owner", ...mineRule.notify],
    notify_me: true,
  });
  expect(
    parseYaml(
      z.object({ yaml: z.string() }).parse(both.structuredContent).yaml,
    ),
  ).toMatchObject({ notify: ["owner", ...mineRule.notify] });
  const rejected = await call("viewer", "draft_alert_rule", {
    ...input,
    name: "../overwritten",
  });
  expect(rejected.isError).toBe(true);
  expect(rejected.structuredContent).toMatchObject({
    code: "invalid_input",
    field: "name",
  });
});

it("knows nothing of the stack's secrets: no tool, no search hit and no lookup by name", async () => {
  const name = `SOURCES__${randomUUID().replaceAll("-", "_").toUpperCase()}__TOKEN`;
  const hint = "k3P9";
  writeFileSync(
    join(root, "catalog/secrets.json"),
    JSON.stringify({
      secrets: [
        {
          position: 1,
          name,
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
  const owner = deadlinedPool(superuserUrl());
  const jobs = deadlinedPool(roleUrl("jobs_rw"));
  try {
    await owner.query("truncate secret_report, secret_report_item");
    await jobs.query("select secret_report_write($1, '0001', $2::jsonb)", [
      "a".repeat(40),
      JSON.stringify([{ name, state: "set", hint, change_mark: "0001" }]),
    ]);
    const listed = await mcp(identity("admin").accessToken, {
      app,
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    expect(listed.status).toBe(200);
    const tools = z
      .object({
        result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
      })
      .parse(await listed.json()).result.tools;
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) expect(tool.name).not.toMatch(/secret/i);
    for (const query of [name, "secret", "pipelines"]) {
      const found = await call("admin", "search", {
        query,
        include_templates: false,
      });
      // An answer may say the query back, so look at what it found.
      const anchors = JSON.stringify(found.structuredContent.anchors ?? []);
      expect(anchors).not.toContain(name);
      expect(JSON.stringify(found)).not.toContain(hint);
    }
    for (const [tool, argument] of [
      ["get_metric", "name"],
      ["get_dataset", "name"],
      ["get_term", "name"],
    ] as const) {
      const asked = await call("admin", tool, { [argument]: name });
      const missing = await call("admin", tool, { [argument]: "missing" });
      expect(asked.isError, tool).toBe(true);
      expect(asked.structuredContent.code, tool).toBe(
        missing.structuredContent.code,
      );
      expect(JSON.stringify(asked)).not.toContain(hint);
    }
  } finally {
    await owner.query("truncate secret_report, secret_report_item");
    await Promise.all([owner.end(), jobs.end()]);
  }
});

it("lists every read-only tool with next-call guidance and typed MCP inputs", async () => {
  const response = await mcp(identity("viewer").accessToken, {
    app,
    body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
  });
  const {
    result: { tools },
  } = z
    .object({
      result: z.object({
        tools: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            annotations: z.object({
              readOnlyHint: z.boolean(),
              openWorldHint: z.boolean(),
            }),
            inputSchema: z.record(z.string(), z.unknown()),
          }),
        ),
      }),
    })
    .parse(await response.json());
  expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOLS].sort());
  for (const tool of tools) {
    expect(tool.name).not.toMatch(/create|update|delete|write|start|refresh/i);
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(tool.description).toMatch(/search|get_|trace_lineage|query/);
  }
  for (const name of ["query", "get_query_page"]) {
    expect(tools.find((tool) => tool.name === name)?.inputSchema).toMatchObject(
      {
        additionalProperties: false,
        properties: {
          page_size: { type: "integer", maximum: 1000 },
          sort: { type: "string" },
        },
      },
    );
  }
  expect(tools.find((tool) => tool.name === "query")?.description).toMatch(
    /first page.*csv_url.*workspace/s,
  );
  const search = tools.find((tool) => tool.name === "search");
  expect(search?.inputSchema).toMatchObject({
    required: ["query"],
    properties: {
      query: { type: "string" },
      kinds: { type: "array" },
      include_templates: { type: "boolean" },
      limit: { maximum: 50, default: 10 },
    },
  });
});

it.each(TOOLS)(
  "fails closed when %s cannot write its audit row",
  async (name) => {
    const stalled = deadlinedPool(roleUrl("audit_writer"), 150);
    app = appWith(createAuditLog(stalled, api));
    const locker = await migrator.connect();
    try {
      await locker.query("begin");
      await locker.query("lock table audit_event in access exclusive mode");
      const result = await call(
        "viewer",
        name,
        name === "get_query_page"
          ? { result_id: "00000000-0000-0000-0000-000000000000" }
          : (cases().find((tool) => tool.name === name)?.args ??
              labelArgs(name)),
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        code: "unavailable",
        field: "request",
        value: "unavailable",
        rule: "Required services and audit persistence must be available.",
        suggestion: "Retry in a few seconds.",
      });
      expect(result.content[0]?.text).toBe(
        "The api cannot decide or record this request right now. Retry in a few seconds.",
      );
    } finally {
      await locker.query("rollback");
      locker.release();
      await stalled.end();
    }
  },
);

it("requires a bearer credential before dispatching any tool", async () => {
  for (const name of TOOLS) {
    for (const token of [null, "invalid"]) {
      const response = await mcp(token, {
        app,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: {} },
        },
      });
      expect(response.status).toBe(401);
    }
  }
});

it("keeps bearer tokens, headers and requestInfo out of captured logs", async () => {
  const response = await mcp(identity("viewer").accessToken, {
    app,
    headers: { "x-private-marker": "header-marker" },
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_dataset", arguments: { name: fixture.sales } },
    },
  });
  expect(response.status).toBe(200);
  expect(logs.length).toBeGreaterThan(0);
  expect(logs.join("\n")).toContain(response.headers.get("x-request-id"));
  for (const value of [
    identity("viewer").accessToken,
    "header-marker",
    "requestInfo",
    "authorization",
    "headers",
  ])
    expect(logs.join("\n")).not.toContain(value);
});

function watchServices() {
  if (!services.pageExports) throw new Error("Missing page exports");
  return [
    vi.spyOn(services.search, "search"),
    vi.spyOn(services.catalog, "getMetric"),
    vi.spyOn(services.catalog, "getDataset"),
    vi.spyOn(services.catalog, "getTerm"),
    vi.spyOn(services.catalog, "traceLineage"),
    vi.spyOn(services.queries, "queryDataset"),
    vi.spyOn(services.queries, "readQueryPage"),
    vi.spyOn(services.reports, "listReports"),
    vi.spyOn(services.reports, "getReport"),
    vi.spyOn(services.pageExports, "export"),
    vi.spyOn(services.pageExports, "list"),
    vi.spyOn(
      services.queries as Required<typeof services.queries>,
      "queryPageDataset",
    ),
  ];
}

it("bounds deeply nested malformed echoes on every tool before service work", async () => {
  const calls = watchServices();
  const nested = `{"0":${"[".repeat(20_000)}0${"]".repeat(20_000)}}`;
  for (const { name, field } of [
    { name: "search", field: "query" },
    { name: "get_metric", field: "name" },
    { name: "get_metric_rows", field: "name" },
    { name: "get_dataset", field: "name" },
    { name: "get_term", field: "name" },
    { name: "trace_lineage", field: "node" },
    { name: "query", field: "dataset" },
    { name: "get_query_page", field: "result_id" },
    { name: "list_reports", field: "unexpected" },
    { name: "get_report", field: "path" },
    { name: "list_labels", field: "unexpected" },
    { name: "get_label", field: "name" },
    { name: "list_policy_tags", field: "unexpected" },
    { name: "get_policy_tag", field: "name" },
  ]) {
    const extra =
      name === "trace_lineage"
        ? ',"direction":"up","level":"column"'
        : name === "query"
          ? ',"aql":"explore {}"'
          : "";
    // Build the wire text directly so the client's serializer cannot overflow first.
    const response = await send(
      "/api/mcp",
      {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          host: "localhost:3000",
          authorization: `Bearer ${identity("viewer").accessToken}`,
        },
        body: `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"${name}","arguments":{"${field}":${nested}${extra}}}}`,
      },
      undefined,
      app,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        isError: true,
        content: [
          { type: "text", text: "The request contains an invalid input." },
        ],
        structuredContent: {
          code: "invalid_input",
          field,
          value: `{"0":${"[".repeat(31)}...`,
          rule: textMatcher,
          suggestion: "Correct this field to satisfy the rule and retry.",
        },
      },
    });
    for (const called of calls) expect(called).not.toHaveBeenCalled();
  }
});

it("rejects malformed tool inputs and caller-supplied identity before service work", async () => {
  const calls = watchServices();
  for (const [name, args, field] of [
    ["search", { query: "sales", limit: 51 }, "limit"],
    ["search", { query: "sales", kinds: ["secret"] }, "kinds"],
    [
      "search",
      { query: "sales", include_templates: "true" },
      "include_templates",
    ],
    ["get_metric", { name: "" }, "name"],
    ["get_metric", { name: "x".repeat(1025) }, "name"],
    ["get_metric_rows", { name: "x".repeat(1025) }, "name"],
    // It takes a metric and filters, never an expression.
    ["get_metric_rows", { name: fixture.ask.netSales, aql: SALES }, "aql"],
    [
      "get_metric_rows",
      { name: fixture.ask.netSales, page_size: 1001 },
      "page_size",
    ],
    ["search", { query: "sales", limit: "2" }, "limit"],
    ["search", { query: "sales", kinds: "metric" }, "kinds"],
    [
      "trace_lineage",
      {
        node: fixture.id.netSales,
        direction: "up",
        level: "column",
        depth: "2",
      },
      "depth",
    ],
    [
      "query",
      { dataset: "ecommerce_sales", aql: SALES, limit: 50001 },
      "limit",
    ],
    [
      "get_dataset",
      { name: fixture.sales, principal: { roles: ["admin"] } },
      "principal",
    ],
    ["get_term", { name: "\ud800" }, "name"],
    [
      "trace_lineage",
      { node: fixture.id.netSales, direction: "left", level: "column" },
      "direction",
    ],
    [
      "trace_lineage",
      {
        node: fixture.id.netSales,
        direction: "up",
        level: "column",
        depth: 11,
      },
      "depth",
    ],
    ["query", { dataset: "ecommerce_sales", aql: SALES, limit: "2" }, "limit"],
    [
      "query",
      { dataset: "ecommerce_sales", aql: SALES, sql: "select 1" },
      "sql",
    ],
    ["list_reports", { roles: ["admin"] }, "roles"],
    ["get_report", { path: "" }, "path"],
    [
      "query",
      { dataset: "ecommerce_sales", aql: SALES, page_size: "2" },
      "page_size",
    ],
    [
      "query",
      { dataset: "ecommerce_sales", aql: SALES, page_size: 1001 },
      "page_size",
    ],
    ["query", { dataset: "ecommerce_sales", aql: SALES, sort: [] }, "sort"],
    ["get_query_page", { result_id: 1 }, "result_id"],
    ["get_query_page", { result_id: "missing", page_size: "2" }, "page_size"],
    ["get_query_page", { result_id: "missing", page_size: 1001 }, "page_size"],
    ["get_query_page", { result_id: "missing", cursor: [] }, "cursor"],
    ["get_query_page", { result_id: "missing", sort: [] }, "sort"],
    ...["aql", "sql", "dataset", "principal", "csv_url"].map((field) => [
      "get_query_page",
      { result_id: "missing", [field]: "forbidden" },
      field,
    ]),
  ]) {
    const response = await mcp(identity("viewer").accessToken, {
      app,
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    const { result } = z
      .object({ result: resultShape })
      .parse(await response.json());
    expect(result.isError).toBe(true);
    expect(result).toEqual({
      isError: true,
      content: [
        { type: "text", text: "The request contains an invalid input." },
      ],
      structuredContent: {
        code: "invalid_input",
        field,
        value: textMatcher,
        rule: textMatcher,
        suggestion: "Correct this field to satisfy the rule and retry.",
      },
    });
    const detail = z
      .object({
        field: z.string().min(1),
        value: z.string().max(120),
        rule: z.string().min(1).max(120),
      })
      .parse(result.structuredContent);
    const supplied = z.record(z.string(), z.unknown()).parse(args)[
      detail.field
    ];
    expect(detail.value).toBe(
      (typeof supplied === "string"
        ? supplied
        : supplied === undefined
          ? ""
          : JSON.stringify(supplied)
      ).slice(0, 120),
    );
    for (const called of calls) expect(called).not.toHaveBeenCalled();
  }
});

it.each(["viewer", "sales_viewer"])(
  "applies report view permissions throughout the catalog for %s",
  async (role) => {
    const metric = await call(role, "get_metric", {
      name: fixture.ask.netSales,
    });
    const reports = z
      .array(z.object({ id: z.string() }))
      .parse(metric.structuredContent.reports);
    expect(reports.map((report) => report.id)).toEqual(
      role === "viewer" ? [fixture.id.salesReport] : [],
    );
    const input = {
      node: fixture.id.salesReport,
      direction: "up",
      level: "column",
    };
    const start = await call(role, "trace_lineage", input);
    if (role === "viewer") expect(start.isError).toBeUndefined();
    else {
      const missing = await call(role, "trace_lineage", {
        ...input,
        node: "report:missing.html",
      });
      expect(start).toEqual(missing);
    }
    const walkInput = {
      node: fixture.id.netSales,
      direction: "down",
      level: "column",
      depth: 10,
    };
    const walked = await call(role, "trace_lineage", walkInput);
    expect(JSON.stringify(walked).includes(fixture.id.salesReport)).toBe(
      role === "viewer",
    );
    if (role === "sales_viewer") {
      await fixture.db.query("savepoint hidden_report");
      await fixture.db.query("delete from catalog_node where id = $1", [
        fixture.id.salesReport,
      ]);
      try {
        expect(
          await call(role, "get_metric", { name: fixture.ask.netSales }),
        ).toEqual(metric);
        const absent = await call(role, "trace_lineage", walkInput);
        expect({ ...walked.structuredContent, hidden_count: 0 }).toEqual({
          ...absent.structuredContent,
          hidden_count: 0,
        });
        expect(walked.structuredContent.truncated).toBe(false);
      } finally {
        await fixture.db.query("rollback to savepoint hidden_report");
      }
    }
  },
);

it("lists labels and filters search by them without naming a hidden resource", async () => {
  const label = labelName();
  await fixture.db.query(
    `update catalog_node set attrs = attrs || jsonb_build_object('labels', jsonb_build_array($2::text))
      where id = any($1::text[])`,
    [[fixture.id.netSales, fixture.id.margin], label],
  );
  const counts = async (role: string) => {
    const listed = await call(role, "list_labels");
    const shown = await call(role, "get_label", { name: label });
    return {
      listed: z
        .array(
          z.object({
            name: z.string(),
            counts: z.record(z.string(), z.number()),
          }),
        )
        .parse(listed.structuredContent.labels)
        .find((each) => each.name === label)?.counts,
      shown: JSON.stringify(shown.structuredContent),
    };
  };
  const sales = await counts("sales_viewer");
  expect(sales.listed).toEqual({ metric: 1 });
  expect(sales.shown).toContain(fixture.id.netSales);
  expect(sales.shown).not.toContain(fixture.id.margin);
  expect((await counts("admin")).listed).toEqual({ metric: 2 });
  expect((await counts("none")).listed).toEqual({});
  const found = await call("sales_viewer", "search", {
    query: fixture.id.netSales,
    kinds: ["metric"],
    labels: [label],
  });
  const anchors = z
    .array(z.object({ id: z.string(), labels: z.array(z.string()) }))
    .parse(found.structuredContent.anchors);
  expect(anchors.map((anchor) => anchor.id)).toEqual([fixture.id.netSales]);
  expect(anchors[0]?.labels).toEqual([label]);
  const taken = vi.spyOn(limiter, "take");
  const other = await call("sales_viewer", "search", {
    query: fixture.id.netSales,
    kinds: ["metric"],
    labels: ["no_such_label"],
  });
  // A refused search counts in the limit like any other.
  expect(taken).toHaveBeenCalledTimes(1);
  // An empty list would read as "no such metric". It names the labels every
  // caller may list, and nothing of what carries them.
  expect(other).toMatchObject({
    isError: true,
    structuredContent: { code: "invalid_labels", value: "no_such_label" },
  });
  expect(JSON.stringify(other)).not.toContain(fixture.id.margin);
  const refused = await call("admin", "get_label", { name: "no_such_label" });
  expect(refused.isError).toBe(true);
});

it("names no source that never loaded, whoever asks and however", async () => {
  const name = `never_${fixture.prefix}`;
  const id = `source:${name}`;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, label, description, datasets, attrs, search_text)
       values ($1,'source','source',$2,'Card payments of the shop',$2,'{}','{"loaded":false}',$2)`,
    [id, name],
  );
  for (const role of ["admin", "sales_viewer", "none"]) {
    for (const query of [name, "Card payments of the shop"]) {
      const found = await call(role, "search", {
        query,
        include_templates: false,
      });
      expect(found.isError).toBeFalsy();
      expect(JSON.stringify(found.structuredContent.anchors)).not.toContain(id);
    }
    const asked = await call(role, "trace_lineage", { node: id });
    const missing = await call(role, "trace_lineage", {
      node: "source:missing",
    });
    expect(asked.isError).toBe(true);
    expect(asked.structuredContent.code).toBe(missing.structuredContent.code);
    expect(JSON.stringify(asked)).not.toContain("Card payments");
  }
});

it("lists policy tags without naming or counting a hidden carrier", async () => {
  const tag = tagName();
  await fixture.db.query(
    `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text))
      where id = any($1::text[])`,
    [[fixture.id.netSales, fixture.id.margin], tag],
  );
  const read = async (role: string) => {
    const listed = await call(role, "list_policy_tags");
    const shown = await call(role, "get_policy_tag", { name: tag });
    return {
      listed: z
        .array(
          z.object({
            name: z.string(),
            masked: z.boolean(),
            counts: z.object({ metrics: z.number() }),
          }),
        )
        .parse(listed.structuredContent.policy_tags)
        .find((each) => each.name === tag),
      shown: JSON.stringify(shown.structuredContent),
    };
  };
  const sales = await read("sales_viewer");
  expect(sales.listed).toMatchObject({ masked: true, counts: { metrics: 1 } });
  expect(sales.shown).toContain(fixture.id.netSales);
  expect(sales.shown).not.toContain(fixture.id.margin);
  const admin = await read("admin");
  expect(admin.listed).toMatchObject({ masked: false, counts: { metrics: 2 } });
  expect(admin.shown).toContain(fixture.id.margin);
  expect((await read("none")).listed?.counts.metrics).toBe(0);
  const refused = await call("admin", "get_policy_tag", {
    name: "no_such_tag",
  });
  expect(refused.structuredContent.code).toBe("policy_tag_not_found");
});

it("refuses catalog tools when report decisions fail despite visible datasets", async () => {
  app = appWith(audit, createAuthorizer(new URL("http://127.0.0.1:1")));
  for (const tool of cases().filter((tool) => tool.name !== "query")) {
    const refused = await call("viewer", tool.name, tool.args);
    expect(refused.isError, tool.name).toBe(true);
    expect(refused.structuredContent.code).toBe("unavailable");
  }
  const listed = await call("viewer", "list_reports");
  expect(listed.isError).toBe(true);
  expect(listed.structuredContent.code).toBe("unavailable");
});

it("gives structured refusals for non-object arguments on every tool without service calls", async () => {
  const calls = watchServices();
  for (const name of TOOLS) {
    for (const args of [null, [], "bad", 2, true]) {
      const response = await mcp(identity("viewer").accessToken, {
        app,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: args },
        },
      });
      expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 2,
        result: {
          isError: true,
          content: [
            { type: "text", text: "The request contains an invalid input." },
          ],
          structuredContent: {
            code: "invalid_input",
            field: "json",
            value: Array.isArray(args)
              ? ""
              : typeof args === "string"
                ? args
                : JSON.stringify(args),
            rule: textMatcher,
            suggestion: "Correct this field to satisfy the rule and retry.",
          },
        },
      });
      for (const called of calls) expect(called).not.toHaveBeenCalled();
    }
  }
});

it("refuses unsupported tasks before service work", async () => {
  const calls = watchServices();
  const response = await mcp(identity("viewer").accessToken, {
    app,
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "get_dataset",
        arguments: { name: fixture.sales },
        task: { ttl: 60000 },
      },
    },
  });
  expect(await response.json()).toMatchObject({
    error: {
      code: -32603,
      message:
        "Server does not support task creation (required for tools/call)",
    },
  });
  for (const called of calls) expect(called).not.toHaveBeenCalled();
});

it("keeps malformed batch arguments separate from valid calls in the same authenticated POST", async () => {
  const calls = watchServices();
  const response = await mcp(identity("viewer").accessToken, {
    app,
    body: [
      {
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: { name: "get_dataset", arguments: { name: fixture.sales } },
      },
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "get_metric",
          arguments: { name: fixture.ask.netSales },
        },
      },
      ...TOOLS.map((name, index) => ({
        jsonrpc: "2.0",
        id: index,
        method: "tools/call",
        params: { name, arguments: null },
      })),
    ],
  });
  const results = z
    .array(z.object({ id: z.number(), result: resultShape }))
    .parse(await response.json());
  expect(results).toHaveLength(TOOLS.length + 2);
  for (const { id, result } of results) {
    if (id >= 100) expect(result.isError).toBeUndefined();
    else
      expect(result).toEqual({
        isError: true,
        content: [
          { type: "text", text: "The request contains an invalid input." },
        ],
        structuredContent: {
          code: "invalid_input",
          field: "json",
          value: "null",
          rule: textMatcher,
          suggestion: "Correct this field to satisfy the rule and retry.",
        },
      });
  }
  expect(calls.map((called) => called.mock.calls.length)).toEqual([
    0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
});

const storedPage = z.object({
  result_id: z.string(),
  total_rows: z.number(),
  next_cursor: z.string().nullable(),
  csv_url: z.string(),
  csv_expires_at: z.iso.datetime(),
  result: z.object({ records: z.array(z.array(z.unknown())) }),
});
const breakdown = (payload = "'small'") =>
  `dimension fct_orders_base__order_lines.payload = ${payload}; explore { dimensions { fct_orders_base__order_lines.order_line_id, fct_orders_base__order_lines.payload } filters { fct_orders_base__order_lines.order_line_id < 'oli_20231106000202' } }`;
const resultSort = "fct_orders_base__order_lines->order_line_id:desc";

/**
 * The api pool, counting the stored-result reads that found the result still
 * publishing. A request that made one has resolved its link or credential and
 * read its own result's row, and is committed to waitForPublication: between
 * this read and the wait it runs only its row scope check, its Cerbos
 * decision and its masking check. It checks its link or credential again
 * only after the wait.
 */
function publishingReads() {
  let count = 0;
  const pool = new Proxy(api, {
    get(target, name, receiver) {
      if (name !== "query")
        return Reflect.get(target, name, receiver) as unknown;
      // The query service passes SQL text and its values, nothing else.
      return async (text: string, values?: unknown[]) => {
        const result = await target.query<{ publication_xid?: unknown }>(
          text,
          values,
        );
        if (
          /publication_xid from query_result where id/.test(text) &&
          result.rows[0]?.publication_xid != null
        )
          count += 1;
        return result;
      };
    },
  });
  return {
    pool,
    count: () => count,
    /** Resolves once `expected` reads have found the result still publishing. */
    async waiting(expected: number) {
      const deadline = performance.now() + 15_000;
      while (count < expected) {
        if (performance.now() > deadline)
          throw new Error(
            `${String(count)} of ${String(expected)} reads found the result still publishing`,
          );
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}

it.each([
  "ready",
  "terminated",
  "overdue",
  "revoked",
  "expired",
  "withdrawn",
] as const)(
  "returns MCP rows before a blocked insert and serves a %s download from another replica",
  async (outcome) => {
    // Reading an expired session can delete it. Give the withdrawal case
    // its own credential so later cases can still use the shared viewer.
    const caller = outcome === "withdrawn" ? "withdrawn-viewer" : "viewer";
    if (outcome === "withdrawn") {
      const signedIn = await signIn(["viewer"]);
      identities.set(
        caller,
        await connect(undefined, { signedIn, client: await register() }),
      );
    }
    const previousDemo = auth.anonymous;
    const previousLimits = auth.anonymousLimits;
    const previousApp = app;
    const limits =
      outcome === "withdrawn" ? createAnonymousLimits() : undefined;
    if (limits) {
      auth.anonymous = { version: 1, roles: ["viewer"] };
      auth.anonymousLimits = limits;
    }
    const served = publishingReads();
    const session =
      outcome === "withdrawn"
        ? await auth.api.getSession({
            headers: new Headers({ cookie: identity(caller).cookie }),
          })
        : null;
    const gate = await migrator.connect();
    const connectionLost = vi.fn();
    const killed = outcome === "terminated" || outcome === "withdrawn";
    if (killed) api.on("error", connectionLost);
    const downloads: Promise<Response>[] = [];
    try {
      // The MCP calls run on a counted pool too, so the page read is known
      // to be past its first check before anything changes. Set inside the
      // try, so the finally always puts the shared app back.
      app = appWith(audit, authorizer, undefined, served.pool);
      await gate.query("begin");
      await gate.query("lock table query_result_row in share mode");
      const response = await call(caller, "query", {
        dataset: "ecommerce_sales",
        aql: SALES,
      });
      expect(response.structuredContent.csv_status).toBe("pending");
      const first = storedPage.parse(response.structuredContent);
      expect(first.result.records).toHaveLength(1);
      const publishing = publishingReads();
      const replica = appWith(audit, authorizer, undefined, publishing.pool);
      const path = new URL(first.csv_url).pathname;
      let finished = false;
      const download = Promise.resolve(send(path, {}, undefined, replica)).then(
        (value) => {
          finished = true;
          return value;
        },
      );
      downloads.push(download);
      const cookiePage = session
        ? send(
            `/api/v1/query-results/${first.result_id}`,
            { headers: { cookie: identity(caller).cookie } },
            undefined,
            replica,
          )
        : undefined;
      const servedBefore = served.count();
      const page = call(caller, "get_query_page", {
        result_id: first.result_id,
      });
      // Revoking, expiring or withdrawing before a request has read the
      // result as still publishing would test only its first check. Each
      // request must be past that read; its check after the wait is the one
      // under test.
      await publishing.waiting(cookiePage ? 2 : 1);
      await served.waiting(servedBefore + 1);
      expect(finished).toBe(false);
      if (outcome === "withdrawn") {
        if (!session) throw new Error("Missing session");
        await migrator.query(
          "update session set expires_at=now()-interval '1 second' where id=$1",
          [session.session.id],
        );
        await migrator.query(
          "update oauth_client set disabled=true where client_id=$1",
          [identity(caller).client],
        );
        await migrator.query(
          "update query_result_link set expires_at=now() where result_id=$1",
          [first.result_id],
        );
      }
      if (killed) {
        const session = await api.query<{ pid: number }>(
          "select l.pid from query_result r join pg_locks l on l.transactionid::text=r.publication_xid::text where r.id=$1 and l.mode='ExclusiveLock' and l.granted",
          [first.result_id],
        );
        const writer = session.rows[0];
        if (!writer) throw new Error("Missing writer transaction");
        await api.query("select pg_terminate_backend($1)", [writer.pid]);
      }
      if (outcome === "revoked") {
        await api.query(
          "update query_result_link set revoked_at=now() where result_id=$1",
          [first.result_id],
        );
      }
      if (outcome === "overdue") {
        await migrator.query(
          "update query_result set created_at=now()-interval '25 seconds' where id=$1",
          [first.result_id],
        );
        // A waiter supersedes the generation while its writer is still held.
        expect((await download).status).toBe(409);
      }
      if (outcome === "expired") {
        await migrator.query(
          "update query_result_link set expires_at=now() where result_id=$1",
          [first.result_id],
        );
      }
      await gate.query("rollback");
      const received = await download;
      const next = await page;
      if (outcome === "withdrawn") {
        expect(received.status).toBe(404);
        const unknown = await send(
          "/api/v1/downloads/mb_dl_" + "x".repeat(43) + ".csv",
          {},
          undefined,
          replica,
        );
        expect(await received.text()).toBe(await unknown.text());
        expect((await cookiePage)?.status).toBe(404);
        expect(next.isError).toBe(true);
        expect(next.structuredContent).not.toHaveProperty("total_rows");
        expect(JSON.stringify(next)).not.toContain("result_publication_failed");
      } else if (outcome === "terminated" || outcome === "overdue") {
        expect(received.status).toBe(409);
        expect(await received.json()).toMatchObject({
          error: "result_publication_failed",
        });
        expect(next.isError).toBe(true);
      } else {
        expect(storedPage.parse(next.structuredContent).result.records).toEqual(
          first.result.records,
        );
        if (outcome === "revoked" || outcome === "expired")
          expect(received.status).toBe(404);
        else {
          expect(received.status).toBe(200);
          const body = await received.text();
          const stable = await send(path, {}, undefined, replica);
          expect(stable.status).toBe(200);
          expect(body).toEqual(await stable.text());
        }
      }
    } finally {
      await gate.query("rollback");
      gate.release();
      // A CSV body left unread, as when an assertion fails before it is
      // read, holds its reader's transaction open until Postgres ends it
      // 60 s later, in the middle of another case.
      for (const settled of await Promise.allSettled(downloads))
        if (settled.status === "fulfilled" && !settled.value.bodyUsed)
          await settled.value.body?.cancel();
      api.off("error", connectionLost);
      if (limits) {
        limits.close();
        auth.anonymous = previousDemo;
        auth.anonymousLimits = previousLimits;
      }
      app = previousApp;
      if (outcome === "withdrawn")
        await migrator.query(
          "update oauth_client set disabled=false where client_id=$1",
          [identity(caller).client],
        );
    }
  },
);

it("pages a query exactly once with fresh CSV credentials and each call's audit rows", async () => {
  if (!anfra) throw new Error("anfra has not started");
  const since = (
    await api.query<{ id: string }>(
      "select coalesce(max(id),0)::text as id from audit_event",
    )
  ).rows[0]?.id;
  const runs = vi.spyOn(anfra.engine, "queryRows");
  const databaseTime = async () => {
    const row = (
      await api.query<{ at: Date }>("select clock_timestamp() as at")
    ).rows[0];
    if (!row) throw new Error("Missing database time");
    return row.at;
  };
  let issuedAfter = await databaseTime();
  let answer = await call("viewer", "query", {
    dataset: "ecommerce_sales",
    aql: breakdown(),
    limit: 23,
    page_size: 7,
    sort: resultSort,
  });
  expect(answer.structuredContent.sql_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(answer.structuredContent.link).toEqual(expect.any(String));
  expect(answer.structuredContent.columns).toEqual(expect.any(Array));
  const first = storedPage.parse(answer.structuredContent);
  expect(first.result.records).toHaveLength(7);
  // A page read while the result is still publishing waits, then decides the
  // reader's access a second time, which is one more "decided" row.
  await expect
    .poll(
      async () =>
        (
          await api.query<{ publication_xid: string | null }>(
            "select publication_xid::text from query_result where id=$1",
            [first.result_id],
          )
        ).rows,
      { timeout: 30_000 },
    )
    .toEqual([{ publication_xid: null }]);
  const rows: unknown[][] = [],
    links = new Set<string>();
  let calls = 0;
  for (;;) {
    const page = storedPage.parse(answer.structuredContent);
    expect(page.total_rows).toBe(23);
    expect(links.has(page.csv_url)).toBe(false);
    links.add(page.csv_url);
    // The link carries the download token followed by `.csv`; only the token is stored.
    const token = /^\/api\/v1\/downloads\/(mb_dl_[\w-]+)\.csv$/u.exec(
      new URL(page.csv_url).pathname,
    )?.[1];
    if (!token) throw new Error("CSV credential missing");
    // A suspended worker can resume after the credential expires. Compare its
    // database lifetime and returned expiry, not elapsed time on this host.
    await expect
      .poll(async () => {
        const {
          rows: [link],
        } = await api.query<{
          ttl_ms: number;
          fresh: boolean;
          expires_at: Date;
          result_id: string;
          principal_id: string;
        }>(
          "select (extract(epoch from (expires_at-created_at))*1000)::int as ttl_ms,created_at >= $2::timestamptz as fresh,expires_at,result_id,principal_id from query_result_link where digest=$1",
          [createHash("sha256").update(token).digest(), issuedAfter],
        );
        return link && { ...link, expires_at: link.expires_at.toISOString() };
      })
      .toEqual({
        ttl_ms: 15 * 60 * 1000,
        fresh: true,
        expires_at: page.csv_expires_at,
        result_id: first.result_id,
        principal_id: identity("viewer").claims.sub,
      });
    rows.push(...page.result.records);
    calls++;
    if (page.next_cursor === null) break;
    issuedAfter = await databaseTime();
    answer = await call("viewer", "get_query_page", {
      result_id: first.result_id,
      cursor: page.next_cursor,
      page_size: 7,
      sort: resultSort,
    });
  }
  expect(rows).toHaveLength(23);
  expect(new Set(rows.map((row) => row[0])).size).toBe(23);
  const ids = rows.map((row) => String(row[0]));
  expect(ids).toEqual([...ids].sort().reverse());
  expect(runs).toHaveBeenCalledTimes(1);
  const audited = await api.query<{
    action: string;
    status: string;
    rows: number;
    bytes: string;
    detail: string;
  }>(
    "select action,status,rows,bytes,row_to_json(audit_event)::text as detail from audit_event where client_id=$1 and id > $2 and dataset='ecommerce_sales' order by id",
    [identity("viewer").client, since],
  );
  expect(
    audited.rows
      .filter((row) => row.action === "query")
      .map((row) => row.status),
  ).toEqual(["decided", "ok"]);
  const reads = audited.rows.filter(
    (row) => row.action === "read_query_result",
  );
  expect(reads.filter((row) => row.status === "decided")).toHaveLength(
    calls - 1,
  );
  expect(
    reads.filter((row) => row.status === "ok").map((row) => row.rows),
  ).toEqual([7, 7, 2]);
  expect(
    reads
      .filter((row) => row.status === "ok")
      .every((row) => Number(row.bytes) > 0),
  ).toBe(true);
  for (const link of links) {
    expect(logs.some((line) => line.includes(link))).toBe(false);
    expect(audited.rows.some((row) => row.detail.includes(link))).toBe(false);
  }
});

it("cuts both MCP tools at 2 MiB including escaped rows and resumes every omitted row", async () => {
  const rpcId = "r".repeat(800000);
  const pageCall = (name: string, input: Record<string, unknown>) =>
    call("viewer", name, input, rpcId);
  let answer = await pageCall("query", {
    dataset: "ecommerce_sales",
    // Four literals of 3,900 quote marks each stay under the AQL guard's
    // 4 KiB a literal and 16 KiB a query, and escaping doubles every row.
    aql: `${[1, 2, 3, 4].map((piece) => `dimension fct_orders_base__order_lines.payload_${String(piece)} = '${'"'.repeat(3900)}';`).join(" ")} explore { dimensions { fct_orders_base__order_lines.order_line_id, ${[1, 2, 3, 4].map((piece) => `fct_orders_base__order_lines.payload_${String(piece)}`).join(", ")} } filters { fct_orders_base__order_lines.order_line_id < 'oli_20231106000202' } }`,
    limit: 100,
    page_size: 100,
  });
  const ids: unknown[] = [];
  let calls = 0;
  for (;;) {
    const page = storedPage.parse(answer.structuredContent);
    expect(
      Buffer.byteLength(
        JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: answer }),
      ),
    ).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(page.result.records.length).toBeGreaterThan(0);
    expect(page.result.records.length).toBeLessThan(100);
    expect(page.total_rows).toBe(100);
    ids.push(...page.result.records.map((row) => row[0]));
    calls++;
    if (!page.next_cursor) break;
    answer = await pageCall("get_query_page", {
      result_id: page.result_id,
      cursor: page.next_cursor,
      page_size: 100,
    });
  }
  expect(calls).toBeGreaterThan(2);
  expect(ids).toHaveLength(100);
  expect(new Set(ids).size).toBe(100);
});

it("refuses an MCP query whose runs in force change while anfra runs it (round 6 M1)", async () => {
  if (!anfra) throw new Error("anfra has not started");
  const engine = anfra.engine;
  const original = engine.queryRows.bind(engine);
  const runs: string[] = [];
  // The runner writes a publish intent after the api read the query's
  // masking and before anfra answers.
  const spy = vi
    .spyOn(engine, "queryRows")
    .mockImplementationOnce(async (principal, input, onBatch) => {
      runs.push((await serveFlaggedRun(migrator, {}, { pending: true })).run);
      return original(principal, input, onBatch);
    });
  try {
    const answer = await call("viewer", "query", {
      dataset: "ecommerce_sales",
      aql: SALES,
    });
    expect(runs).toHaveLength(1);
    expect(answer.isError).toBe(true);
    expect(answer.structuredContent).toMatchObject({
      code: "unavailable",
      field: "run_id",
    });
    expect(JSON.stringify(answer.structuredContent)).not.toContain("csv_url");
  } finally {
    spy.mockRestore();
    await migrator.query("delete from run where id = any($1::uuid[])", [runs]);
  }
});

it("hides another principal's result and rechecks revoked dataset grants without anfra", async () => {
  if (!anfra) throw new Error("anfra has not started");
  const first = storedPage.parse(
    (await call("viewer", "query", { dataset: "ecommerce_sales", aql: SALES }))
      .structuredContent,
  );
  const runs = vi.spyOn(anfra.engine, "queryRows");
  const hidden = await call("admin", "get_query_page", {
    result_id: first.result_id,
  });
  const missing = await call("admin", "get_query_page", {
    result_id: "00000000-0000-0000-0000-000000000000",
  });
  expect(hidden.isError).toBe(true);
  expect(hidden).toEqual(missing);
  writeProjectCatalog(
    root,
    {
      datasets: [
        {
          name: "ecommerce_sales",
          tags: ["domain:finance"],
          template: null,
        },
      ],
    },
    ["finance"],
  );
  app = appWith(audit);
  const revoked = await call("viewer", "get_query_page", {
    result_id: first.result_id,
  });
  expect(revoked.isError).toBe(true);
  expect(revoked).toEqual(missing);
  const decisions = await api.query<{
    decision: string;
    status: string;
    rows: number;
    bytes: string;
  }>(
    "select decision,status,rows,bytes from audit_event where resource_id=$1 and action='read_query_result' order by id",
    [first.result_id],
  );
  expect(decisions.rows).toEqual([
    { decision: "deny", status: "not_found", rows: null, bytes: null },
    { decision: "deny", status: "not_found", rows: 0, bytes: "0" },
  ]);
  expect(runs).not.toHaveBeenCalled();
});

it("keeps an issued CSV credential out of input refusals", async () => {
  const page = storedPage.parse(
    (await call("viewer", "query", { dataset: "ecommerce_sales", aql: SALES }))
      .structuredContent,
  );
  for (const field of ["csv_url", "cursor", "sort"]) {
    const refused = await call("viewer", "get_query_page", {
      result_id: page.result_id,
      [field]: page.csv_url,
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused).includes("mb_dl_")).toBe(false);
    expect(logs.some((line) => line.includes(page.csv_url))).toBe(false);
    const audits = await api.query<{ leaked: boolean }>(
      "select exists(select 1 from audit_event where row_to_json(audit_event)::text like $1) as leaked",
      ["%" + page.csv_url + "%"],
    );
    expect(audits.rows[0]?.leaked).toBe(false);
  }
});

it("digests every repeated URL and token form from every MCP tool at the audit writer", async () => {
  const first = storedPage.parse(
    (await call("viewer", "query", { dataset: "ecommerce_sales", aql: SALES }))
      .structuredContent,
  );
  const url = new URL(first.csv_url, BASE),
    token = url.pathname.split("/").at(-1)?.slice(0, -4);
  if (!token) throw new Error("CSV link has no token");
  const forms = [
    url.href,
    url.pathname,
    token,
    `${token}.csv`,
    `before ${token} after`,
    JSON.stringify({ csv_url: url.href }),
    encodeURIComponent(url.href),
  ];
  const since = (
    await api.query<{ id: string }>(
      "select coalesce(max(id),0)::text as id from audit_event",
    )
  ).rows[0]?.id;
  for (const value of forms) {
    for (const name of TOOLS) {
      const args =
        name === "query"
          ? { dataset: value, aql: SALES }
          : name === "get_query_page"
            ? { result_id: value }
            : name === "search"
              ? { query: value }
              : name === "trace_lineage"
                ? { node: value, direction: "up", level: "column" }
                : name === "get_report" || name === "get_page"
                  ? { path: value }
                  : name === "list_reports"
                    ? { [value]: true }
                    : { name: value };
      await call("viewer", name, args);
    }
  }
  const recorded = await api.query<{ count: number; leaked: boolean }>(
    "select count(*)::int as count, coalesce(bool_or(row_to_json(audit_event)::text like $2),false) as leaked from audit_event where id > $1",
    [since, "%" + token + "%"],
  );
  expect(recorded.rows[0]?.count).toBeGreaterThan(forms.length * 5);
  expect(recorded.rows[0]?.leaked).toBe(false);
});

it("redacts credential keys and rules in every tool refusal", async () => {
  const first = storedPage.parse(
    (await call("viewer", "query", { dataset: "ecommerce_sales", aql: SALES }))
      .structuredContent,
  );
  for (const name of TOOLS) {
    const args =
      name === "get_query_page"
        ? { result_id: first.result_id }
        : name === "list_reports"
          ? {}
          : (cases().find((tool) => tool.name === name)?.args ??
            labelArgs(name));
    const refused = await call("viewer", name, {
      ...args,
      [first.csv_url]: true,
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused).includes("mb_dl_")).toBe(false);
  }
  expect(logs.some((line) => line.includes("mb_dl_"))).toBe(false);
});

it("uses the configured absolute CSV origin despite forwarded headers and refuses a spoofed Host", async () => {
  const first = storedPage.parse(
    (await call("viewer", "query", { dataset: "ecommerce_sales", aql: SALES }))
      .structuredContent,
  );
  expect(first.csv_url.startsWith(BASE + "/api/v1/downloads/mb_dl_")).toBe(
    true,
  );
  const rest = await send(
    `/api/v1/query-results/${first.result_id}`,
    {
      headers: { cookie: identity("viewer").cookie },
    },
    undefined,
    app,
  );
  expect(rest.status).toBe(200);
  expect(storedPage.parse(await rest.json()).csv_url).toBe(
    `/api/v1/query-results/${first.result_id}.csv`,
  );
  for (const name of ["query", "get_query_page"]) {
    const args =
      name === "query"
        ? { dataset: "ecommerce_sales", aql: SALES }
        : { result_id: first.result_id };
    const body = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    };
    const forwarded = await mcp(identity("viewer").accessToken, {
      app,
      body,
      headers: {
        "x-forwarded-host": "attacker.example",
        "x-forwarded-proto": "https",
      },
    });
    expect(forwarded.status).toBe(200);
    const { result } = z
      .object({ result: resultShape })
      .parse(await forwarded.json());
    expect(
      storedPage
        .parse(result.structuredContent)
        .csv_url.startsWith(BASE + "/api/v1/downloads/mb_dl_"),
    ).toBe(true);
    const spoofed = await mcp(identity("viewer").accessToken, {
      app,
      body,
      headers: { host: "attacker.example" },
    });
    expect(spoofed.status).toBe(403);
    expect((await spoofed.text()).includes("mb_dl_")).toBe(false);
  }
});

it("marks successful, refused, batched and credential-free MCP responses no-store", async () => {
  const first = storedPage.parse(
    (await call("viewer", "query", { dataset: "ecommerce_sales", aql: SALES }))
      .structuredContent,
  );
  const bodies = [
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    ...["query", "get_query_page"].map((name) => ({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name,
        arguments:
          name === "query"
            ? { dataset: "ecommerce_sales", aql: SALES }
            : { result_id: first.result_id },
      },
    })),
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_query_page", arguments: {} },
    },
  ];
  const batch = bodies
    .slice(1)
    .map((body, index) => ({ ...body, id: index + 20 }));
  for (const [index, body] of [...bodies, batch].entries()) {
    const response = await mcp(identity("viewer").accessToken, { app, body });
    expect(response.status).toBe(200);
    expect(
      response.headers.get("cache-control"),
      `MCP response ${String(index)}`,
    ).toBe("no-store");
    await response.text();
  }
  const denied = await mcp(null, { app });
  expect(denied.status).toBe(401);
  expect(denied.headers.get("cache-control")).toBe("no-store");
});

it("bounds paging strings before service work and states the passing size", async () => {
  const calls = watchServices();
  for (const [name, field, maximum, args] of [
    ["query", "sort", 8192, { dataset: "ecommerce_sales", aql: SALES }],
    ["get_query_page", "sort", 8192, { result_id: "missing" }],
    ["get_query_page", "cursor", 65536, { result_id: "missing" }],
    ["get_query_page", "result_id", 36, {}],
  ] as const) {
    const result = await call("viewer", name, {
      ...args,
      [field]: "x".repeat(maximum + 1),
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.field).toBe(field);
    expect(String(result.structuredContent.rule)).toContain(String(maximum));
  }
  for (const called of calls) expect(called).not.toHaveBeenCalled();
});

it("directs an oversized stored row to the earlier csv_url", async () => {
  const first = storedPage.parse(
    (
      await call("viewer", "query", {
        dataset: "ecommerce_sales",
        aql: breakdown(),
        limit: 2,
        page_size: 1,
      })
    ).structuredContent,
  );
  await migrator.query(
    "update query_result_row set cells=$1::jsonb where result_id=$2 and ordinal=1",
    [JSON.stringify(["wide", '"'.repeat(600000)]), first.result_id],
  );
  const refused = await call("viewer", "get_query_page", {
    result_id: first.result_id,
    cursor: first.next_cursor,
  });
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent.code).toBe("answer_too_large");
  expect(String(refused.structuredContent.suggestion)).toContain("csv_url");
  expect(JSON.stringify(refused).includes("mb_dl_")).toBe(false);
});

it("delivers an unapplied filter warning through MCP", async () => {
  const field = "fct_orders_base__returns.return_reason";
  const metric = "total_gross_profit_excl_vat";
  // Warning decisions walk the catalog's relationships: the template's own.
  const catalogIds = await seedTemplateCatalog(migrator);
  try {
    await expectUnappliedFilterWarning(field, metric);
  } finally {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [catalogIds],
    );
  }
}, 240_000);

async function expectUnappliedFilterWarning(field: string, metric: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const result = await call("admin", "query", {
      dataset: "ecommerce_profit",
      aql: `explore { measures { ${metric} } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01, ${field} == 'size_too_small' } }`,
    });
    expect(result.isError).not.toBe(true);
    const answer = z
      .object({
        warnings: z.array(
          z.object({
            code: z.string(),
            field: z.string().optional(),
            metric: z.string().optional(),
          }),
        ),
        result: z.object({ records: z.array(z.array(z.unknown())) }),
      })
      .parse(result.structuredContent);
    if (answer.warnings.some((w) => w.code === "warnings_incomplete")) continue;
    expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(13810.7864, 5);
    expect(answer.warnings).toContainEqual({
      code: "filter_not_applied",
      field,
      metric,
    });
    return;
  }
  throw new Error("MCP warning decisions did not settle within eight calls");
}

it("keeps month formatting on later MCP pages while preserving raw date cells", async () => {
  const readPage = async (name: string, args: Record<string, unknown>) => {
    const response = await mcp(identity("viewer").accessToken, {
      app,
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    expect(response.status).toBe(200);
    const { result } = z
      .object({ result: resultShape })
      .parse(await response.json());
    expect(result.isError).not.toBe(true);
    expect(result.content).toHaveLength(1);
    return result;
  };
  const firstAnswer = await readPage("query", {
    dataset: "ecommerce_sales",
    aql: "explore { dimensions { month: dim_ecommerce_high_level__dates.calendar_date | month() } measures { total_net_sales_excl_vat } sorts { month asc } }",
    limit: 3,
    page_size: 1,
  });
  const first = storedPage.parse(firstAnswer.structuredContent);
  if (first.next_cursor === null)
    throw new Error("Expected another month page");
  const nextAnswer = await readPage("get_query_page", {
    result_id: first.result_id,
    cursor: first.next_cursor,
    page_size: 1,
  });
  for (const answer of [firstAnswer, nextAnswer]) {
    expect(answer.structuredContent.columns).toMatchObject([
      { semantic_type: "date", date_grain: "month" },
      {},
    ]);
    const raw = storedPage.parse(answer.structuredContent);
    const date = z.string().parse(raw.result.records[0]?.[0]);
    expect(date).toMatch(/^\d{4}-\d{2}-01T00:00:00Z$/);
    const text = answer.content[0];
    if (text?.type !== "text") throw new Error("Expected MCP text");
    const display = storedPage.parse(JSON.parse(text.text));
    expect(display.result.records[0]?.[0]).toBe(date.slice(0, 7));
  }
});

it("refuses what get_page would leave out, and names no page the caller may not see", async () => {
  const path = `${fixture.prefix}/sales`;
  for (const [args, code, field] of [
    [
      { path, filters: { nonsense: "x" } },
      "pages.filter_not_offered",
      "filters.nonsense",
    ],
    [{ path, parameter: "P-1" }, "pages.parameter_unused", "parameter"],
    [
      { filters: { period: "last_month" } },
      "pages.filter_not_offered",
      "filters",
    ],
    [{ parameter: "P-1" }, "pages.parameter_unused", "parameter"],
  ] as const) {
    const refused = await call("viewer", "get_page", args);
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: { code, field },
    });
  }
  // A hidden page answers as a missing one, whatever filters come with it.
  const filters = { nonsense: "x" };
  const hidden = await call("viewer", "get_page", {
    path: `${fixture.prefix}/finance`,
    filters,
  });
  const missing = await call("viewer", "get_page", {
    path: "missing",
    filters,
  });
  expect(hidden.structuredContent.code).not.toBe("pages.filter_not_offered");
  expect(hidden.structuredContent).toEqual(missing.structuredContent);
});

it("returns the REST export's Markdown and lists only visible pages without a path", async () => {
  const path = `${fixture.prefix}/sales`;
  const exported = await send(
    `/api/v1/pages/${path}/export`,
    {
      method: "POST",
      headers: {
        cookie: identity("viewer").cookie,
        "content-type": "application/json",
        origin: BASE,
      },
      body: JSON.stringify({ format: "markdown" }),
    },
    undefined,
    app,
  );
  expect(exported.status).toBe(200);
  const read = await call("viewer", "get_page", { path });
  expect(read.structuredContent).toEqual({
    markdown: await exported.text(),
    link: `/pages/${path}`,
    link_target: { kind: "page", key: { path } },
    about: [
      { Question: "What of sales?", Decision: "sales decides." },
      { "Agenda item": "Monday meeting" },
    ],
    layout: "standard",
  });
  // Beside the Markdown, never in the exported file.
  expect(read.structuredContent.markdown).not.toContain("What of sales?");
  const listed = await call("viewer", "get_page");
  expect(listed.structuredContent.pages).toEqual([
    {
      path,
      title: "sales",
      parent: null,
      purpose: ["What of sales?"],
      link: `/pages/${path}`,
      link_target: { kind: "page", key: { path } },
    },
  ]);
  const finance = `${fixture.prefix}/finance`;
  const sub = `${finance}/by-market`;
  const hidden = await call("viewer", "get_page", { path: sub });
  const missing = await call("viewer", "get_page", { path: "missing" });
  expect(hidden.isError).toBe(true);
  expect(JSON.stringify(hidden.content)).toBe(JSON.stringify(missing.content));
  expect(JSON.stringify([listed, hidden])).not.toContain("What of finance?");
  const financeListed = await call("finance_viewer", "get_page");
  expect(financeListed.structuredContent.pages).toEqual([
    {
      path: finance,
      title: "finance",
      parent: null,
      purpose: ["What of finance?"],
      link: `/pages/${finance}`,
      link_target: { kind: "page", key: { path: finance } },
    },
    {
      path: sub,
      title: "finance/by-market",
      parent: finance,
      link: `/pages/${sub}`,
      link_target: { kind: "page", key: { path: sub } },
    },
  ]);
  const subRead = await call("finance_viewer", "get_page", { path: sub });
  expect(subRead.isError).toBeUndefined();
});

it.each(ROLES)(
  "reads and audits only queryable personal metrics for %s",
  async (role) => {
    const person = identity(role).claims.sub;
    const owned = "ecommerce_sales.total_net_sales_excl_vat";
    const hidden = "ecommerce_profit.total_cost_of_goods_sold_excl_vat";
    const values = {
      date: "dim_ecommerce_high_level__dates.calendar_date",
      // As in the template's metric_values.yml: the calendar runs to the end
      // of the budget, so freshness must follow the order fact date.
      freshness_date: "fct_orders_base__orders.order_created_date",
      periods: ["28d"],
      period: "28d",
      grain: "auto",
      compare: "last_year",
      breakdowns: {},
      breakdown: "none",
      matures_after_days: 0,
    };
    await fixture.db.query(
      `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
     values('metric:' || $1,'metric','semantic','total_net_sales_excl_vat','ecommerce_sales','{ecommerce_sales}',$3::jsonb),
     ('metric:' || $2,'metric','semantic','total_cost_of_goods_sold_excl_vat','ecommerce_profit','{ecommerce_profit}',$3::jsonb)`,
      [
        owned,
        hidden,
        JSON.stringify({
          tags: ["direction:higher_is_better", "rollup:sum"],
          values,
        }),
      ],
    );
    await fixture.db.query(
      "insert into metric_follower(metric_key,user_id) values($1,$3),($2,$3)",
      [owned, hidden, person],
    );
    await fixture.db.query(
      'insert into metric_owner(metric_key,email,assigned_by) select $1,public.access_fold(email),id from "user" where id=$2',
      [owned, person],
    );
    // The restricted node is never returned, even though it is followed.
    const decisions = vi.spyOn(authorizer, "authorize");
    const result = await call(role, "my_metrics");
    expect(result.isError).toBeUndefined();
    expect(
      decisions.mock.calls.filter(
        ([, action, resources]) =>
          action === "view" &&
          resources.some((resource) => resource.kind === "page"),
      ),
    ).toHaveLength(
      ["viewer", "sales_viewer", "finance_viewer", "admin"].includes(role)
        ? 1
        : 0,
    );
    const metrics = z
      .array(
        z.object({
          metric: z.string(),
          value: z.string().nullable(),
          compare: z.string(),
          pages: z.array(z.string()),
        }),
      )
      .parse(result.structuredContent.metrics);
    const allowed = ["viewer", "sales_viewer", "admin"].includes(role);
    expect(metrics.some((metric) => metric.metric === owned)).toBe(allowed);
    expect(metrics).toHaveLength(
      role === "admin"
        ? 2
        : ["viewer", "sales_viewer", "finance_viewer"].includes(role)
          ? 1
          : 0,
    );
    if (!["finance_viewer", "admin"].includes(role))
      expect(JSON.stringify(result)).not.toContain(hidden);
    const sales = metrics.find((metric) => metric.metric === owned);
    if (allowed) {
      expect(metrics[0]?.metric).toBe(owned);
      const request = (
        await api.query<{ request_id: string }>(
          "select request_id from audit_event where resource_kind='my_metrics' and principal_id=$1 and client_id=$2 order by id desc limit 1",
          [person, identity(role).client],
        )
      ).rows[0]?.request_id;
      expect(
        (
          await api.query(
            "select q.status from audit_event q join audit_event parent on q.request_id::text=parent.resource_id where q.action='query' and q.status='ok' and parent.action='link_query' and parent.request_id=$1",
            [request],
          )
        ).rows.length,
      ).toBeGreaterThan(0);
      expect(sales?.value).not.toBeNull();
      expect(sales?.compare).toBe("previous_period");
      expect(sales?.pages).toContain("/pages/sales/everyone");
      if (role !== "admin")
        expect(sales?.pages).not.toContain("/pages/sales/finance_viewer");
    }
    expect(
      (
        await api.query(
          "select decision from audit_event where resource_kind='my_metrics' and principal_id=$1 and client_id=$2",
          [person, identity(role).client],
        )
      ).rows,
    ).toContainEqual({ decision: "allow" });
  },
);

it("returns an empty check-in and isolates another person's follows through REST", async () => {
  const cookie = identity("viewer").cookie;
  expect((await send("/api/v1/me/metrics", {}, undefined, app)).status).toBe(
    401,
  );
  await fixture.db.query(
    "insert into metric_follower(metric_key,user_id) values($1,$2)",
    ["ecommerce_sales.someone_else", identity("admin").claims.sub],
  );
  const response = await send(
    "/api/v1/me/metrics",
    { headers: { cookie } },
    undefined,
    app,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    metrics: [],
    next_cursor: null,
    alerts_truncated: false,
  });
});

/** With a page whose pivot is over the pii-tagged customer, and somebody who sees them. */
async function withPivot(run: () => Promise<void>) {
  const tagged = `dbt_column:${CUSTOMER}`;
  const dimension = `dimension:${CUSTOMER}`;
  const metric = "metric:ecommerce_sales.total_net_sales_excl_vat";
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array['ecommerce_sales']),
            ($2, 'dimension', 'semantic', $3, '{}'::jsonb, array['ecommerce_sales'])
     on conflict (id) do nothing`,
    [tagged, dimension, CUSTOMER],
  );
  // The pivot reads the metric's detail, so the catalog must hold it.
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
     values($1,'metric','semantic','total_net_sales_excl_vat','ecommerce_sales','{ecommerce_sales}',$2::jsonb)
     on conflict (id) do nothing`,
    [
      metric,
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
  const signedIn = await signIn(["viewer", "pii_reader"]);
  identities.set(
    "pii_reader",
    await connect(undefined, { signedIn, client: await register() }),
  );
  maskedPivot = true;
  app = appWith(audit);
  try {
    await run();
  } finally {
    maskedPivot = false;
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[tagged, dimension, metric]],
    );
  }
}

it("leaves a pivot over a pii customer out of get_page for a masked reader and shows the ids to a pii_reader", async () => {
  await withPivot(async () => {
    // The reader who may unmask is the control: the grid exists and shows ids.
    const reader = await call("pii_reader", "get_page", {
      path: "sales/pivot",
    });
    const real = JSON.stringify(reader.structuredContent);
    expect(real).toMatch(/cus_\d+/u);
    expect(real).toContain("| Total |");
    const masked = await call("viewer", "get_page", { path: "sales/pivot" });
    const text = JSON.stringify(masked);
    expect(text).not.toMatch(/cus_\d+/u);
    expect(text).not.toContain("| Total |");
  });
});

// The two ways in that take a caller's own query. Pages, exports, alerts and
// the rows behind a number take fields and filter values only.
it.each(["the MCP query tool", "the REST query route"])(
  "shows no value of a hidden measure through %s",
  async (way) => {
    const country = `${ORDERS}.shipping_country_code`;
    const hidden = `${ORDERS}.total_order_value_incl_vat`;
    const open = `explore { dimensions { k: ${country} } measures { z: ${ORDERS}.number_of_orders } }`;
    const steps = `${ORDERS} | group(${country}) | select(k: ${country}, z: ${hidden})`;
    const over = `case(when: ${hidden} > 300000, then: 1, else: null)`;
    const model = `model:${ORDERS}`;
    const before = await migrator.query<{ attrs: unknown }>(
      "select attrs from catalog_node where id = $1",
      [model],
    );
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs)
       values ($1, 'model', 'semantic', $2, $3::jsonb)
       on conflict (id) do update set attrs = excluded.attrs`,
      [
        model,
        ORDERS,
        JSON.stringify({
          measure_policy_tags: {
            total_order_value_incl_vat: ["pii"],
            number_of_orders: [],
          },
        }),
      ],
    );
    // Without it the catalog knows no such field, which is refused by itself.
    const dimension = await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', $2, '{}'::jsonb, array['ecommerce_sales'])
       on conflict (id) do nothing`,
      [`dimension:${country}`, country],
    );
    maskedPivot = true;
    app = appWith(audit);
    /** The refusal's code and rule, or the answer's records. */
    const ask = async (role: string, query: Record<string, unknown>) => {
      const body = { dataset: "ecommerce_sales", ...query };
      if (way === "the MCP query tool")
        return JSON.stringify(
          (await call(role, "query", body)).structuredContent,
        );
      const response = await send(
        "/api/v1/query",
        {
          method: "POST",
          headers: {
            cookie: identity(role).cookie,
            origin: BASE,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
        undefined,
        app,
      );
      return response.text();
    };
    try {
      expect(await ask("viewer", { aql: open })).toContain('"records"');
      for (const aql of [
        `${open}; ${steps}`,
        steps,
        `${open.slice(0, -2)} filters { ${country} != 'x\\' } }; ${steps}\n// ' } }`,
        `explore { dimensions { k: ${country} } measures { z: ${over} } }`,
        `explore { dimensions { k: ${country} } measures { z: sqrt(300000 - ${hidden}) } }`,
      ]) {
        const refused = await ask("viewer", { aql });
        expect(refused, aql).toMatch(
          /"(?:code|error)":"masked_field_(?:use|filter)"/u,
        );
        expect(refused, aql).not.toContain('"records"');
      }
      // The same text answers whoever may see the measure.
      expect(await ask("admin", { aql: `${open}; ${steps}` })).toContain(
        '"records"',
      );
      const value = await ask("viewer", {
        aql: open,
        input: {
          filters: [
            {
              field: country,
              operator: "is",
              values: [`x' }; ${steps}\u2028//`],
            },
          ],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      });
      expect(value).toMatch(/"(?:code|error)":"invalid_query"/u);
    } finally {
      maskedPivot = false;
      if (dimension.rowCount)
        await migrator.query("delete from catalog_node where id = $1", [
          `dimension:${country}`,
        ]);
      if (before.rows[0])
        await migrator.query(
          "update catalog_node set attrs = $2::jsonb where id = $1",
          [model, JSON.stringify(before.rows[0].attrs)],
        );
      else
        await migrator.query("delete from catalog_node where id = $1", [model]);
    }
  },
);

// The ceiling a project puts on its people's assistants
// (docs/specs/2026-12-23-what-an-assistant-may-do.md): the connector, mb and a
// declared app are asked about twice, their person in a browser once.
async function form(path: string, body: Record<string, string>, cookie = "") {
  const response = await send(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
      cookie,
    },
    body: new URLSearchParams(body),
  });
  expect(response.status, path).toBe(200);
  return response;
}
/** The token `mb login` gets, once the person said yes in their browser. */
async function mbToken(cookie: string): Promise<string> {
  const device = z
    .object({ device_code: z.string(), user_code: z.string() })
    .parse(
      await (
        await form("/api/auth/device/code", {
          client_id: CLI_CLIENT_ID,
          resource: API,
          scope: "metrics:read offline_access",
        })
      ).json(),
    );
  await form("/device", { user_code: device.user_code }, cookie);
  await form(
    "/device",
    { user_code: device.user_code, decision: "approve" },
    cookie,
  );
  const tokens = await form("/api/auth/oauth2/token", {
    client_id: CLI_CLIENT_ID,
    resource: API,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: device.device_code,
  });
  return z.object({ access_token: z.string() }).parse(await tokens.json())
    .access_token;
}
/** A declared app's token, and the app's name. */
async function appToken(cookie: string) {
  const portal = await declareApp();
  const granted = await approve(portal.client, cookie, "metrics:read", API);
  const exchanged = await redeem(
    portal.client,
    granted.code,
    granted.verifier,
    API,
  );
  expect(exchanged.status).toBe(200);
  return {
    name: portal.name,
    token: z.object({ access_token: z.string() }).parse(await exchanged.json())
      .access_token,
  };
}
const inBrowser = (role: string) => ({
  cookie: identity(role).cookie,
  origin: BASE,
});
const bearing = (token: string) => ({ authorization: `Bearer ${token}` });
async function status(
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) {
  const response = await send(
    `/api/v1${path}`,
    {
      ...(body !== undefined && {
        method: "POST",
        body: JSON.stringify(body),
      }),
      headers: { ...headers, "content-type": "application/json" },
    },
    undefined,
    app,
  );
  await response.text();
  return response.status;
}
async function under(ceiling: typeof authorizer, run: () => Promise<void>) {
  authorizer = ceiling;
  app = appWith(audit);
  try {
    await run();
  } finally {
    authorizer = shipped;
    app = appWith(audit);
  }
}
/** What a tool says of something withheld is what it says of something missing. */
async function expectMissing(tool: ReturnType<typeof cases>[number]) {
  const found = await call("viewer", tool.name, tool.args);
  const missing = await call("viewer", tool.name, tool.missing);
  if (tool.list) expect(found.structuredContent[tool.list]).toEqual([]);
  else expect(found.isError, tool.name).toBe(true);
  expect(found.structuredContent, tool.name).toEqual(missing.structuredContent);
}

it("keeps a dataset from an assistant in every tool and route that serves it, and not from its person", async () => {
  const served = cases().filter(
    ({ name }) => name !== "get_page" && name !== "get_report",
  );
  const routes: [string, unknown?][] = [
    [`/datasets/${fixture.sales}`],
    [`/metrics/${fixture.ask.netSales}`],
    [`/terms/${fixture.id.channel}`],
    [`/lineage/${fixture.id.netSales}?direction=up&level=column`],
    ["/query", { dataset: "ecommerce_sales", aql: SALES, limit: 2 }],
  ];
  const mb = bearing(await mbToken(identity("viewer").cookie));
  const portal = await appToken(identity("viewer").cookie);
  // The shipped ceiling holds nothing back.
  for (const tool of served)
    expect(
      Boolean((await call("viewer", tool.name, tool.args)).isError),
      tool.name,
    ).toBe(false);
  for (const headers of [inBrowser("viewer"), mb, bearing(portal.token)])
    for (const [path, body] of routes)
      expect(await status(path, headers, body), path).toBe(200);

  await under(createAuthorizer(ceilings.url("dataset")), async () => {
    for (const tool of served) await expectMissing(tool);
    for (const [path, body] of routes) {
      expect(await status(path, inBrowser("viewer"), body), path).toBe(200);
      for (const headers of [mb, bearing(portal.token)])
        expect(await status(path, headers, body), path).toBe(404);
    }
  });
  // An app its people use directly is them. A connector and mb never are.
  await under(
    createAuthorizer(ceilings.url("dataset"), {
      directApps: new Set([portal.name, "mb-cli"]),
    }),
    async () => {
      for (const [path, body] of routes) {
        expect(await status(path, bearing(portal.token), body), path).toBe(200);
        expect(await status(path, mb, body), path).toBe(404);
      }
    },
  );
});

it("keeps a page from an assistant in every tool and route that serves it, and not from its person", async () => {
  const path = `${fixture.prefix}/sales`;
  const mb = bearing(await mbToken(identity("viewer").cookie));
  const page = cases().find(({ name }) => name === "get_page");
  if (!page) throw new Error("No tool reads a page");
  expect(await status(`/pages/${path}`, mb)).toBe(200);
  await under(createAuthorizer(ceilings.url("page")), async () => {
    await expectMissing(page);
    expect((await call("viewer", "get_page")).structuredContent.pages).toEqual(
      [],
    );
    expect(await status(`/pages/${path}`, mb)).toBe(404);
    expect(await status(`/pages/${path}`, inBrowser("viewer"))).toBe(200);
  });
});

it("keeps a report from an assistant in every tool and route that serves it, and not from its person", async () => {
  const path = `${fixture.prefix}/sales.html`;
  const mb = bearing(await mbToken(identity("viewer").cookie));
  const report = cases().find(({ name }) => name === "get_report");
  if (!report) throw new Error("No tool reads a report");
  expect(await status(`/reports/${path}`, mb)).toBe(200);
  await under(createAuthorizer(ceilings.url("report")), async () => {
    await expectMissing(report);
    expect(
      (await call("viewer", "list_reports")).structuredContent.reports,
    ).toEqual([]);
    const found = await call("viewer", "search", {
      query: fixture.id.salesReport,
      kinds: ["report"],
    });
    expect(found.structuredContent.anchors).toEqual([]);
    const metric = await call("viewer", "get_metric", {
      name: fixture.ask.netSales,
    });
    expect(metric.isError).toBeUndefined();
    expect(JSON.stringify(metric)).not.toContain(fixture.id.salesReport);
    expect(await status(`/reports/${path}`, mb)).toBe(404);
    expect(await status(`/reports/${path}`, inBrowser("viewer"))).toBe(200);
  });
});

it("masks a tagged column for an assistant whose person sees it, and says so", async () => {
  const input = {
    dataset: "ecommerce_sales",
    aql: `explore { dimensions { c: ${CUSTOMER} } measures { n: count(${ORDERS}.order_id) } }`,
    limit: 20,
  };
  const inPerson = async () => {
    const response = await send(
      "/api/v1/query",
      {
        method: "POST",
        headers: {
          ...inBrowser("pii_reader"),
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      },
      undefined,
      app,
    );
    expect(response.status).toBe(200);
    return response.text();
  };
  await withPivot(async () => {
    const open = await call("pii_reader", "query", input);
    expect(JSON.stringify(open.structuredContent)).toMatch(/cus_\d+/u);
    await under(createAuthorizer(ceilings.url("tag")), async () => {
      const masked = await call("pii_reader", "query", input);
      expect(masked.isError).toBeUndefined();
      expect(JSON.stringify(masked)).not.toMatch(/cus_\d+/u);
      expect(masked.structuredContent.masked_fields).toEqual([
        expect.objectContaining({ field: "c", tag: "pii" }),
      ]);
      expect(await inPerson()).toMatch(/cus_\d+/u);
      // The page's pivot is left out for them, as for a person without the tag.
      const page = await call("pii_reader", "get_page", {
        path: "sales/pivot",
      });
      expect(JSON.stringify(page)).not.toMatch(/cus_\d+/u);
    });
  });
});

it("asks Cerbos nothing about an assistant without the second question, on every route and tool", async () => {
  const mb = await mbToken(identity("admin").cookie);
  const portal = await appToken(identity("admin").cookie);
  const cerbos = await countingCerbos();
  await under(cerbos.authorizer, async () => {
    const common = {
      pool: api,
      authorizer,
      audit,
      catalog: fixture.datasetCatalog,
      gitSha: fixture.gitSha,
    };
    const act = createAdminActions({
      baseUrl: new URL(BASE),
      authorizer,
      audit,
    });
    app = appWith(audit, authorizer, undefined, api, {
      connections: createConnections({ pool: api, access: auth.access, act }),
      auditRead: createAuditRead({ pool: api, act }),
      preferences: createPreferences({ pool: api, authorizer, audit }),
      modelProfiles: createModelProfiles({ ...common, allowAnonymous: false }),
      modelPreviews: createModelPreviews({ ...common, allowAnonymous: false }),
      quality: createQualityService({
        ...common,
        pages: {
          shell: { groups: [], filters: [], exports: [], csv: true },
          pages: [],
        },
      }),
      teamAlerts: createTeamAlerts({
        ...common,
        teams: ["viewer"],
        weekStarts: "monday",
        datasets: fixture.datasetCatalog,
        catalog: services.catalog,
      }),
      alertEditors: createAlertEditors({
        teams: ["viewer"],
        pool: api,
        authorizer,
        baseUrl: new URL(BASE),
      }),
    });

    const listed = await mcp(identity("admin").accessToken, {
      app,
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    const tools = z
      .object({
        result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
      })
      .parse(await listed.json())
      .result.tools.map(({ name }) => name);
    expect(tools.length).toBeGreaterThanOrEqual(TOOLS.length);
    const stored = await call("admin", "query", {
      dataset: "ecommerce_sales",
      aql: SALES,
    });
    for (const name of tools) {
      const known = [...cases(), ...cases(true)].filter(
        (tool) => tool.name === name,
      );
      for (const args of known.length > 0
        ? known.map((tool) => tool.args)
        : name === "get_query_page"
          ? [{ result_id: stored.structuredContent.result_id }]
          : [labelArgs(name)])
        await call("admin", name, args);
    }
    expect(cerbos.sent().map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["dataset", "page", "report", "assistant"]),
    );
    expect(unaccompanied(cerbos.sent())).toEqual([]);

    const reached = await walkRoutes({
      routes: app.routes,
      // What a parameter may name. Each is tried for every parameter.
      names: [
        fixture.sales,
        "ecommerce_sales",
        fixture.ask.netSales,
        fixture.id.netSales,
        fixture.id.channel,
        `${fixture.prefix}/sales`,
        `${fixture.prefix}/sales.html`,
        `${fixture.prefix}_fct_sales`,
        labelName(),
        tagName(),
        "viewer",
        randomUUID(),
      ],
      bodies: [{}, { dataset: "ecommerce_sales", aql: SALES, limit: 2 }],
      send: async (path, init) => {
        const asked = () => cerbos.checks.length + cerbos.plans.length;
        const before = asked();
        for (const token of [mb, portal.token]) {
          const response = await send(
            path,
            {
              ...init,
              headers: {
                ...bearing(token),
                "content-type": "application/json",
              },
            },
            undefined,
            app,
          );
          await response.arrayBuffer();
        }
        return asked() > before;
      },
    });
    // The walk is worth something only where it gets past the credential.
    expect(reached.length).toBeGreaterThan(10);
    expect(unaccompanied(cerbos.sent())).toEqual([]);
  });
}, 300_000);
