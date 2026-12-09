import { DEFAULT_UI, type Ui } from "../services/ui.js";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { startPolicyCerbos } from "../../test/policy-cerbos.js";
import { withApiKeys } from "../../test/service-account.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import type { Authorizer } from "../access/authorize.js";
import { createReportService } from "../services/reports.js";
import { deployRecordTypes } from "../db/migrate.js";
import { addRecordWriter, budgetType } from "../../test/records.js";
import type { Principal } from "../access/principal.js";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import pg from "pg";
import { seedCatalog, type Fixture } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  build,
  from,
  migrator,
  pool,
  signIn,
  BASE,
} from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuthorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { myMetricsAnswer, createMyMetrics } from "../services/my-metrics.js";
import { createCatalogService } from "../services/catalog.js";
import { createMetricValuesService } from "../services/metric-values.js";
import { createNotifications } from "../services/alert-checks.js";
import { createAlertService } from "../services/alerts.js";
import { createRecordService } from "../services/records.js";
import { createRecordStore } from "../services/record-store.js";
import { createPageService } from "../services/pages.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createSemanticEngine } from "../semantic/engine.js";

const built = build([]);
const authorizer = createAuthorizer(cerbosUrl());
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const pages: PageCatalog = {
  shell: { groups: [], filters: [], exports: [], csv: false },
  pages: [],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
let fixture: Fixture;
let app: ReturnType<typeof createApp>;
let store: ReturnType<typeof createRecordStore>;
function application(
  auth = built.auth,
  recordAuthorizer: Authorizer = authorizer,
  queryLimit = 1000,
  alertOverride?: Parameters<typeof createMyMetrics>[0]["alerts"],
  linkPages?: Parameters<typeof createMyMetrics>[0]["pageService"]["linkPages"],
) {
  const reads = {
    query: fixture.db.query.bind(fixture.db),
    connect: pool.connect.bind(pool),
  };
  const datasets = fixture.datasetCatalog;
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    catalog: datasets,
    audit,
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      authorizer,
      catalog: datasets,
      audit,
      reports: new Map(),
      projectRoot: fixture.project,
    }),
  });
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    authorizer,
    catalog: datasets,
    audit,
    limiter: createRateLimiter(pool, {
      limit: queryLimit,
      windowSeconds: 86400,
    }),
    engine: createSemanticEngine({
      anfraUrl: new URL("http://127.0.0.1:1"),
      timeoutMs: 30000,
      weekStarts: "monday",
    }),
    publicBaseUrl: new URL(BASE),
  });
  store = createRecordStore(reads, authorizer, pages);
  const myMetrics = createMyMetrics({
    pool: fixture.db,
    authorizer,
    datasets,
    audit,
    catalog,
    values: createMetricValuesService({
      catalog,
      queries,
      publicBaseUrl: new URL(BASE),
    }),
    alerts:
      alertOverride ??
      createAlertService({
        pool: reads,
        gitSha: fixture.gitSha,
        rules: pages.alert_rules,
        queries,
        catalog,
        datasets,
        authorizer,
        audit,
      }),
    notifications: createNotifications(reads, {
      ui: DEFAULT_UI,
      authorizer,
      datasets,
      audit,
      gitSha: fixture.gitSha,
    }),
    records: createRecordService({
      pool: reads,
      authorizer: recordAuthorizer,
      catalog: datasets,
      audit,
      recordTypes: pages.record_types,
      store,
    }),
    pages,
    pageService: {
      ...createPageService({
        pool: reads,
        pages,
        authorizer,
        catalog: datasets,
        catalogService: catalog,
        audit,
      }),
      ...(linkPages && { linkPages }),
    },
  });
  return createApp({
    pool,
    auth,
    apiKeys: apiKeyRuntime(pool),
    logger,
    gitSha: "test",
    myMetrics,
  });
}
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  pages.record_types = [];
  pages.actions = [];
  pages.alert_rules = [];
  app = application();
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  await auditPool.end();
});

it("requires its own credential", async () => {
  expect((await from(app, "/api/v1/me/metrics")).status).toBe(401);
});

it("returns an empty answer without ownership or follows and hides another person's metrics", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const otherCookie = await signIn(built, ["viewer"]);
  const other = await built.auth.api.getSession({
    headers: new Headers({ cookie: otherCookie }),
  });
  if (!other) throw new Error("Missing person");
  await fixture.db.query(
    "insert into metric_follower(metric_key,user_id) values($1,$2)",
    [fixture.ask.netSales, other.user.id],
  );
  await fixture.db.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,$3)",
    [fixture.ask.margin, other.user.email, other.user.id],
  );
  const response = await from(app, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    metrics: [],
    next_cursor: null,
    alerts_truncated: false,
  });
  const override = await from(
    app,
    `/api/v1/me/metrics?user_id=${other.user.id}`,
    { headers: { cookie } },
  );
  expect(override.status).toBe(400);
});

async function following(cookie: string, metrics: string[]) {
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  for (const metric of metrics)
    await fixture.db.query(
      "insert into metric_follower(metric_key,user_id) values($1,$2)",
      [metric, session.user.id],
    );
  return session.user;
}

it("leaves a followed and owned hidden-dataset metric out of REST", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const user = await following(cookie, [fixture.ask.margin]);
  await fixture.db.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,public.access_fold($2),$3)",
    [fixture.ask.margin, user.email, user.id],
  );
  const response = await from(app, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    metrics: [],
    next_cursor: null,
    alerts_truncated: false,
  });
});

it("refuses a service-account key with an audited deny", async () => {
  const account = await withApiKeys();
  const { key } = await account.make();
  const response = await from(
    application(account.built.auth),
    "/api/v1/me/metrics",
    { headers: { authorization: `Bearer ${key}` } },
  );
  expect(response.status).toBe(403);
  expect(
    (
      await pool.query(
        "select decision,status from audit_event where resource_kind='my_metrics' and principal_id=$1",
        [account.name],
      )
    ).rows,
  ).toContainEqual({ decision: "deny", status: "forbidden" });
});

it("pages owned metrics first and keeps unavailable values beside their reason", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const user = await following(cookie, [
    fixture.ask.netSales,
    fixture.ask.euSales,
  ]);
  await fixture.db.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,public.access_fold($2),$3)",
    [fixture.ask.netSales, user.email, user.id],
  );
  const first = await from(app, "/api/v1/me/metrics?limit=1", {
    headers: { cookie },
  });
  expect(first.status).toBe(200);
  const shape = myMetricsAnswer;
  const page = shape.parse(await first.json());
  expect(page.metrics).toMatchObject([
    {
      metric: fixture.ask.netSales,
      value: null,
      value_reason: "values_unavailable",
    },
  ]);
  expect(page.next_cursor).not.toBeNull();
  const next = await from(
    app,
    `/api/v1/me/metrics?limit=1&cursor=${String(page.next_cursor)}`,
    { headers: { cookie } },
  );
  expect(shape.parse(await next.json())).toMatchObject({
    metrics: [
      {
        metric: fixture.ask.euSales,
        value: null,
        value_reason: "values_unavailable",
      },
    ],
    next_cursor: null,
  });
});

async function notes(cookie: string, count: number, text = "A labelled note") {
  await following(cookie, [fixture.ask.netSales]);
  pages.record_types = [
    {
      name: "check_in_follow_up",
      attach: { metrics: "any", date: "point", narrow_by: [] },
      fields: [
        { name: "status", type: "choice", options: ["open", "done"] },
        { name: "text", type: "text", max: 60000 },
      ],
      edit: "role",
    },
  ];
  pages.alert_rules = [
    {
      name: "check_in_alert",
      metric: {
        metric: fixture.ask.netSales.split(".").at(-1) ?? "",
        dataset: fixture.sales,
      },
      when: { above: 0 },
      grain: "day",
      severity: "warning",
      notify: ["owner"],
      follow_up: { records: "check_in_follow_up", assign: "owner" },
    },
  ];
  await deployRecordTypes(roleUrl("migrator"), pages.record_types);
  app = application();
  const writer = await addRecordWriter(migrator);
  const principal: Principal = {
    kind: "person",
    id: writer.id,
    roles: ["admin"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
  };
  for (let index = 0; index < count; index++)
    await store.createRecord(
      principal,
      randomUUID(),
      "check_in_follow_up",
      {
        attach_metric: fixture.ask.netSales.split(".").at(-1) ?? "",
        attach_from: "2020-01-01",
      },
      { status: "open", text },
    );
}

it("caps open records and keeps free text inside labelled fields", async () => {
  const cookie = await signIn(built, ["viewer"]);
  await notes(cookie, 12);
  const response = await from(app, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  const metric = myMetricsAnswer.parse(await response.json()).metrics[0];
  expect(metric?.follow_ups).toHaveLength(10);
  expect(metric?.follow_ups_truncated).toBe(2);
  expect(metric?.follow_ups[0]).toMatchObject({
    fields: { text: "A labelled note", status: "open" },
  });
});

it("counts a followed metric's annotations in its notes and never its budget", async () => {
  const cookie = await signIn(built, ["viewer"]);
  await following(cookie, [fixture.ask.netSales]);
  const metric = fixture.ask.netSales.split(".").at(-1) ?? "";
  pages.record_types = [
    {
      name: "annotation",
      attach: { metrics: "any", date: "range", narrow_by: [] },
      fields: [{ name: "text", type: "text", max: 280 }],
      edit: "role",
    },
    budgetType([{ metric, dataset: fixture.sales }]),
  ];
  await deployRecordTypes(roleUrl("migrator"), pages.record_types);
  app = application();
  const writer = await addRecordWriter(migrator);
  const principal: Principal = {
    kind: "person",
    id: writer.id,
    roles: ["admin"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
  };
  // Eleven notes overlap the window, one more than an answer holds.
  for (let day = 10; day <= 20; day++)
    await store.createRecord(
      principal,
      randomUUID(),
      "annotation",
      {
        attach_metric: metric,
        attach_from: `2047-03-${String(day)}`,
        attach_to: `2047-03-${String(day)}`,
      },
      { text: `note ${String(day)}` },
    );
  // Budgets on the same metric and months, in open periods, are period
  // records of another type.
  for (const month of ["02", "03", "04"])
    await migrator.query(
      `with inserted as (
        insert into record(type,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
        values ('budget',$1,$2::date,($2::date + interval '1 month' - interval '1 day')::date,'month','{}',$3,'person')
        returning id
      ) insert into record_version(record_id,version,fields,author)
        select id,1,'{"value":10}'::jsonb,$3 from inserted`,
      [metric, `2047-${month}-01`, writer.id],
    );
  const response = await from(app, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  const answer = myMetricsAnswer.parse(await response.json()).metrics[0];
  const notes = (answer?.annotations ?? []) as { fields: unknown }[];
  expect(notes.map((note) => note.fields)).toEqual(
    Array.from({ length: 10 }, (_, index) => ({
      text: `note ${String(20 - index)}`,
    })),
  );
  expect(answer?.annotations_truncated).toBe(1);
});

it("refuses oversized notes with answer_too_large and audits the refusal", async () => {
  const cookie = await signIn(built, ["viewer"]);
  await notes(cookie, 4, "x".repeat(40000));
  const response = await from(app, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(400);
  expect(JSON.stringify(await response.json())).toContain("answer_too_large");
  expect(
    (
      await pool.query(
        "select decision,status from audit_event where resource_kind='my_metrics' and request_id=$1",
        [response.headers.get("x-request-id")],
      )
    ).rows,
  ).toEqual([{ decision: "deny", status: "answer_too_large" }]);
});

it("leaves follow-ups out when real Cerbos denies reading their type", async () => {
  const cookie = await signIn(built, ["viewer"]);
  await notes(cookie, 1);
  const visible = await from(app, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(
    myMetricsAnswer.parse(await visible.json()).metrics[0]?.follow_ups,
  ).toHaveLength(1);
  const state = resolve("../../.metrics_book/state");
  mkdirSync(state, { recursive: true });
  const directory = mkdtempSync(join(state, "check-in-policies-"));
  const policies = join(directory, "policies");
  cpSync(resolve("../../examples/ecommerce/access/policies"), policies, {
    recursive: true,
  });
  writeFileSync(
    join(policies, "record_type.yaml"),
    `apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: record_type
  version: default
  rules:
    - actions: [read]
      effect: EFFECT_ALLOW
      roles: [admin]
`,
  );
  let cerbos: ReturnType<typeof startPolicyCerbos> | undefined;
  try {
    cerbos = startPolicyCerbos({ policies });
    const response = await from(
      application(built.auth, createAuthorizer(cerbos.url)),
      "/api/v1/me/metrics",
      { headers: { cookie } },
    );
    expect(response.status).toBe(200);
    expect(
      myMetricsAnswer.parse(await response.json()).metrics[0],
    ).toMatchObject({ follow_ups: [], follow_ups_truncated: 0 });
    expect(
      (
        await pool.query(
          "select decision,status from audit_event where resource_kind='record_read' and request_id=$1",
          [response.headers.get("x-request-id")],
        )
      ).rows,
    ).toContainEqual({ decision: "deny", status: "record_type_not_found" });
  } finally {
    cerbos?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps read alerts open, omits recovered ones, and checks each rule once", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const user = await following(cookie, [fixture.ask.netSales]);
  const rule = "check_in_alert";
  const period = "2026-11-01";
  const link = "/catalog/metrics/" + fixture.ask.netSales.replace(".", "/");
  const [dataset, metric] = fixture.ask.netSales.split(".");
  if (!dataset || !metric) throw new Error("Invalid fixture metric");
  await fixture.db.query(
    "update catalog_node set attrs=attrs || jsonb_build_object('semantic_source_digest',repeat('a',64)) where id=$1",
    [`dataset:${dataset}`],
  );
  await fixture.db.query(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link,read_at,catalog_sync_id,semantic_source_digest)
    select $1,$2,'warning',$3,notice.period,notice."group",99,false,$4,notice.read_at,
      (select id from catalog_sync where git_sha=$5 and status='passed'),repeat('a',64)
    from (values
      ('2026-11-01'::date,'{"country":"DK","channel":"store"}'::jsonb,now()),
      ('2026-11-01'::date,'{"country":"SE","channel":"web"}'::jsonb,null),
      ('2026-10-01'::date,'{"country":"NO","channel":"web"}'::jsonb,null)
    ) notice(period,"group",read_at)`,
    [user.id, rule, fixture.ask.netSales, link, fixture.gitSha],
  );
  const evaluated: string[][] = [];
  const tested = application(built.auth, authorizer, 1000, {
    currentWindows: () => [{ rule, metric: fixture.ask.netSales, period }],
    evaluate: (_principal, names) => {
      evaluated.push([...names]);
      return Promise.resolve([
        {
          rule,
          metric: { dataset, metric },
          severity: "warning",
          format: null,
          when: { above: 10 },
          period: { start: period, end: "2026-11-02" },
          groups: [
            {
              by: { channel: "store", country: "DK" },
              value: "12",
              compared: null,
              change: null,
              triggered: true,
            },
            {
              by: { channel: "web", country: "SE" },
              value: "9",
              compared: null,
              change: null,
              triggered: false,
            },
            {
              by: { channel: "web", country: "NO" },
              value: "12",
              compared: null,
              change: null,
              triggered: true,
            },
          ],
        },
      ]);
    },
  });
  const response = await from(tested, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  const answer = myMetricsAnswer.parse(await response.json());
  expect(answer.alerts_truncated).toBe(false);
  expect(answer.metrics[0]?.alerts).toHaveLength(1);
  const active = answer.metrics[0]?.alerts[0];
  expect(active).toMatchObject({
    group: { country: "DK", channel: "store" },
    value: "12",
  });
  expect(active?.read_at).not.toBeNull();
  expect(evaluated).toEqual([[rule]]);
  expect(
    (
      await pool.query(
        "select decision from audit_event where resource_kind='notifications' and request_id=$1",
        [response.headers.get("x-request-id")],
      )
    ).rows,
  ).toEqual([{ decision: "allow" }]);
});

it("caps current alert receipts at one page regardless of inbox read state", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const user = await following(cookie, [fixture.ask.netSales]);
  const rule = "check_in_alert";
  const period = "2026-11-01";
  const [dataset, metric] = fixture.ask.netSales.split(".");
  if (!dataset || !metric) throw new Error("Invalid fixture metric");
  await fixture.db.query(
    "update catalog_node set attrs=attrs || jsonb_build_object('semantic_source_digest',repeat('a',64)) where id=$1",
    [`dataset:${dataset}`],
  );
  await fixture.db.query(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link,read_at,catalog_sync_id,semantic_source_digest)
    select $1,$2,'warning',$3,$4,jsonb_build_object('entry',entry::text),false,
      '/catalog/metrics/' || replace($3,'.','/'),case when entry%2=0 then now() end,
      (select id from catalog_sync where git_sha=$5 and status='passed'),repeat('a',64)
    from generate_series(1,151) entry`,
    [user.id, rule, fixture.ask.netSales, period, fixture.gitSha],
  );
  const tested = application(built.auth, authorizer, 1000, {
    currentWindows: () => [{ rule, metric: fixture.ask.netSales, period }],
    evaluate: () =>
      Promise.resolve([
        {
          rule,
          metric: { dataset, metric },
          severity: "warning",
          format: null,
          when: { above: 10 },
          period: { start: period, end: "2026-11-02" },
          groups: Array.from({ length: 151 }, (_, index) => ({
            by: { entry: String(index + 1) },
            value: "12",
            compared: null,
            change: null,
            triggered: true,
          })),
        },
      ]),
  });
  const response = await from(tested, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  const answer = myMetricsAnswer.parse(await response.json());
  expect(answer.alerts_truncated).toBe(true);
  expect(answer.metrics[0]?.alerts).toHaveLength(50);
});

it("omits a legacy notification whose saved number has no catalog generation", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const user = await following(cookie, [fixture.ask.netSales]);
  await fixture.db.query(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link)
    values($1,'withheld_alert','warning',$2,'2026-11-01','{}',987654321.125,false,
      '/catalog/metrics/' || replace($2,'.','/'))`,
    [user.id, fixture.ask.netSales],
  );
  const tested = application(built.auth, authorizer, 1000, {
    currentWindows: () => [
      {
        rule: "withheld_alert",
        metric: fixture.ask.netSales,
        period: "2026-11-01",
      },
    ],
    evaluate: () => {
      throw new Error("Withheld notice must not be evaluated");
    },
  });
  const response = await from(tested, "/api/v1/me/metrics", {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  const answer = myMetricsAnswer.parse(await response.json());
  expect(answer.metrics[0]?.alerts).toEqual([]);
  expect(JSON.stringify(answer)).not.toContain("987654321.125");
  expect(JSON.stringify(answer)).not.toContain("withheld_alert");
});

it("stops value attempts after a rate refusal and keeps every metric", async () => {
  const cookie = await signIn(built, ["viewer"]);
  await following(cookie, [fixture.ask.netSales, fixture.ask.euSales]);
  const values = {
    date: "dates.calendar_date",
    periods: ["28d"],
    period: "28d",
    grain: "auto",
    compare: "last_year",
    breakdowns: {},
    breakdown: "none",
    matures_after_days: 0,
  };
  await fixture.db.query(
    "update catalog_node set attrs=attrs || jsonb_build_object('values',$2::jsonb) where id=any($1::text[])",
    [[fixture.id.netSales, fixture.id.euSales], JSON.stringify(values)],
  );
  const response = await from(
    application(built.auth, authorizer, 0),
    "/api/v1/me/metrics",
    { headers: { cookie } },
  );
  expect(response.status).toBe(200);
  const answer = myMetricsAnswer.parse(await response.json());
  expect(answer.metrics).toHaveLength(2);
  expect(
    answer.metrics.every(
      (metric) =>
        metric.value === null && metric.value_reason === "rate_limited",
    ),
  ).toBe(true);
  expect(
    (
      await pool.query(
        "select q.status from audit_event q join audit_event parent on q.request_id::text=parent.resource_id where q.action='query' and q.status='rate_limited' and parent.action='link_query' and parent.request_id=$1",
        [response.headers.get("x-request-id")],
      )
    ).rows,
  ).toHaveLength(1);
});

it("links a followed metric's pages to our screen, the project's template, or nothing with pages off", async () => {
  const cookie = await signIn(built, ["viewer"]);
  await following(cookie, [fixture.ask.netSales]);
  const [dataset = "", metric = ""] = fixture.ask.netSales.split(".");
  pages.alert_rules = [
    {
      name: "sales_watch",
      metric: { dataset, metric },
      when: { below: 100 },
      grain: "day",
      severity: "warning",
      notify: ["owner"],
    },
  ];
  // A page that mentions the metric through its alerts block.
  const linkPages = () =>
    Promise.resolve([
      {
        path: "sales/weekly overview",
        title: "Weekly",
        sections: [{ blocks: [{ alerts: { rules: ["sales_watch"] } }] }],
      },
    ]);
  const pagesOf = async (ui: Ui) => {
    pages.shell.ui = ui;
    const response = await from(
      application(built.auth, authorizer, 1000, undefined, linkPages),
      "/api/v1/me/metrics",
      { headers: { cookie } },
    );
    expect(response.status).toBe(200);
    return myMetricsAnswer.parse(await response.json()).metrics[0]?.pages;
  };
  try {
    expect(await pagesOf(DEFAULT_UI)).toEqual([
      "/pages/sales/weekly%20overview",
    ]);
    expect(
      await pagesOf({
        ...DEFAULT_UI,
        sections: { off: ["pages"] },
        links: { page: "https://bi.example.com/p/{path}" },
      }),
    ).toEqual(["https://bi.example.com/p/sales/weekly%20overview"]);
    expect(
      await pagesOf({ ...DEFAULT_UI, sections: { off: ["pages"] } }),
    ).toEqual([]);
  } finally {
    delete pages.shell.ui;
  }
});
