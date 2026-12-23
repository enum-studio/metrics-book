import { DEFAULT_UI } from "../services/ui.js";
import type { DatasetCatalog } from "../services/query.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { ANONYMOUS_LIMITS } from "../config.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import { databaseRateLimitStorage } from "../http/rate-limit-storage.js";
import {
  createReportPreviews,
  pagePreviewSource,
} from "../services/report-previews.js";
import { Hono } from "hono";
import { alertFixture, RULE } from "../../test/alerts-fixture.js";
import {
  BASE,
  from,
  pool,
  migrator,
  signIn,
} from "../../test/service-account.js";
import pg from "pg";
import { fixtureSemanticDigest } from "../../test/anfra-fixture.js";
import { publishRecordRowPolicy } from "../../test/records.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { policiesBefore } from "../../test/policies-before.js";
import { logger } from "../../test/log-sink.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { maskCell, maskingKey, tagPolicy } from "../services/masking.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createApp } from "../app.js";
import { createMetricOwners } from "../services/metric-owners.js";
import { createRecordService } from "../services/records.js";
import { createRecordStore } from "../services/record-store.js";
import { clockDays } from "../services/clock-days.js";
import { createPageService } from "../services/pages.js";
import { createPageExports } from "../services/page-exports.js";
import { createSearchService } from "../services/search.js";
import { createRateLimiter } from "../services/rate-limit.js";
import type { Principal } from "../access/principal.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createPageExportRender } from "../auth/page-export-render.js";
import { createPageRead, pagePlanAnswer } from "../services/page-read.js";
import type { QueryService } from "../services/query.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

let fixture: Awaited<ReturnType<typeof alertFixture>>;
const MASKING_KEY = maskingKey("5e".repeat(32));
let closeFixture: (() => Promise<void>) | undefined;
let cookie: string;
const pages: PageCatalog = {
  shell: {
    groups: [],
    filters: [
      { name: "channel", kind: "dimension", dimension: "orders.channel" },
    ],
    exports: ["pdf", "pptx", "png"],
    csv: true,
  },
  pages: [
    {
      path: "sales/overview",
      title: "Sales",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Sales",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: ["channel"],
      exports: ["pdf", "pptx", "png"],
      csv: true,
      sections: [{ blocks: [{ kpi_tiles: { metrics: [RULE.metric] } }] }],
    },
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
function application(
  authorizer = createAuthorizer(cerbosUrl()),
  options: {
    auth?: typeof fixture.built.auth;
    now?: () => Date;
    previews?: boolean;
    rowRules?: DatasetCatalog["rowRules"];
    /** The semantic digest the API was built with, which a published row policy must match. */
    semanticSourceDigest?: string;
    /** Sees each query the page read runs, as it runs it. */
    onRead?: (input: Parameters<QueryService["queryDataset"]>[1]) => void;
  } = {},
) {
  const runtime = fixture.withAuthorizer(authorizer, pages.alert_rules);
  const datasets = options.rowRules
    ? {
        ...runtime.datasets,
        rowRules: options.rowRules,
        ...(options.semanticSourceDigest !== undefined && {
          semanticSourceDigest: options.semanticSourceDigest,
        }),
      }
    : runtime.datasets;
  const pageService = createPageService({
    pool,
    pages,
    authorizer,
    audit: fixture.audit,
    catalog: datasets,
    catalogService: runtime.catalog,
    // An export takes its day from the page.
    days: clockDays(options.now),
  });
  const pageExports = createPageExports({
    ui: DEFAULT_UI,
    gitSha: "test",
    metricCatalog: runtime.catalog,
    alertRules: pages.alert_rules,
    now: options.now,
    pool,
    datasets,
    pageService,
    authorizer,
    audit: fixture.audit,
    pageMarkdown: () => Promise.reject(new Error("PDF must not use Markdown")),
  });
  const onRead = options.onRead;
  return createApp({
    pool,
    auth: options.auth ?? fixture.built.auth,
    pageRead: createPageRead({
      pages: pageService,
      catalog: runtime.catalog,
      queries:
        onRead === undefined
          ? runtime.queries
          : {
              weekStarts: runtime.queries.weekStarts,
              queryDataset: (principal, input, context) => {
                onRead(input);
                return runtime.queries.queryDataset(principal, input, context);
              },
            },
      datasets,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    }),
    ...(options.previews && {
      pagePreviews: createReportPreviews(
        {
          pool,
          reports: new Map(),
          catalog: datasets,
          authorizer,
          audit: fixture.audit,
          logger,
          limiter: createRateLimiter(pool, {
            limit: 1000,
            windowSeconds: 86400,
          }),
          gitSha: "test",
          anonymousLimits: databaseRateLimitStorage(pool, logger),
        },
        pagePreviewSource(pages, ["viewer"]),
      ),
    }),
    logger,
    gitSha: "test",
    pageService,
    pageExports,
    recordService: createRecordService({
      pool,
      authorizer,
      catalog: datasets,
      audit: fixture.audit,
      queries: runtime.queries,
      recordTypes: pages.record_types,
      store: createRecordStore(pool, authorizer, pages),
      maskingKey: MASKING_KEY,
    }),
    alertService: runtime.service,
    metricOwners: createMetricOwners({
      pool,
      logger,
      authorizer,
      baseUrl: new URL(BASE),
      catalog: datasets,
    }),
    queries: runtime.queries,
    catalog: runtime.catalog,
    search: createSearchService({
      pool,
      authorizer,
      audit: fixture.audit,
      catalog: datasets,
      reports: { visibleReportIds: () => Promise.resolve([]) },
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      embedder: null,
    }),
  });
}
const queued = z.object({ export_id: z.uuid(), status: z.literal("pending") });
async function queue(
  format = "pdf",
  app = application(),
  filters: Record<string, string[]> = { channel: ["web"] },
  session = cookie,
  /** A picture's own request: its block, width and theme. */
  picture: Record<string, unknown> = {},
) {
  const response = await from(app, "/api/v1/pages/sales/overview/export", {
    method: "POST",
    headers: {
      cookie: session,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ format, filters, ...picture }),
  });
  expect(response.status).toBe(202);
  return { app, ...queued.parse(await response.json()) };
}
async function claim(id: string) {
  const result = await migrator.query<{ grant: unknown }>(
    "select public.page_export_claim($1) as grant",
    [id],
  );
  return z.object({ grant: z.string() }).parse(result.rows[0]?.grant).grant;
}
beforeAll(async () => {
  fixture = await alertFixture();
  closeFixture = () => fixture.close();
  cookie = await signIn(fixture.built, ["viewer"]);
}, 180_000);
// One person queues three file exports at a time: a test's own stay behind it,
// so the next test starts with none waiting.
afterEach(async () => {
  await migrator.query(
    "update page_export set status='failed',reason='render_failed' where status in ('pending','running')",
  );
});

afterAll(async () => {
  await closeFixture?.();
});

it.each(["pdf", "pptx"])(
  "refuses a %s whose filters do not fit its address, and queues nothing",
  async (format) => {
    const count = async () =>
      (await migrator.query("select id from page_export")).rows.length;
    const denied = async () =>
      (
        await migrator.query(
          "select id from audit_event where action='export' and resource_id='page:sales/overview' and decision='deny' and status='pages.filters_too_long'",
        )
      ).rows.length;
    const before = await count();
    const deniedBefore = await denied();
    const response = await from(
      application(),
      "/api/v1/pages/sales/overview/export",
      {
        method: "POST",
        headers: {
          cookie,
          origin: BASE,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          format,
          filters: { channel: ["web", "x".repeat(2048)] },
        }),
      },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "pages.filters_too_long",
      field: "filters",
    });
    expect(await count()).toBe(before);
    expect(await denied()).toBe(deniedBefore + 1);
  },
);

it.each(["pdf", "pptx"])(
  "consumes a %s grant once and refuses an expired grant",
  async (format) => {
    const render = createPageExportRender(fixture.built.auth);
    const first = await queue(format);
    const grant = await claim(first.export_id);
    expect((await render.exchange(grant)).access_token).toMatch(/^mb_pr_/u);
    await expect(render.exchange(grant)).rejects.toMatchObject({ status: 401 });
    const second = await queue(format);
    const expired = await claim(second.export_id);
    await migrator.query(
      "update page_export set grant_expires_at=now()-interval '1 second' where id=$1",
      [second.export_id],
    );
    await expect(render.exchange(expired)).rejects.toMatchObject({
      status: 401,
    });
  },
);

it.each(["pdf", "pptx"])(
  "binds the %s bearer to its page, filters and read paths",
  async (format) => {
    const { app, export_id } = await queue(format);
    const render = createPageExportRender(fixture.built.auth);
    const { access_token } = await render.exchange(await claim(export_id));
    const headers = { authorization: `Bearer ${access_token}` };
    const probe = new Hono();
    probe.get("/page-preview", async (c) =>
      c.json(await render.authenticate(c, access_token)),
    );
    const search = new URLSearchParams({
      path: "sales/overview",
      theme: "light",
      export: format,
      filters: JSON.stringify({ channel: ["web"] }),
    });
    expect(
      (await probe.request(`/page-preview?${search.toString()}`)).status,
    ).toBe(200);
    search.set("filters", JSON.stringify({ channel: ["shop"] }));
    expect(
      (await probe.request(`/page-preview?${search.toString()}`)).status,
    ).toBe(401);
    for (const path of [
      "/pages/sales/overview",
      "/api/v1/pages/finance/private",
      "/api/v1/datasets/ecommerce_profit",
      "/api/v1/metrics/metric%3Aecommerce_profit.total_expected_contribution_profit_excl_vat",
      `/api/v1/metrics/metric%3A${RULE.metric.dataset}.${RULE.metric.metric}%2Fowners`,
      `/api%2Fv1%2Fmetrics%2Fmetric%3A${RULE.metric.dataset}.${RULE.metric.metric}`,
      "/api/v1/metrics/%E0%A4%A",
      "/api/auth/get-session",
    ])
      expect((await from(app, path, { headers })).status).toBe(401);
    // The web client reads a metric by its id; both spellings reach the
    // same in-scope definition.
    for (const path of [
      `/api/v1/metrics/${RULE.metric.dataset}.${RULE.metric.metric}`,
      `/api/v1/metrics/metric%3A${RULE.metric.dataset}.${RULE.metric.metric}`,
    ])
      expect((await from(app, path, { headers })).status).toBe(200);
    for (const path of [
      "/api/v1/actions/send/run",
      "/api/v1/pages/sales/overview/export",
      "/api/v1/records/note",
    ])
      expect((await from(app, path, { method: "POST", headers })).status).toBe(
        401,
      );
    // Without the export's own filter, or with it in a group a row need not match.
    const own = { field: "orders.channel", operator: "is", values: ["web"] };
    for (const filters of [undefined, [{ or: [{ filters: [own] }] }]]) {
      const query = await from(app, "/api/v1/query", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          dataset: "ecommerce_sales",
          aql: "explore { measures { total_net_sales_excl_vat } }",
          ...(filters && {
            input: { filters, conditions: [], sorts: [], dateDrills: [] },
          }),
        }),
      });
      expect(query.status).toBe(401);
    }
  },
);

it("hides another person's export and rechecks current page permission", async () => {
  const { app, export_id } = await queue();
  const other = await signIn(fixture.built, ["viewer"]);
  expect(
    (
      await from(app, `/api/v1/page-exports/${export_id}`, {
        headers: { cookie: other },
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await from(app, `/api/v1/page-exports/${export_id}`, {
        headers: { cookie },
      })
    ).status,
  ).toBe(202);
});

const FAMILY = "sales/family";
const SUB = `${FAMILY}/by-market`;
/** A page family whose sub page lists a role its parent lacks. */
function familyPages(
  parentAudience: PageCatalog["pages"][number]["audience"],
  subAudience: PageCatalog["pages"][number]["audience"],
): PageCatalog["pages"] {
  return [
    { path: FAMILY, parent: null, subpages: [SUB], audience: parentAudience },
    { path: SUB, parent: FAMILY, subpages: [], audience: subAudience },
  ].map((family) => ({
    ...family,
    title: family.path,
    subtitle: "",
    tab: family.path,
    kind: "dashboard" as const,
    layout_definition: STANDARD_LAYOUT,
    parameter: null,
    dimension: null,
    filters: [],
    exports: ["pdf" as const, "pptx" as const],
    csv: true,
    sections: [{ blocks: [{ prose: { text: "Family" } }] }],
  }));
}
/** Runs body with the family in the catalog, removing it afterwards. */
async function withFamily(
  family: PageCatalog["pages"],
  body: () => Promise<void>,
) {
  const before = pages.pages;
  pages.pages = [...before, ...family];
  try {
    await body();
  } finally {
    pages.pages = before;
  }
}
const PARENT_EXPORT_DENIED = `
    - actions: [export]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.attr.path == "${FAMILY}"
`;
const exportSub = (app: ReturnType<typeof application>, format: string) =>
  from(app, `/api/v1/pages/${SUB}/export`, {
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ format, filters: {} }),
  });

describe("a sub page whose parent the person may not export", () => {
  const policies = policiesBefore({
    denied: { "page.yaml": PARENT_EXPORT_DENIED },
  });

  it.each(["pdf", "pptx"])(
    "queues no %s of a sub page whose parent the person may not export",
    async (format) => {
      await withFamily(familyPages("everyone", "everyone"), async () => {
        const app = application(createAuthorizer(policies.url("denied")));
        const response = await exportSub(app, format);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: "forbidden" });
        expect(
          (
            await pool.query(
              "select decision from audit_event where request_id=$1 and action='export'",
              [response.headers.get("x-request-id")],
            )
          ).rows,
        ).toEqual([{ decision: "deny" }]);
        expect(
          (
            await migrator.query(
              "select id from page_export where page=$1 and format=$2",
              [SUB, format],
            )
          ).rows,
        ).toEqual([]);
        // The same family exports once the parent allows it.
        expect((await exportSub(application(), format)).status).toBe(202);
      });
    },
  );

  it("refuses a queued sub page export once its parent's export is withdrawn", async () => {
    await withFamily(familyPages("everyone", "everyone"), async () => {
      const queuedApp = application();
      const response = await exportSub(queuedApp, "pdf");
      expect(response.status).toBe(202);
      const { export_id } = queued.parse(await response.json());
      const poll = (app: ReturnType<typeof application>) =>
        from(app, `/api/v1/page-exports/${export_id}`, {
          headers: { cookie },
        });
      expect((await poll(queuedApp)).status).toBe(202);
      const withdrawn = await poll(
        application(createAuthorizer(policies.url("denied"))),
      );
      const missing = await from(
        queuedApp,
        `/api/v1/page-exports/${randomUUID()}`,
        { headers: { cookie } },
      );
      expect(withdrawn.status).toBe(404);
      expect(await withdrawn.json()).toEqual(await missing.json());
      expect(
        (
          await pool.query(
            "select decision from audit_event where request_id=$1 and action='export'",
            [withdrawn.headers.get("x-request-id")],
          )
        ).rows,
      ).toEqual([{ decision: "deny" }]);
    });
  });
});

it("serves a sub page's preview only as a role its parent's audience lists", async () => {
  const session = await signIn(fixture.built, ["viewer", "finance_viewer"]);
  const run = randomUUID();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZfoAAAAASUVORK5CYII=",
    "base64",
  );
  const store = (role: string) =>
    migrator.query(
      "insert into page_preview(page_path,role,theme,png,sha256,rendered_at,run_id,catalog_datasets) values($1,$2,'light',$3,$4,now(),$5,'{scope:page-alerts-v1}')",
      [SUB, role, png, createHash("sha256").update(png).digest("hex"), run],
    );
  await withFamily(
    familyPages(["finance_viewer"], ["viewer", "finance_viewer"]),
    async () => {
      const get = () =>
        from(
          application(undefined, { previews: true }),
          `/api/v1/pages/${SUB}/preview?theme=light`,
          { headers: { cookie: session } },
        );
      try {
        await migrator.query(
          "insert into run(id,job,trigger,git_sha,started_at,finished_at,status) values($1,'chain','manual','test',now(),now(),'passed')",
          [run],
        );
        // viewer is first in the sub page's audience, but the parent's
        // audience lacks it, so its rendering is never served.
        await store("viewer");
        expect((await get()).status).toBe(404);
        await store("finance_viewer");
        const served = await get();
        expect(served.status).toBe(200);
        expect(Buffer.from(await served.arrayBuffer())).toEqual(png);
      } finally {
        await migrator.query("delete from page_preview where page_path=$1", [
          SUB,
        ]);
      }
    },
  );
});

it("queues nothing when export audit fails", async () => {
  const before = await pool.query<{ count: string }>(
    "select count(*) from page_export",
  );
  const record = vi
    .spyOn(fixture.audit, "record")
    .mockRejectedValue(new Error("audit unavailable"));
  try {
    const app = application();
    const response = await from(app, "/api/v1/pages/sales/overview/export", {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ format: "pdf" }),
    });
    expect(response.status).toBe(503);
    expect((await pool.query("select count(*) from page_export")).rows).toEqual(
      before.rows,
    );
  } finally {
    record.mockRestore();
  }
});

describe("a policy that denies the declared dataset", () => {
  const policies = policiesBefore({
    denied: {
      "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
`,
    },
  });

  it("rechecks Cerbos when the narrowed bearer queries its declared dataset", async () => {
    const { export_id } = await queue();
    const render = createPageExportRender(fixture.built.auth);
    const { access_token } = await render.exchange(await claim(export_id));
    const app = application(createAuthorizer(policies.url("denied")));
    const response = await from(app, "/api/v1/query", {
      method: "POST",
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
        page_size: 1000,
        input: {
          filters: [
            { field: "orders.channel", operator: "is", values: ["web"] },
          ],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      }),
    });
    expect([403, 404]).toContain(response.status);
    const { rows } = await pool.query(
      "select decision from audit_event where dataset='ecommerce_sales' and decision='deny'",
    );
    expect(rows.length).toBeGreaterThan(0);
  });
});

it.each(["pdf", "pptx"])(
  "lets the %s bearer read its own page's read, with its filters and pinned dates, and nothing else",
  async (format) => {
    const reads: Parameters<QueryService["queryDataset"]>[1][] = [];
    const app = application(undefined, {
      onRead: (input) => reads.push(input),
    });
    const { export_id } = await queue(format, app);
    const render = createPageExportRender(fixture.built.auth);
    const { access_token } = await render.exchange(await claim(export_id));
    const headers = {
      authorization: `Bearer ${access_token}`,
      "content-type": "application/json",
    };
    const post = (path: string, body: unknown, method = "POST") =>
      from(app, path, { method, headers, body: JSON.stringify(body) });
    const own = { filters: { channel: ["web"] } };
    // Another page, a different method, an encoded or traversal path, a
    // suffix, and the export's own read with other filters or an entity.
    // (A client normalises a literal or %2E dot segment before sending.)
    const refused = [
      ["/api/v1/pages/finance/private/read", own, "POST"],
      ["/api/v1/pages/sales/overview/read", own, "PUT"],
      ["/api/v1/pages/sales%2Foverview/read", own, "POST"],
      ["/api/v1/pages/sales%252Foverview/read", own, "POST"],
      ["/api/v1/pages/finance/..%2Fsales/overview/read", own, "POST"],
      ["/api/v1/pages/finance/..%5Csales/overview/read", own, "POST"],
      ["/api/v1/pages/sales/overview/read/plan", own, "POST"],
      ["/api/v1/pages/sales/overview/read", {}, "POST"],
      [
        "/api/v1/pages/sales/overview/read",
        { filters: { channel: ["shop"] } },
        "POST",
      ],
      [
        "/api/v1/pages/sales/overview/read",
        { ...own, parameter: "web" },
        "POST",
      ],
      ["/api/v1/pages/sales/overview/read", { ...own, extra: true }, "POST"],
    ] as const;
    const statuses = [];
    for (const [path, body, method] of refused)
      statuses.push([path, (await post(path, body, method)).status]);
    expect(statuses).toEqual(refused.map(([path]) => [path, 401]));
    // The export's own read with its own body, under a Content-Type the
    // route would read as no filters at all.
    for (const type of ["text/plain", "application/json-seq"])
      expect(
        (
          await from(app, "/api/v1/pages/sales/overview/read", {
            method: "POST",
            headers: { ...headers, "content-type": type },
            body: JSON.stringify(own),
          })
        ).status,
      ).toBe(401);
    // And with no Content-Type at all, which the route also reads as {}.
    expect(
      (
        await from(app, "/api/v1/pages/sales/overview/read", {
          method: "POST",
          headers: { authorization: headers.authorization },
          body: JSON.stringify(own),
        })
      ).status,
    ).toBe(401);
    expect(reads).toEqual([]);
    const response = await post("/api/v1/pages/sales/overview/read", own);
    expect(response.status).toBe(200);
    const lines = (await response.text())
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line));
    expect(lines.at(-1)).toMatchObject({ done: true });
    // Each query ran as the export ran a block's own query: with its filters
    // and the dates the export pinned when it was asked for. (The fixture's
    // shell filter names no field of the dataset, so the engine refuses it,
    // as it refuses the block's own query.)
    expect(reads.length).toBeGreaterThan(0);
    const pinned = await pinnedConditions(export_id);
    for (const input of reads) {
      expect(input.input?.filters).toContainEqual({
        field: "orders.channel",
        operator: "is",
        values: ["web"],
      });
      const own = pinned.filter((entry) => entry.dataset === input.dataset);
      expect(own.length).toBeGreaterThan(0);
      expect(input.input?.conditions).toEqual(
        expect.arrayContaining(own.map((entry) => ({ expr: entry.condition }))),
      );
    }
  },
);

it("answers an unfiltered export's own page read as its own results, pinned", async () => {
  const reads: Parameters<QueryService["queryDataset"]>[1][] = [];
  const app = application(undefined, { onRead: (input) => reads.push(input) });
  const { export_id } = await queue("pdf", app, {});
  const render = createPageExportRender(fixture.built.auth);
  const { access_token } = await render.exchange(await claim(export_id));
  const response = await from(app, "/api/v1/pages/sales/overview/read", {
    method: "POST",
    headers: {
      authorization: `Bearer ${access_token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  expect(response.status).toBe(200);
  const lines = (await response.text())
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ done: true });
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines.slice(0, -1))
    expect(
      z
        .object({
          block: z.literal("0.0"),
          answer: z.object({ result_id: z.string() }),
        })
        .safeParse(line).success,
    ).toBe(true);
  const pinned = await pinnedConditions(export_id);
  for (const input of reads)
    expect(input.input?.conditions).toEqual(
      expect.arrayContaining(
        pinned
          .filter((entry) => entry.dataset === input.dataset)
          .map((entry) => ({ expr: entry.condition })),
      ),
    );
  // The answers are the export's own results, as a block's query's are.
  const results = await pool.query(
    "select 1 from query_result where page_export_id=$1",
    [export_id],
  );
  expect(results.rows.length).toBe(reads.length);
});

it("binds a picture's bearer to its one block, and a PDF's to none", async () => {
  const render = createPageExportRender(fixture.built.auth);
  const preview = async (
    access_token: string,
    format: string,
    block: string | undefined,
    theme: string,
    width = "343",
  ) => {
    const probe = new Hono();
    probe.get("/page-preview", async (c) =>
      c.json(await render.authenticate(c, access_token)),
    );
    const search = new URLSearchParams({
      path: "sales/overview",
      theme,
      export: format,
      filters: JSON.stringify({ channel: ["web"] }),
      ...(block === undefined ? {} : { block, width }),
    });
    return (await probe.request(`/page-preview?${search.toString()}`)).status;
  };
  const picture = await queue("png", application(), undefined, cookie, {
    block: "0.0",
    width: 343,
    theme: "dark",
  });
  const { access_token: pictured } = await render.exchange(
    await claim(picture.export_id),
  );
  expect(await preview(pictured, "png", "0.0", "dark")).toBe(200);
  // Another block, or none: the bearer draws the one block it was made for.
  expect(await preview(pictured, "png", "0.1", "dark")).toBe(401);
  expect(await preview(pictured, "png", undefined, "dark")).toBe(401);
  // Nor at another width than the one it was asked for.
  expect(await preview(pictured, "png", "0.0", "dark", "900")).toBe(401);
  const document = await queue("pdf");
  const { access_token: whole } = await render.exchange(
    await claim(document.export_id),
  );
  expect(await preview(whole, "pdf", undefined, "light")).toBe(200);
  expect(await preview(whole, "pdf", "0.0", "light")).toBe(401);
});

it("plans only the pictured block when the page is read under a picture's bearer", async () => {
  await withBlocks(
    [
      { kpi_tiles: { metrics: [RULE.metric] } },
      { kpi_tiles: { metrics: [RULE.metric], sparkline: false } },
    ],
    "year_to_date",
    async () => {
      const app = application(undefined, { now: NOW });
      const { export_id } = await queue("png", app, undefined, cookie, {
        block: "0.1",
        width: 900,
        theme: "light",
      });
      const render = createPageExportRender(fixture.built.auth);
      const { access_token } = await render.exchange(await claim(export_id));
      const response = await from(app, "/api/v1/pages/sales/overview/read", {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ filters: { channel: ["web"] } }),
      });
      expect(response.status).toBe(200);
      const lines = (await response.text())
        .split("\n")
        .filter((line) => line !== "")
        .map((line): unknown => JSON.parse(line));
      const parts = lines.slice(0, -1);
      expect(parts.length).toBeGreaterThan(0);
      for (const part of parts) expect(part).toMatchObject({ block: "0.1" });
    },
  );
});

it("refuses a fourth queued file export for one person, and counts only theirs", async () => {
  const app = application();
  const mine = await signIn(fixture.built, ["viewer"]);
  const first = await queue("pdf", app, undefined, mine);
  await queue("png", app, undefined, mine, {
    block: "0.0",
    width: 343,
    theme: "light",
  });
  await queue("pptx", app, undefined, mine);
  const ask = (session: string) =>
    from(app, "/api/v1/pages/sales/overview/export", {
      method: "POST",
      headers: {
        cookie: session,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({ format: "pdf", filters: { channel: ["web"] } }),
    });
  const refused = await ask(mine);
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).not.toBeNull();
  expect(await refused.json()).toMatchObject({
    error: "pages.export_too_many",
    field: "format",
  });
  const queuedByMine = async () =>
    (
      await migrator.query(
        "select 1 from page_export where requested_by=(select requested_by from page_export where id=$1)",
        [first.export_id],
      )
    ).rows.length;
  expect(await queuedByMine()).toBe(3);
  // The audit keeps the refusal as a denial, though the queue rolled back.
  const { rows: audited } = await migrator.query<{ decision: string }>(
    "select decision from audit_event where action='export' and resource_id='page:sales/overview' and status='pages.export_too_many' and principal_id=(select requested_by from page_export where id=$1)",
    [first.export_id],
  );
  expect(audited).toEqual([{ decision: "deny" }]);
  // Another person's downloads are their own.
  const other = await signIn(fixture.built, ["viewer"]);
  expect((await ask(other)).status).toBe(202);
  // A finished download frees a place.
  await migrator.query(
    "update page_export set status='failed',reason='render_failed' where id=$1",
    [first.export_id],
  );
  expect((await ask(mine)).status).toBe(202);
  // So does one whose render grant has run out: it can no longer be drawn.
  expect((await ask(mine)).status).toBe(429);
  await migrator.query(
    "update page_export set grant_expires_at=now()-interval '1 second' where id=(select id from page_export where requested_by=(select requested_by from page_export where id=$1) and status='pending' limit 1)",
    [first.export_id],
  );
  expect((await ask(mine)).status).toBe(202);
});

it("queues three of six file exports one person asks for at once", async () => {
  const app = application();
  const mine = await signIn(fixture.built, ["viewer"]);
  const statuses = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const response = await from(app, "/api/v1/pages/sales/overview/export", {
        method: "POST",
        headers: {
          cookie: mine,
          origin: BASE,
          "content-type": "application/json",
        },
        body: JSON.stringify({ format: "pdf", filters: { channel: ["web"] } }),
      });
      return response.status;
    }),
  );
  expect(statuses.sort()).toEqual([202, 202, 202, 429, 429, 429]);
});

it("keeps how a picture's reader has the block, and its renderer reads the page so", async () => {
  const session = await signIn(fixture.built, ["viewer", "finance_viewer"]);
  const other = {
    dataset: "ecommerce_profit",
    metric: "total_cost_of_goods_sold_excl_vat",
  };
  await withBlocks(
    [
      { trend: { metrics: [RULE.metric, other], annotations: false } },
      { trend: { metrics: [other, RULE.metric], annotations: false } },
    ],
    "year_to_date",
    async () => {
      const app = application(undefined, { now: NOW });
      const { export_id } = await queue(
        "png",
        app,
        {
          channel: ["web"],
          "trend.0.1.view": ["table"],
          "trend.0.1.metric": [`${RULE.metric.dataset}.${RULE.metric.metric}`],
        },
        session,
        { block: "0.1", width: 560, theme: "light" },
      );
      const { rows } = await migrator.query<{ filters: unknown }>(
        "select filters from page_export where id=$1",
        [export_id],
      );
      expect(rows[0]?.filters).toMatchObject({
        "trend.0.1.view": ["table"],
        "trend.0.1.metric": [`${RULE.metric.dataset}.${RULE.metric.metric}`],
      });
      const render = createPageExportRender(fixture.built.auth);
      const { access_token } = await render.exchange(await claim(export_id));
      const response = await from(app, "/api/v1/pages/sales/overview/read", {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ filters: rows[0]?.filters }),
      });
      expect(response.status).toBe(200);
    },
  );
});

it("refuses a page block whose dataset the export did not pin, and never queries it", async () => {
  const reads: Parameters<QueryService["queryDataset"]>[1][] = [];
  const app = application(undefined, { onRead: (input) => reads.push(input) });
  const { export_id } = await queue("pdf", app, {});
  const render = createPageExportRender(fixture.built.auth);
  const { access_token } = await render.exchange(await claim(export_id));
  // The page now draws a block on a dataset the export's query datasets
  // leave out, as when the page changed after the export was asked for.
  const { rows } = await pool.query<{ required_filters: unknown }>(
    "select required_filters from page_export where id=$1",
    [export_id],
  );
  const scopes = z
    .array(z.record(z.string(), z.unknown()))
    .parse(rows[0]?.required_filters)
    .map((entry) =>
      "query_datasets" in entry ? { ...entry, query_datasets: [] } : entry,
    );
  await migrator.query(
    "update page_export set required_filters=$2::jsonb where id=$1",
    [export_id, JSON.stringify(scopes)],
  );
  const response = await from(app, "/api/v1/pages/sales/overview/read", {
    method: "POST",
    headers: {
      authorization: `Bearer ${access_token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  expect(response.status).toBe(200);
  const lines = (await response.text())
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ done: true });
  const parts = lines.slice(0, -1);
  expect(parts.length).toBeGreaterThan(0);
  for (const line of parts)
    expect(line).toMatchObject({
      block: "0.0",
      error: { status: 403, code: "forbidden", field: "dataset" },
    });
  expect(reads).toEqual([]);
  const results = await pool.query(
    "select 1 from query_result where page_export_id=$1",
    [export_id],
  );
  expect(results.rows).toEqual([]);
});

it.each([
  ["names an entity", undefined, undefined],
  [
    "names and pictures an entity",
    "fct_orders_base__orders.sales_channel",
    undefined,
  ],
  // The file reads what its own tiles apply to, and no field of a tile it leaves out.
  ["names an entity and what a kept tile applies to", undefined, "pdf"],
  ["names an entity beside a left-out tile's rule", undefined, "png"],
] as const)(
  "%s with no row in the period, by the export's own recorded queries alone",
  async (_, image, tileIn) => {
    const dataset = RULE.metric.dataset;
    const key = "fct_orders_base__orders.order";
    const label = "fct_orders_base__orders.order_number";
    const [first] = pages.pages;
    if (!first) throw new Error("Missing test page");
    const page = {
      ...first,
      path: "orders/[order]",
      title: "Order",
      tab: "Order",
      parameter: "order",
      dimension: key,
      filters: [],
      // The label is first read from a dataset no block of the page reads.
      entity_datasets: ["ecommerce_profit", dataset],
      entity_label: {
        dimension: label,
        dataset: "ecommerce_profit",
        datasets: ["ecommerce_profit", dataset],
      },
      ...(image !== undefined && { header: { dataset, facts: [], image } }),
      ...(tileIn !== undefined && {
        header: { dataset, facts: [] },
        sections: [
          ...first.sections,
          {
            blocks: [
              {
                kpi_tiles: {
                  metrics: [
                    {
                      ...(tileIn === "pdf"
                        ? RULE.metric
                        : {
                            dataset: "ecommerce_profit",
                            metric: "total_cost_of_goods_sold_excl_vat",
                          }),
                      applies_when: {
                        field: "fct_orders_base__orders.sales_channel",
                        values: ["none-such"],
                        source: dataset,
                      },
                    },
                  ],
                  exports: [tileIn],
                },
              },
            ],
          },
        ],
      }),
    };
    pages.pages.push(page);
    onTestFinished(() => {
      pages.pages.splice(pages.pages.indexOf(page), 1);
    });
    const reads: Parameters<QueryService["queryDataset"]>[1][] = [];
    // Years after the sample's last order.
    const app = application(undefined, {
      now: () => new Date("2035-06-15T12:00:00Z"),
      onRead: (input) => reads.push(input),
    });
    const session = await signIn(fixture.built, ["viewer", "finance_viewer"]);
    const answered = z.object({
      result: z.object({ records: z.array(z.array(z.unknown())) }),
    });
    const post = (
      path: string,
      headers: Record<string, string>,
      body: object,
    ) =>
      from(app, path, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const orders = await post(
      "/api/v1/query",
      { cookie: session, origin: BASE },
      {
        dataset,
        aql: `explore { dimensions { key: ${key}, name: ${label}, picture: ${image ?? label} } }`,
        limit: 1,
        page_size: 1,
      },
    );
    const [order, number, picture] =
      answered.parse(await orders.json()).result.records[0] ?? [];
    if (typeof order !== "string") throw new Error("Expected an order");
    const queuedExport = await post(
      `/api/v1/pages/${encodeURIComponent(page.path)}/export`,
      { cookie: session, origin: BASE },
      { format: "pdf", filters: {}, parameter: order },
    );
    expect(queuedExport.status).toBe(202);
    const { export_id } = queued.parse(await queuedExport.json());
    const { rows } = await pool.query<{ required_filters: unknown }>(
      "select required_filters from page_export where id=$1",
      [export_id],
    );
    const recorded = z
      .array(z.unknown())
      .parse(rows[0]?.required_filters)
      .flatMap((entry) => {
        const parsed = z
          .object({
            entity_reads: z.array(
              z.object({
                dataset: z.string(),
                aql: z.string(),
                filters: z.array(z.unknown()),
              }),
            ),
          })
          .safeParse(entry);
        return parsed.success ? parsed.data.entity_reads : [];
      });
    // The export's own dataset, this order and no other filter: one query for the
    // name, and one for the picture where the header names one.
    const entity = { field: key, operator: "is", values: [order] };
    const applies =
      tileIn === "pdf"
        ? ", value_0: fct_orders_base__orders.sales_channel"
        : "";
    const named = `explore { dimensions { entity_key: ${key}, entity_name: ${label}${applies} } }`;
    const aqls = [
      named,
      ...(image === undefined
        ? []
        : [`explore { dimensions { entity_key: ${key}, value_0: ${image} } }`]),
    ];
    expect(recorded).toEqual(
      aqls.map((aql) => ({ dataset, aql, filters: [entity] })),
    );
    const render = createPageExportRender(fixture.built.auth);
    const { access_token } = await render.exchange(await claim(export_id));
    const bearer = { authorization: `Bearer ${access_token}` };
    const readOf = (parameter: string) =>
      post(
        `/api/v1/pages/orders/${encodeURIComponent(parameter)}/read`,
        bearer,
        { filters: {}, parameter },
      );
    expect((await readOf(`${order}0`)).status).toBe(401);
    const read = await readOf(order);
    expect(read.status).toBe(200);
    const parts = (await read.text())
      .split("\n")
      .filter((line) => line !== "")
      .flatMap((line) => {
        const parsed = z
          .object({
            block: z.literal("header"),
            part: z.string(),
            answer: answered,
          })
          .safeParse(JSON.parse(line));
        return parsed.success
          ? [[parsed.data.part, parsed.data.answer.result.records]]
          : [];
      });
    expect(Object.fromEntries(parts)).toEqual({
      entity: [
        [
          order,
          number,
          ...(tileIn === "pdf" ? [expect.anything() as unknown] : []),
        ],
      ],
      ...(image !== undefined && {
        image: [[order, picture]],
      }),
    });
    // The page's numbers keep the pinned dates, on the same dataset.
    const own = {
      filters: [entity],
      conditions: [],
      sorts: [],
      dateDrills: [],
    };
    for (const aql of aqls)
      expect(reads.find((each) => each.aql === aql)?.input).toEqual(own);
    const pinned = await pinnedConditions(export_id);
    expect(pinned.length).toBeGreaterThan(0);
    const others = reads.filter(({ aql }) => !aqls.includes(aql));
    expect(others.length).toBeGreaterThan(0);
    for (const each of others)
      expect(each.input?.conditions).toEqual(
        expect.arrayContaining(
          pinned.map((entry) => ({ expr: entry.condition })),
        ),
      );
    // The renderer sends the very same queries itself: they keep the period.
    for (const aql of aqls) {
      const direct = await post("/api/v1/query", bearer, {
        dataset,
        aql,
        input: own,
      });
      expect(direct.status).toBe(200);
      expect(answered.parse(await direct.json()).result.records).toEqual([]);
    }
  },
);

async function pinnedConditions(exportId: string) {
  const { rows } = await pool.query<{ required_filters: unknown }>(
    "select required_filters from page_export where id=$1",
    [exportId],
  );
  return z
    .array(z.unknown())
    .parse(rows[0]?.required_filters)
    .flatMap((entry) => {
      const parsed = z
        .object({ dataset: z.string(), condition: z.string() })
        .safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
}

it("pins the current and comparison dates before a browser can send AQL", async () => {
  const { export_id } = await queue();
  const { rows } = await pool.query<{ required_filters: unknown }>(
    "select required_filters from page_export where id=$1",
    [export_id],
  );
  const conditions = z
    .array(z.unknown())
    .parse(rows[0]?.required_filters)
    .flatMap((entry) => {
      const parsed = z
        .object({ dataset: z.string(), condition: z.string() })
        .safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  expect(
    conditions.find((entry) => entry.dataset === "ecommerce_sales")?.condition,
  ).toMatch(/>= @\d{4}-\d{2}-\d{2} and .* <= @\d{4}-\d{2}-\d{2}/u);
});

it("pins a windowed month trend to its own months and last year's, and no earlier day", async () => {
  const page = pages.pages[0];
  if (!page) throw new Error("Missing test page");
  const sections = page.sections;
  page.sections = [
    {
      blocks: [
        { trend: { metrics: [RULE.metric], grain: "month", window: 13 } },
      ],
    },
  ];
  try {
    const runtime = application(undefined, {
      now: () => new Date("2026-12-05T12:00:00Z"),
    });
    const { export_id } = await queue("pdf", runtime);
    const { rows } = await pool.query<{ required_filters: unknown }>(
      "select required_filters from page_export where id=$1",
      [export_id],
    );
    const condition = z
      .array(z.unknown())
      .parse(rows[0]?.required_filters)
      .flatMap((entry) => {
        const parsed = z
          .object({ dataset: z.string(), condition: z.string() })
          .safeParse(entry);
        return parsed.success && parsed.data.dataset === RULE.metric.dataset
          ? [parsed.data.condition]
          : [];
      })[0];
    if (condition === undefined) throw new Error("Missing pinned period");
    // The window, 13 months to today, and the same months a year earlier, to the
    // last complete day.
    expect(condition).toContain(">= @2025-12-01 and");
    expect(condition).toContain(">= @2024-12-01 and");
    expect(condition).toContain("<= @2025-12-04)");
    expect(condition).not.toContain("@2025-12-05");
    const earliest = [...condition.matchAll(/@(\d{4}-\d{2}-\d{2})/gu)]
      .map((match) => match[1] ?? "")
      .sort()[0];
    expect(earliest).toBe("2024-12-01");
    const latest = [...condition.matchAll(/@(\d{4}-\d{2}-\d{2})/gu)]
      .map((match) => match[1] ?? "")
      .sort()
      .at(-1);
    expect(latest).toBe("2026-12-05");
  } finally {
    page.sections = sections;
  }
});

const NOW = () => new Date("2026-12-05T12:00:00Z");
const NOTES = {
  name: "annotation",
  attach: {
    metrics: [RULE.metric],
    date: "point" as const,
    narrow_by: ["orders.channel"],
  },
  fields: [{ name: "text", type: "text" as const }],
  edit: "own" as const,
};

/** Draws `blocks` over the page's default `period`, restoring the page afterwards. */
async function withBlocks(
  blocks: PageCatalog["pages"][number]["sections"][number]["blocks"],
  period: string,
  run: () => Promise<void>,
) {
  const page = pages.pages[0];
  if (!page) throw new Error("Missing test page");
  const sections = page.sections;
  const shown = page.filters;
  const filters = pages.shell.filters;
  const types = pages.record_types;
  page.sections = [{ blocks }];
  page.filters = [...shown, "period"];
  pages.shell.filters = [
    ...filters,
    { name: "period", kind: "period", default: period },
  ];
  pages.record_types = [NOTES];
  try {
    await run();
  } finally {
    page.sections = sections;
    page.filters = shown;
    pages.shell.filters = filters;
    pages.record_types = types;
  }
}

/** Deploys the annotation type the pages' trends read their notes from, as `type` declares it. */
async function deployNotes(type: typeof NOTES = NOTES) {
  await migrator.query(
    "insert into record_type(name,attach,fields,edit,deployed_at) values($1,$2,$3,$4,now()) on conflict(name) do update set attach=excluded.attach",
    [
      type.name,
      JSON.stringify(type.attach),
      JSON.stringify(type.fields),
      type.edit,
    ],
  );
}

/**
 * Queues a PDF of the page as it stands and reads the export's notes for one
 * `from` day. `narrower` sends include_narrower=true, as the trend does;
 * `extra` appends keys after it.
 */
async function notesReader() {
  await deployNotes();
  const app = application(undefined, { now: NOW });
  const { export_id } = await queue("pdf", app);
  const render = createPageExportRender(fixture.built.auth);
  const { access_token } = await render.exchange(await claim(export_id));
  return async (
    day: string,
    narrower = false,
    extra: readonly (readonly [string, string])[] = [],
  ) => {
    const input = new URLSearchParams({
      metric: RULE.metric.metric,
      from: day,
      to: "2026-12-05",
      "narrow.orders.channel": "web",
      ...(narrower && { include_narrower: "true" }),
    });
    for (const [key, value] of extra) input.append(key, value);
    return (
      await from(app, `/api/v1/records/annotation?${input.toString()}`, {
        headers: { authorization: `Bearer ${access_token}` },
      })
    ).status;
  };
}

it("lets a trend shorter than the page period read its own notes, and the page's trend its own", async () => {
  await withBlocks(
    [
      { trend: { metrics: [RULE.metric], grain: "month", window: 6 } },
      { trend: { metrics: [RULE.metric], grain: "month" } },
    ],
    "year_to_date",
    async () => {
      const read = await notesReader();
      // The window's six months start in July; the page's year starts in January.
      for (const narrower of [false, true]) {
        expect(await read("2026-07-01", narrower)).toBe(200);
        expect(await read("2026-01-01", narrower)).toBe(200);
        expect(await read("2026-04-01", narrower)).toBe(401);
      }
      // Near misses of the one extra key the trend sends: another value, the
      // key twice, or the key beside an entity read's keys.
      for (const [narrower, extra] of [
        [false, [["include_narrower", "false"]]],
        [true, [["include_narrower", "true"]]],
        [true, [["keys", "order-1"]]],
      ] as const)
        expect(await read("2026-07-01", narrower, extra)).toBe(401);
    },
  );
});

it("lets two trends of one metric read notes from each window's own first day", async () => {
  await withBlocks(
    [
      { trend: { metrics: [RULE.metric], grain: "month", window: 6 } },
      { trend: { metrics: [RULE.metric], grain: "month", window: 3 } },
      {
        trend: {
          metrics: [RULE.metric],
          grain: "month",
          window: 2,
          annotations: false,
        },
      },
    ],
    "year_to_date",
    async () => {
      const read = await notesReader();
      expect(await read("2026-07-01")).toBe(200);
      expect(await read("2026-10-01")).toBe(200);
      // No trend draws notes from the page's first day, nor from a trend
      // that turns its notes off.
      expect(await read("2026-01-01")).toBe(401);
      expect(await read("2026-11-01")).toBe(401);
    },
  );
});

const PROFIT = {
  dataset: "ecommerce_profit",
  metric: "total_cost_of_goods_sold_excl_vat",
};
const CUSTOMER = "fct_orders_base__orders.customer_id";
/** The notes type of the equality tests: on a sales and a finance metric, narrowed by channel, country or customer. */
const WIDE_NOTES = {
  ...NOTES,
  attach: {
    ...NOTES.attach,
    metrics: [RULE.metric, PROFIT],
    narrow_by: ["orders.channel", "orders.country", CUSTOMER],
  },
};
const notesAnswer = z.object({
  records: z.array(
    z.looseObject({
      id: z.uuid(),
      fields: z.record(z.string(), z.unknown()),
      narrow: z.record(z.string(), z.string()),
      masked_fields: z.array(z.unknown()).optional(),
    }),
  ),
});

/** Writes a shown note on `metric` from `day`, narrowed as given, and returns its id. */
async function writeNote(
  metric: string,
  day: string,
  narrow: Record<string, string>,
  text: string,
) {
  const id = randomUUID();
  await migrator.query(
    `insert into record(id,type,attach_metric,attach_from,narrow,created_by,created_by_kind)
     values($1,'annotation',$2,$3,$4,'fixture','person')`,
    [id, metric, day, JSON.stringify(narrow)],
  );
  await migrator.query(
    "insert into record_version(record_id,version,fields,author) values($1,1,$2,'fixture')",
    [id, JSON.stringify({ text })],
  );
  return id;
}

type NotesRead = {
  status: number;
  records: z.infer<typeof notesAnswer>["records"] | null;
};

/**
 * Reads `metric`'s notes twice under the same filters: through a PDF export's
 * bearer, as the render does, and as `session`'s own page read, as the trend
 * on screen does. Both send the trend's query: its range, the page's channel
 * and include_narrower=true. The range is the page trend's own attachment
 * scope, so a metric the export holds no scope for is asked the same way.
 */
async function readNotesBothWays(
  app: ReturnType<typeof application>,
  session: string,
  metric: string,
  /** Reads through a block's picture, which the trend at 0.0 draws, in place of the PDF. */
  picture = false,
) {
  const { export_id } = picture
    ? await queue("png", app, undefined, session, {
        block: "0.0",
        width: 343,
        theme: "dark",
      })
    : await queue("pdf", app, undefined, session);
  const scopes = z
    .array(z.unknown())
    .parse(
      (
        await pool.query<{ required_filters: unknown }>(
          "select required_filters from page_export where id=$1",
          [export_id],
        )
      ).rows[0]?.required_filters,
    )
    .flatMap((entry) => {
      const parsed = z
        .object({
          attachment: z.object({
            metric: z.string(),
            from: z.iso.date(),
            to: z.iso.date(),
          }),
        })
        .safeParse(entry);
      return parsed.success ? [parsed.data.attachment] : [];
    });
  const range = scopes.find((scope) => scope.metric === RULE.metric.metric);
  if (!range) throw new Error("Missing the page trend's attachment scope");
  const input = new URLSearchParams({
    metric,
    from: range.from,
    to: range.to,
    "narrow.orders.channel": "web",
    include_narrower: "true",
  });
  const render = createPageExportRender(fixture.built.auth);
  const { access_token } = await render.exchange(await claim(export_id));
  const read = async (headers: Record<string, string>): Promise<NotesRead> => {
    const response = await from(
      app,
      `/api/v1/records/annotation?${input.toString()}`,
      { headers },
    );
    return {
      status: response.status,
      records:
        response.status === 200
          ? notesAnswer
              .parse(await response.json())
              .records.sort((a, b) => a.id.localeCompare(b.id))
          : null,
    };
  };
  return {
    export_id,
    access_token,
    scoped: scopes.map((scope) => scope.metric),
    exported: await read({ authorization: `Bearer ${access_token}` }),
    page: await read({ cookie: session }),
  };
}
const idsOf = (read: NotesRead) => read.records?.map((note) => note.id) ?? [];

// The PDF must never show a note its requester could not see on the page:
// the export's notes read answers exactly what the requester's own page read
// answers, ids and content, under the same filters.
it("answers a row-scoped requester's PDF notes exactly as their page read, without a note their row rules exclude", async () => {
  const restore = await publishRecordRowPolicy(
    migrator,
    RULE.metric.dataset,
    fixtureSemanticDigest(),
  );
  try {
    await withBlocks(
      [{ trend: { metrics: [RULE.metric], grain: "month" } }],
      "year_to_date",
      async () => {
        pages.record_types = [WIDE_NOTES];
        await deployNotes(WIDE_NOTES);
        const app = application(undefined, {
          now: NOW,
          semanticSourceDigest: fixtureSemanticDigest(),
          rowRules: (name) =>
            name === RULE.metric.dataset
              ? [{ field: "orders.country", attribute: "markets" }]
              : [],
        });
        const session = await signIn(fixture.built, ["viewer"], {
          markets: ["DK"],
        });
        // Both are narrowed on the country the page leaves unfiltered, so
        // only include_narrower brings either into the read.
        const allowed = await writeNote(
          RULE.metric.metric,
          "2026-03-10",
          { "orders.channel": "web", "orders.country": "DK" },
          "Denmark's web orders after the change",
        );
        const excluded = await writeNote(
          RULE.metric.metric,
          "2026-03-10",
          { "orders.channel": "web", "orders.country": "SE" },
          "Sweden's web orders after the change",
        );
        const { exported, page } = await readNotesBothWays(
          app,
          session,
          RULE.metric.metric,
        );
        expect(page.status).toBe(200);
        expect(exported).toEqual(page);
        expect(idsOf(page)).toContain(allowed);
        expect(idsOf(page)).not.toContain(excluded);
      },
    );
  } finally {
    await restore();
  }
});

it("answers no note on a restricted domain's metric through the PDF, as the requester's page read refuses it", async () => {
  await withBlocks(
    [
      { trend: { metrics: [RULE.metric], grain: "month" } },
      { trend: { metrics: [PROFIT], grain: "month" } },
    ],
    "year_to_date",
    async () => {
      pages.record_types = [WIDE_NOTES];
      await deployNotes(WIDE_NOTES);
      const app = application(undefined, { now: NOW });
      const restricted = await writeNote(
        PROFIT.metric,
        "2026-03-10",
        { "orders.channel": "web" },
        "Costs rose with the new supplier",
      );
      // The note is there: a finance reader's page read shows it.
      const finance = await readNotesBothWays(
        app,
        await signIn(fixture.built, ["viewer", "finance_viewer"]),
        PROFIT.metric,
      );
      expect(idsOf(finance.page)).toContain(restricted);
      expect(finance.exported).toEqual(finance.page);
      // A viewer cannot open finance: neither read answers a note.
      const { scoped, exported, page } = await readNotesBothWays(
        app,
        cookie,
        PROFIT.metric,
      );
      expect(page).toEqual({ status: 404, records: null });
      expect(scoped).not.toContain(PROFIT.metric);
      expect(exported).toEqual({ status: 401, records: null });
    },
  );
});

/**
 * Tags the customer pii, masked for a viewer and unmasked for pii_reader.
 * `policy` changes the tag's mask, `remove` takes the tag out of the catalog.
 */
async function tagCustomer() {
  const nodes = [
    `dbt_column:${CUSTOMER}`,
    `dimension:${CUSTOMER}`,
    "dimension:orders.channel",
    "policy_tag:pii",
    "dbt_column:orders.channel",
  ];
  // orders.channel reads an untagged column, as the sync records it: with no
  // edge it could read any column of its model and would take the model's tags.
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets) values
     ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array[$4]),
     ($2, 'dimension', 'semantic', $5, '{"policy_tags":["pii"]}'::jsonb, array[$4]),
     ($3, 'dimension', 'semantic', 'channel', '{}'::jsonb, array[$4]),
     ($6, 'dbt_column', 'mart', 'channel', '{}'::jsonb, array[$4])`,
    [...nodes.slice(0, 3), RULE.metric.dataset, CUSTOMER, nodes[4]],
  );
  await migrator.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'reads')",
    [nodes[2], nodes[4]],
  );
  const policy = (mask: string) =>
    migrator.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'Identifies a person.',
         jsonb_build_object('name', 'pii', 'description', 'Identifies a person.',
           'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
           'not_examples', '[]'::jsonb, 'owner', null, 'mask', $1::text,
           'aggregates', case when $1 = 'deny' then 'deny' else 'count_only' end))
       on conflict (id) do update set attrs = excluded.attrs`,
      [mask],
    );
  await policy("sha256");
  return {
    policy,
    remove: () =>
      migrator.query("delete from catalog_node where id = any($1::text[])", [
        nodes,
      ]),
  };
}

it("masks a note's tagged narrow for a reader without the tag on the page, the REST read and the PDF, and shows it to a pii reader", async () => {
  const { policy, remove } = await tagCustomer();
  const real = "customer-4711";
  const hashed = maskCell(
    real,
    tagPolicy("pii", null, { mask: "sha256", aggregates: "count_only" }),
    "text",
    MASKING_KEY,
  );
  expect(hashed).toMatch(/^h_[0-9a-f]{16}$/u);
  const auditOf = async (exportId: string) =>
    (
      await pool.query<{ masking: unknown }>(
        "select masking from page_export where id=$1",
        [exportId],
      )
    ).rows[0]?.masking;
  try {
    await withBlocks(
      [{ trend: { metrics: [RULE.metric], grain: "month" } }],
      "year_to_date",
      async () => {
        pages.record_types = [WIDE_NOTES];
        await deployNotes(WIDE_NOTES);
        const app = application(undefined, { now: NOW });
        const narrow = { "orders.channel": "web", [CUSTOMER]: real };
        const tagged = await writeNote(
          RULE.metric.metric,
          "2026-03-10",
          narrow,
          "A large order from one customer",
        );
        const noteOf = (read: NotesRead) =>
          read.records?.find((note) => note.id === tagged);
        const viewer = await signIn(fixture.built, ["viewer"]);
        const reader = await signIn(fixture.built, ["viewer", "pii_reader"]);
        for (const [session, shown, fields] of [
          [
            viewer,
            { "orders.channel": "web", [CUSTOMER]: hashed },
            [
              {
                field: `narrow.${CUSTOMER}`,
                tag: "pii",
                mask: "sha256",
                semantic_field: CUSTOMER,
              },
            ],
          ],
          [reader, narrow, undefined],
        ] as const) {
          const { exported, page, export_id } = await readNotesBothWays(
            app,
            session,
            RULE.metric.metric,
          );
          expect(page.status).toBe(200);
          // The PDF reads exactly what the requester's page read answers.
          expect(exported).toEqual(page);
          expect(noteOf(page)?.narrow).toEqual(shown);
          expect(noteOf(page)?.masked_fields).toEqual(fields);
          // The render folded its notes' decision into the export's, so the
          // release is rechecked for a pii value the file shows in the clear.
          expect(await auditOf(export_id)).toMatchObject(
            session === viewer
              ? { unmasked: [], masked: ["pii"] }
              : { unmasked: ["pii"], masked: [] },
          );
        }
        // Each read is audited with what it masked and what it unmasked.
        const listing = `/api/v1/records/annotation?metric=${RULE.metric.metric}&from=2026-01-01&to=2026-12-31&include_narrower=true`;
        for (const [session, masking] of [
          [viewer, { unmasked: [], masked: ["pii"] }],
          [reader, { unmasked: ["pii"], masked: [] }],
        ] as const) {
          const response = await from(app, listing, {
            headers: { cookie: session, origin: BASE },
          });
          expect(response.status).toBe(200);
          const { rows } = await pool.query<{ after: unknown }>(
            "select after from audit_event where request_id=$1 and resource_kind='record_read'",
            [response.headers.get("x-request-id")],
          );
          expect(rows).toEqual([{ after: masking }]);
        }
        // A filter on the masked key is refused: equality would reveal it.
        const probe = await from(app, `${listing}&narrow.${CUSTOMER}=${real}`, {
          headers: { cookie: viewer, origin: BASE },
        });
        expect(probe.status).toBe(403);
        expect(await probe.json()).toMatchObject({
          error: "masked_field_filter",
          field: `narrow.${CUSTOMER}`,
          value: "pii",
        });
        const allowed = await from(
          app,
          `${listing}&narrow.${CUSTOMER}=${real}`,
          { headers: { cookie: reader, origin: BASE } },
        );
        expect(allowed.status).toBe(200);
        // The release of a finished file is rechecked for the pii its notes
        // showed in the clear: the pii reader's file is released to them and
        // refused once they may no longer unmask pii. That the fold alone
        // refuses it, beside an answer that showed none, is proved in
        // page-export-masking_security_test.ts.
        const cerbos = createAuthorizer(cerbosUrl());
        const strip = (principal: Principal): Principal => ({
          ...principal,
          roles: principal.roles.filter((role) => role !== "pii_reader"),
        });
        const withoutPii: Authorizer = {
          hasAdminPermission: (principal, actions) =>
            cerbos.hasAdminPermission(strip(principal), actions),
          authorize: (principal, action, resources, options) =>
            cerbos.authorize(strip(principal), action, resources, options),
        };
        const lost = application(withoutPii, { now: NOW });
        const released = async () => {
          const { export_id: exportId, access_token: token } =
            await readNotesBothWays(app, reader, RULE.metric.metric);
          const pageRead = await from(
            app,
            "/api/v1/pages/sales/overview/read",
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ filters: { channel: ["web"] } }),
            },
          );
          expect(pageRead.status).toBe(200);
          await pageRead.text();
          const masking = await auditOf(exportId);
          await migrator.query("select page_export_finish($1,$2)", [
            exportId,
            Buffer.from("%PDF-"),
          ]);
          const download = async (target: typeof app) => {
            const response = await from(
              target,
              `/api/v1/page-exports/${exportId}`,
              { headers: { cookie: reader } },
            );
            return {
              status: response.status,
              body: response.status === 200 ? null : await response.json(),
            };
          };
          return {
            masking,
            kept: await download(app),
            lost: await download(lost),
          };
        };
        const noted = await released();
        expect(noted.masking).toMatchObject({ unmasked: ["pii"], masked: [] });
        expect(noted.kept.status).toBe(200);
        expect(noted.lost).toMatchObject({
          status: 403,
          body: { error: "stored_result_masking_changed", value: "pii" },
        });
        // A deny tag leaves the value out and keeps the note.
        await policy("deny");
        const denied = await readNotesBothWays(app, viewer, RULE.metric.metric);
        expect(denied.exported).toEqual(denied.page);
        expect(noteOf(denied.page)?.narrow).toEqual({
          "orders.channel": "web",
        });
        expect(noteOf(denied.page)?.masked_fields).toEqual([
          {
            field: `narrow.${CUSTOMER}`,
            tag: "pii",
            mask: "deny",
            semantic_field: CUSTOMER,
          },
        ]);
        const deniedProbe = await from(
          app,
          `${listing}&narrow.${CUSTOMER}=${real}`,
          { headers: { cookie: viewer, origin: BASE } },
        );
        expect(deniedProbe.status).toBe(403);
        expect(await deniedProbe.json()).toMatchObject({
          error: "masked_field_denied",
        });
        expect(
          noteOf(
            (await readNotesBothWays(app, reader, RULE.metric.metric)).page,
          )?.narrow,
        ).toEqual(narrow);
      },
    );
  } finally {
    await remove();
  }
});

it("masks a note's tagged narrow in a block's picture as in the page, and shows it to a pii reader", async () => {
  const { remove } = await tagCustomer();
  const real = "customer-4711";
  const hashed = maskCell(
    real,
    tagPolicy("pii", null, { mask: "sha256", aggregates: "count_only" }),
    "text",
    MASKING_KEY,
  );
  expect(hashed).toMatch(/^h_[0-9a-f]{16}$/u);
  try {
    await withBlocks(
      [{ trend: { metrics: [RULE.metric], grain: "month" } }],
      "year_to_date",
      async () => {
        pages.record_types = [WIDE_NOTES];
        await deployNotes(WIDE_NOTES);
        const app = application(undefined, { now: NOW });
        const narrow = { "orders.channel": "web", [CUSTOMER]: real };
        const tagged = await writeNote(
          RULE.metric.metric,
          "2026-03-10",
          narrow,
          "A large order from one customer",
        );
        const viewer = await signIn(fixture.built, ["viewer"]);
        const reader = await signIn(fixture.built, ["viewer", "pii_reader"]);
        for (const [session, shown, masking] of [
          [
            viewer,
            { "orders.channel": "web", [CUSTOMER]: hashed },
            { unmasked: [], masked: ["pii"] },
          ],
          [reader, narrow, { unmasked: ["pii"], masked: [] }],
        ] as const) {
          // The picture's render reads with the export's bearer, as the
          // trend inside it reads its notes.
          const { exported, page, export_id } = await readNotesBothWays(
            app,
            session,
            RULE.metric.metric,
            true,
          );
          expect(exported).toEqual(page);
          const note = exported.records?.find((entry) => entry.id === tagged);
          expect(note?.narrow).toEqual(shown);
          // A viewer's picture never holds the customer in the clear.
          expect(JSON.stringify(exported)).toContain(
            session === viewer ? hashed : real,
          );
          if (session === viewer)
            expect(JSON.stringify(exported)).not.toContain(real);
          expect(
            (
              await pool.query<{ masking: unknown; format: string }>(
                "select masking,format from page_export where id=$1",
                [export_id],
              )
            ).rows[0],
          ).toMatchObject({ format: "png", masking });
        }
      },
    );
  } finally {
    await remove();
  }
});

it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  "pins only the split read by the renderer (second %s, other block %s)",
  async (second, otherBlock) => {
    const session = await signIn(fixture.built, ["viewer", "finance_viewer"]);
    const first = {
      rows: "fct_orders_base__orders.channel",
      dataset: RULE.metric.dataset,
    };
    const alternate = {
      rows: "fct_orders_base__orders.shipping_country_code",
      dataset: PROFIT.dataset,
    };
    const selected = second ? alternate : first;
    const other = second ? first : alternate;
    await migrator.query(
      `insert into catalog_node(id, kind, layer, name, datasets)
       select 'dimension:' || field, 'dimension', 'semantic', field, array[dataset]
       from unnest($1::text[], $2::text[]) as listed(field, dataset)`,
      [
        [first.rows, alternate.rows],
        [first.dataset, alternate.dataset],
      ],
    );
    onTestFinished(async () => {
      await migrator.query(
        "delete from catalog_node where id = any($1::text[])",
        [[`dimension:${first.rows}`, `dimension:${alternate.rows}`]],
      );
    });
    await withBlocks(
      [
        { table: { ...first, splits: [first, alternate] } },
        ...(otherBlock ? [{ kpi_tiles: { metrics: [PROFIT] } }] : []),
      ],
      "month_to_date",
      async () => {
        const app = application(undefined, { now: NOW });
        const { export_id } = await queue(
          "pdf",
          app,
          { [`table.${first.rows}.by`]: [selected.rows] },
          session,
        );
        const { rows } = await pool.query<{
          required_filters: unknown;
          filters: unknown;
        }>("select required_filters, filters from page_export where id=$1", [
          export_id,
        ]);
        const scope = z
          .array(z.record(z.string(), z.unknown()))
          .parse(rows[0]?.required_filters)
          .find((entry) => "query_datasets" in entry);
        expect(scope?.query_datasets).toEqual(
          otherBlock
            ? expect.arrayContaining([first.dataset, alternate.dataset])
            : [selected.dataset],
        );
        const render = createPageExportRender(fixture.built.auth);
        const { access_token } = await render.exchange(await claim(export_id));
        const headers = {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        };
        const plan = await from(app, "/api/v1/pages/sales/overview/read", {
          method: "POST",
          headers,
          body: JSON.stringify({ filters: rows[0]?.filters, plan: true }),
        });
        expect(plan.status).toBe(200);
        const planned = pagePlanAnswer.parse(await plan.json());
        expect(planned.refused).toEqual([]);
        const table = planned.queries.filter((query) =>
          query.parts.some(
            ({ block, part }) => block === "0.0" && part === "table",
          ),
        );
        expect(table).toHaveLength(1);
        expect(table[0]?.dataset).toBe(selected.dataset);
        expect(table[0]?.aql).toContain(
          `dimensions { ${selected.rows.slice(selected.rows.lastIndexOf(".") + 1)}: ${selected.rows} }`,
        );
        if (!otherBlock) {
          expect(planned.queries.map(({ dataset }) => dataset)).not.toContain(
            other.dataset,
          );
          const request = (split: typeof first) => ({
            method: "POST",
            headers,
            body: JSON.stringify({
              dataset: split.dataset,
              aql: `explore { dimensions { group_value: ${split.rows} } }`,
            }),
          });
          const probe = new Hono();
          probe.post("/api/v1/query", async (c) => {
            await render.authenticate(c, access_token);
            return c.body(null, 204);
          });
          expect(
            (await probe.request("/api/v1/query", request(selected))).status,
          ).toBe(204);
          const refused = await from(app, "/api/v1/query", request(other));
          expect(refused.status).toBe(401);
          expect(await refused.json()).toEqual({ error: "unauthorized" });
        }
      },
    );
  },
);

it("pins no dates for the dataset of a table with period: false alone, and keeps the filter that bounds it", async () => {
  const session = await signIn(fixture.built, ["viewer", "finance_viewer"]);
  const table = {
    rows: "dim_ecommerce_high_level__countries.shipping_country_code",
    dataset: RULE.metric.dataset,
    period: false,
    splits: [
      {
        rows: "dim_ecommerce_high_level__countries.shipping_country_code",
        dataset: RULE.metric.dataset,
      },
      {
        rows: "dim_ecommerce_high_level__dates.calendar_date",
        dataset: PROFIT.dataset,
      },
    ],
    columns: [RULE.metric],
  };
  const pinned = async (shown: object, chosen = {}) => {
    let conditions: Awaited<ReturnType<typeof pinnedConditions>> = [];
    let filters: unknown;
    await withBlocks(
      [{ table: { ...table, ...shown } }, { kpi_tiles: { metrics: [PROFIT] } }],
      "month_to_date",
      async () => {
        const { export_id } = await queue(
          "pdf",
          application(undefined, { now: NOW }),
          { channel: ["web"], ...chosen },
          session,
        );
        conditions = await pinnedConditions(export_id);
        const { rows } = await pool.query<{ required_filters: unknown }>(
          "select required_filters from page_export where id=$1",
          [export_id],
        );
        filters = rows[0]?.required_filters;
      },
    );
    const of = (dataset: string) =>
      conditions.find((entry) => entry.dataset === dataset)?.condition;
    return { filters, sales: of(table.dataset), profit: of(PROFIT.dataset) };
  };
  const dated = await pinned({ period: undefined });
  expect(dated.sales).toContain(">= @");
  const whole = await pinned({});
  expect(whole.sales).toBeUndefined();
  // The tile's dataset keeps its dates, also where a split that is not open
  // would read it.
  expect(whole.profit).toBe(dated.profit);
  expect(whole.profit).toContain(">= @");
  expect(JSON.stringify(whole.filters)).toContain('"web"');
  // Picked, that split's dataset is read without dates and loses them.
  const other = await pinned(
    {},
    {
      [`table.${table.rows}.by`]: [
        "dim_ecommerce_high_level__dates.calendar_date",
      ],
    },
  );
  expect(other.profit).toBeUndefined();
  expect(JSON.stringify(other.filters)).toContain('"web"');
});

it("widens only the windowed trend's own dataset's pinned dates", async () => {
  const session = await signIn(fixture.built, ["viewer", "finance_viewer"]);
  const profit = {
    dataset: "ecommerce_profit",
    metric: "total_cost_of_goods_sold_excl_vat",
  };
  const pinned = async () => {
    const app = application(undefined, { now: NOW });
    const { export_id } = await queue("pdf", app, undefined, session);
    return pinnedConditions(export_id);
  };
  let pageOnly: string | undefined;
  await withBlocks(
    [{ kpi_tiles: { metrics: [RULE.metric] } }],
    "month_to_date",
    async () => {
      pageOnly = (await pinned()).find(
        (entry) => entry.dataset === RULE.metric.dataset,
      )?.condition;
    },
  );
  if (pageOnly === undefined) throw new Error("Missing page period");
  await withBlocks(
    [
      { trend: { metrics: [RULE.metric], grain: "month", window: 13 } },
      { kpi_tiles: { metrics: [profit] } },
    ],
    "month_to_date",
    async () => {
      const conditions = await pinned();
      const of = (dataset: string) =>
        conditions.find((entry) => entry.dataset === dataset)?.condition;
      expect(of(RULE.metric.dataset)).toContain(">= @2024-12-01 and");
      // Both datasets share the date dimension, so the page's own pin is the same text.
      expect(of(profit.dataset)).toBe(pageOnly);
    },
  );
});

it.each([
  // The trend in front also reads a dataset no block of the PDF draws: the
  // renderer's page lacks that trend, so the one behind it loses its number.
  ["week", "2025-12-01", "2024-12-02", [RULE.metric, PROFIT], ""],
  // It reads only what the PDF draws: the renderer's page holds it, the format
  // leaves it undrawn, and the one behind it stays the second of its name.
  ["quarter", "2025-10-01", "2024-10-01", [RULE.metric], ".2"],
])(
  "pins a trend drawn by %s to that step's own days, past a block the format leaves out",
  async (step, start, comparison, leftOut, number) => {
    const session = await signIn(fixture.built, ["viewer", "finance_viewer"]);
    await withBlocks(
      [
        {
          trend: {
            metrics: leftOut,
            grain: "month",
            window: 13,
            exports: ["pptx"],
          },
        },
        { trend: { metrics: [RULE.metric], grain: "month", window: 13 } },
      ],
      "month_to_date",
      async () => {
        const app = application(undefined, { now: NOW });
        const { export_id } = await queue(
          "pdf",
          app,
          {
            channel: ["web"],
            [`trend.${RULE.metric.metric}.2.grain`]: [step],
          },
          session,
        );
        // The renderer asks for the step by the name its own page gives the trend.
        const { rows } = await pool.query<{ filters: unknown }>(
          "select filters from page_export where id=$1",
          [export_id],
        );
        expect(rows[0]?.filters).toEqual({
          channel: ["web"],
          [`trend.${RULE.metric.metric}${number}.grain`]: [step],
        });
        const render = createPageExportRender(fixture.built.auth);
        const { access_token } = await render.exchange(await claim(export_id));
        const plan = await from(app, "/api/v1/pages/sales/overview/read", {
          method: "POST",
          headers: {
            authorization: `Bearer ${access_token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ filters: rows[0]?.filters, plan: true }),
        });
        expect(plan.status).toBe(200);
        const planned = await plan.text();
        expect(planned).toContain(`| ${step}(`);
        expect(planned).not.toContain("| month(");
        const condition =
          (await pinnedConditions(export_id)).find(
            (entry) => entry.dataset === RULE.metric.dataset,
          )?.condition ?? "";
        expect(condition).toContain(`>= @${start} and`);
        const days = [...condition.matchAll(/@(\d{4}-\d{2}-\d{2})/gu)]
          .map((match) => match[1] ?? "")
          .sort();
        expect(days[0]).toBe(comparison);
        expect(days.at(-1)).toBe("2026-12-05");
      },
    );
  },
);

// A figure of finance's dataset limited to two customers. The page holds it
// beside a sales figure on tiles and a trend, before a trend of sales alone
// that shares its first metric, so its step's name counts the trend before it.
const KEY_ACCOUNTS = {
  ...PROFIT,
  label: "Key account cost",
  where: [
    { field: CUSTOMER, label: "Customer", values: ["customer-4711", "c_2"] },
  ],
};
it.each([
  ...["pdf", "pptx"].map((format) => ({
    format,
    who: "sees the figure masked",
    roles: ["viewer", "finance_viewer"],
    shown: [RULE.metric],
    trend: "0.2",
    key: `trend.${RULE.metric.metric}.2.grain`,
    datasets: ["ecommerce_sales"],
  })),
  {
    format: "pdf",
    who: "may not see the figure's dataset, so no tile on screen either",
    roles: ["viewer"],
    shown: undefined,
    trend: "0.0",
    key: `trend.${RULE.metric.metric}.grain`,
    datasets: ["ecommerce_sales"],
  },
  {
    format: "pdf",
    who: "sees every figure",
    roles: ["viewer", "finance_viewer", "pii_reader"],
    shown: [RULE.metric, KEY_ACCOUNTS],
    trend: "0.2",
    key: `trend.${RULE.metric.metric}.2.grain`,
    datasets: ["ecommerce_profit", "ecommerce_sales"],
  },
])(
  "prints in a $format the figures on the reader's own screen, each chart at its chosen step, for a reader who $who",
  async ({ format, roles, shown, trend, key, datasets }) => {
    const { remove } = await tagCustomer();
    try {
      await withBlocks(
        [
          { kpi_tiles: { metrics: [RULE.metric, KEY_ACCOUNTS] } },
          { trend: { metrics: [RULE.metric, KEY_ACCOUNTS], grain: "month" } },
          { trend: { metrics: [RULE.metric], grain: "month", window: 13 } },
        ],
        "month_to_date",
        async () => {
          const app = application(undefined, { now: NOW });
          const session = await signIn(fixture.built, roles);
          const filters = {
            channel: ["web"],
            [key]: ["week"],
          };
          const { export_id } = await queue(format, app, filters, session);
          const { rows } = await pool.query<{
            filters: unknown;
            datasets: string[];
            required_filters: unknown;
          }>(
            "select filters,datasets,required_filters from page_export where id=$1",
            [export_id],
          );
          // The step keeps the name the reader chose it by, and the export
          // pins the datasets of the figures this reader has, no other.
          expect(rows[0]?.filters).toEqual(filters);
          expect([...(rows[0]?.datasets ?? [])].sort()).toEqual(datasets);
          const pins = z
            .array(z.record(z.string(), z.unknown()))
            .parse(rows[0]?.required_filters)
            .find((scope) => "query_datasets" in scope);
          expect(pins?.query_datasets).toHaveLength(datasets.length);
          expect(pins?.catalog_datasets).toEqual(datasets);

          const render = createPageExportRender(fixture.built.auth);
          const { access_token } = await render.exchange(
            await claim(export_id),
          );
          const bearer = { authorization: `Bearer ${access_token}` };
          const figures = async (headers: Record<string, string>) => {
            const response = await from(app, "/api/v1/pages/sales/overview", {
              headers,
            });
            expect(response.status).toBe(200);
            const body = await response.text();
            return {
              body,
              blocks: z
                .object({
                  sections: z.array(
                    z.object({
                      blocks: z.array(
                        z.record(
                          z.string(),
                          z.object({ metrics: z.array(z.unknown()) }),
                        ),
                      ),
                    }),
                  ),
                })
                .parse(JSON.parse(body)).sections,
            };
          };
          const printed = await figures(bearer);
          expect(printed.blocks).toEqual(
            (await figures({ cookie: session })).blocks,
          );
          expect(printed.blocks).toEqual([
            {
              blocks: [
                ...(shown
                  ? [
                      { kpi_tiles: { metrics: shown } },
                      { trend: { metrics: shown } },
                    ]
                  : []),
                { trend: { metrics: [RULE.metric] } },
              ],
            },
          ]);
          // A figure the reader does not have leaves no trace of itself.
          if (!shown?.includes(KEY_ACCOUNTS))
            for (const trace of [
              PROFIT.dataset,
              KEY_ACCOUNTS.label,
              CUSTOMER,
              "customer-4711",
            ])
              expect(printed.body).not.toContain(trace);

          const response = await from(
            app,
            "/api/v1/pages/sales/overview/read",
            {
              method: "POST",
              headers: { ...bearer, "content-type": "application/json" },
              body: JSON.stringify({ filters, plan: true }),
            },
          );
          expect(response.status).toBe(200);
          const { queries, refused } = z
            .object({
              queries: z.array(
                z.object({
                  dataset: z.string(),
                  aql: z.string(),
                  parts: z.array(z.object({ block: z.string() })),
                }),
              ),
              refused: z.array(z.unknown()),
            })
            .parse(await response.json());
          expect(refused).toEqual([]);
          expect(
            [...new Set(queries.map(({ dataset }) => dataset))].sort(),
          ).toEqual(datasets);
          const drawn = queries.filter(({ parts }) =>
            parts.some(({ block }) => block === trend),
          );
          expect(drawn.length).toBeGreaterThan(0);
          for (const { aql } of drawn) expect(aql).toContain("week()");
          // The trend beside it does not take that step: it opens by day, since
          // its author's month is one point in a month to date.
          for (const { aql, parts } of queries)
            if (trend !== "0.1" && parts.some(({ block }) => block === "0.1")) {
              expect(aql).toContain("| day()");
              expect(aql).not.toContain("week()");
            }
          expect(
            queries.some(({ parts }) =>
              parts.some(({ block }) => block !== trend),
            ),
          ).toBe(shown !== undefined);
        },
      );
    } finally {
      await remove();
    }
  },
);

it("pins nothing beyond the page's range for a malformed trend window", async () => {
  let pageOnly: string | undefined;
  const pinned = async () => {
    const app = application(undefined, { now: NOW });
    const { export_id } = await queue("pdf", app);
    const condition = (await pinnedConditions(export_id)).find(
      (entry) => entry.dataset === RULE.metric.dataset,
    )?.condition;
    // Done with it, so the person's few queued places are free for the next.
    await migrator.query(
      "update page_export set status='failed',reason='render_failed' where id=$1",
      [export_id],
    );
    return condition;
  };
  await withBlocks(
    [{ kpi_tiles: { metrics: [RULE.metric] } }],
    "month_to_date",
    async () => {
      pageOnly = await pinned();
    },
  );
  if (pageOnly === undefined) throw new Error("Missing page period");
  const malformed: Record<string, string | number>[] = [
    { grain: "week", window: 61 },
    { grain: "week", window: 13.5 },
    { grain: "week", window: "13" },
    { grain: "week", window: -3 },
    { window: 13 },
  ];
  for (const trend of malformed)
    await withBlocks(
      [{ trend: { metrics: [RULE.metric], ...trend } }],
      "month_to_date",
      async () => {
        expect(await pinned(), JSON.stringify(trend)).toBe(pageOnly);
      },
    );
});

it.each(["pdf", "pptx"])(
  "allows a %s custom frame and only results created by that export",
  async (format) => {
    const { app, export_id } = await queue(format);
    const render = createPageExportRender(fixture.built.auth);
    const { access_token } = await render.exchange(await claim(export_id));
    const headers = { authorization: `Bearer ${access_token}` };
    expect((await from(app, "/report-preview-frame", { headers })).status).toBe(
      200,
    );
    expect((await from(app, "/report-preview", { headers })).status).toBe(401);
    let principal: Principal | undefined;
    const probe = new Hono();
    probe.get("*", async (c) => {
      principal = await render.authenticate(c, access_token);
      return c.json({ ok: true });
    });
    expect((await probe.request("/report-preview-frame")).status).toBe(200);
    if (!principal?.page_export) throw new Error("Missing export principal");
    const store = createQueryResultStore(pool);
    const save = async (owner: Principal, dataset = "ecommerce_sales") => {
      const writer = await store.create(owner, {
        dataset,
        aqlHash: "export-provenance-test",
        columns: [{ name: "value", type: "string" }],
      });
      await writer.append([["first"], ["second"]]);
      return (await writer.finish("export-provenance-test")).id;
    };
    const own = await save(principal);
    const ordinary = await save({ ...principal, page_export: undefined });
    const other = await queue(format);
    const anotherExport = await save({
      ...principal,
      page_export: { ...principal.page_export, id: other.export_id },
    });
    const undeclared = await save(principal, "ecommerce_profit");
    expect((await probe.request(`/api/v1/query-results/${own}`)).status).toBe(
      200,
    );
    expect((await store.page(own, principal, { pageSize: 1 }))?.rows).toEqual([
      ["first"],
    ]);
    for (const id of [ordinary, anotherExport, undeclared])
      expect((await probe.request(`/api/v1/query-results/${id}`)).status).toBe(
        401,
      );
    expect(
      (await probe.request(`/api/v1/query-results/${own}.csv`)).status,
    ).toBe(401);
    await migrator.query(
      "update page_export set status='failed',reason='render_failed' where id=$1",
      [export_id],
    );
    expect((await probe.request(`/api/v1/query-results/${own}`)).status).toBe(
      401,
    );
  },
);

it("does not resolve metrics or grant datasets for blocks omitted from the requested format", async () => {
  const page = pages.pages[0];
  if (!page) throw new Error("Missing test page");
  const sections = page.sections;
  page.sections = [
    {
      blocks: [
        {
          kpi_tiles: {
            metrics: [{ dataset: "ecommerce_sales", metric: "not_a_metric" }],
            exports: ["pptx"],
          },
        },
      ],
    },
  ];
  try {
    const { export_id } = await queue("pdf");
    const { rows } = await pool.query<{
      datasets: string[];
      required_filters: unknown[];
    }>("select datasets,required_filters from page_export where id=$1", [
      export_id,
    ]);
    expect(rows[0]?.datasets).toEqual([]);
    const [filter, catalog] = z
      .tuple([
        z.unknown(),
        z.object({
          catalog_datasets: z.array(z.string()),
          reference_date: z.iso.date(),
        }),
      ])
      .parse(rows[0]?.required_filters);
    expect(filter).toEqual({
      field: "orders.channel",
      operator: "is",
      values: ["web"],
    });
    expect(catalog.catalog_datasets).toEqual([]);
  } finally {
    page.sections = sections;
  }
});

it.each(["pdf", "pptx"])(
  "scopes %s trend annotation reads and rejects changed metric memberships",
  async (format) => {
    const page = pages.pages[0];
    if (!page) throw new Error("Missing test page");
    const sections = page.sections;
    const oldTypes = pages.record_types;
    page.sections = [{ blocks: [{ trend: { metrics: [RULE.metric] } }] }];
    const runtime = application(undefined, {
      now: () => new Date("2026-10-20T23:59:59Z"),
    });
    const annotation = {
      name: "annotation",
      attach: {
        metrics: [RULE.metric],
        date: "point" as const,
        narrow_by: ["orders.channel"],
      },
      fields: [{ name: "text", type: "text" as const }],
      edit: "own" as const,
    };
    const id = randomUUID();
    const metricId = `metric:${RULE.metric.dataset}.${RULE.metric.metric}`;
    const old = await migrator.query<{ datasets: string[] }>(
      "select datasets from catalog_node where id=$1",
      [metricId],
    );
    const oldMemberships = old.rows[0]?.datasets;
    if (!oldMemberships) throw new Error("Missing metric memberships");
    try {
      // A project without this record type still renders a trend without a refused probe.
      const absent = await queue(format, runtime);
      const renderer = createPageExportRender(fixture.built.auth);
      const absentToken = await renderer.exchange(
        await claim(absent.export_id),
      );
      const path = "/api/v1/pages/sales/overview";
      const blocked = await from(runtime, path, {
        headers: { authorization: `Bearer ${absentToken.access_token}` },
      });
      expect(blocked.status).toBe(200);
      expect(await blocked.json()).toMatchObject({
        sections: [{ blocks: [{ trend: { annotation_metrics: [] } }] }],
      });

      pages.record_types = [annotation];
      let scopedDuringRender = false;
      const active = application(undefined, {
        rowRules: (name) =>
          scopedDuringRender && name === RULE.metric.dataset
            ? [{ field: "orders.channel", attribute: "channels" }]
            : [],
        now: () => new Date("2026-10-20T23:59:59Z"),
      });
      const { export_id } = await queue(format, active);
      const { access_token } = await renderer.exchange(await claim(export_id));
      const headers = { authorization: `Bearer ${access_token}` };
      const definition = await from(active, path, { headers });
      expect(definition.status).toBe(200);
      expect(await definition.json()).toMatchObject({
        sections: [
          { blocks: [{ trend: { annotation_metrics: [RULE.metric.metric] } }] },
        ],
      });
      const scopes = await pool.query<{ required_filters: unknown[] }>(
        "select required_filters from page_export where id=$1",
        [export_id],
      );
      const attachment = scopes.rows[0]?.required_filters.flatMap((scope) => {
        const parsed = z
          .object({
            attachment: z.object({
              metric: z.string(),
              from: z.iso.date(),
              to: z.iso.date(),
            }),
          })
          .safeParse(scope);
        return parsed.success ? [parsed.data.attachment] : [];
      })[0];
      if (!attachment) throw new Error("Missing queued attachment scope");

      await migrator.query(
        "insert into record_type(name,attach,fields,edit,deployed_at) values($1,$2,$3,$4,now()) on conflict(name) do nothing",
        [
          annotation.name,
          JSON.stringify(annotation.attach),
          JSON.stringify(annotation.fields),
          annotation.edit,
        ],
      );
      await migrator.query(
        `insert into record(id,type,attach_metric,attach_from,narrow,created_by,created_by_kind)
       values($1,'annotation',$2,$3,'{"orders.channel":"web"}','fixture','person')`,
        [id, attachment.metric, attachment.from],
      );
      await migrator.query(
        `insert into record_version(record_id,version,fields,author)
       values($1,1,'{"text":"Margin improved after the change"}','fixture')`,
        [id],
      );
      const params = new URLSearchParams({
        ...attachment,
        "narrow.orders.channel": "web",
      });
      const read = (input: URLSearchParams) =>
        from(active, `/api/v1/records/annotation?${input.toString()}`, {
          headers,
        });
      const exact = await read(params);
      expect(exact.status).toBe(200);
      const notes = z.object({ records: z.array(z.object({ id: z.uuid() })) });
      expect(
        notes.parse(await exact.json()).records.map((record) => record.id),
      ).toContain(id);
      scopedDuringRender = true;
      expect((await read(params)).status).toBe(404);
      scopedDuringRender = false;
      expect((await read(params)).status).toBe(200);
      for (const [field, value] of [
        ["metric", "total_cost_of_goods_sold_excl_vat"],
        ["from", "2026-01-01"],
        ["narrow.orders.channel", "store"],
      ] as const) {
        const changed = new URLSearchParams(params);
        changed.set(field, value);
        expect((await read(changed)).status).toBe(401);
      }

      await migrator.query(
        "update catalog_node set datasets=array_append(datasets, 'ecommerce_profit') where id=$1",
        [metricId],
      );
      expect((await read(params)).status).toBe(404);
      const status = await from(active, `/api/v1/page-exports/${export_id}`, {
        headers: { cookie },
      });
      expect(status.status).toBe(404);
    } finally {
      page.sections = sections;
      pages.record_types = oldTypes;
      await migrator.query("update catalog_node set datasets=$2 where id=$1", [
        metricId,
        oldMemberships,
      ]);
      // The isolated worker database owns the append-only annotation fixtures.
    }
  },
);

describe("a record type the reader loses", () => {
  const policies = policiesBefore({
    allowed: {
      "dataset.yaml": `
    - actions: [describe, query]
      effect: EFFECT_ALLOW
      roles: [viewer]
`,
    },
    denied: {
      "record_type.yaml": `
    - actions: [read]
      effect: EFFECT_DENY
      roles: [viewer]
`,
    },
  });

  it("bounds record history to its declared type and entity and rechecks record access on download", async () => {
    const type = {
      name: "export_note",
      entity: "export_entity.key",
      key: "export_entity.key",
      fields: [],
      edit: "own" as const,
    };
    await migrator.query(
      "insert into record_type(name,entity,key,fields,edit,deployed_at) values ($1,$2,$2,'[]','own',now())",
      [type.name, type.entity],
    );
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,attrs,datasets) values ('dimension:export_entity.key','dimension','semantic','export_entity.key','{}',array['ecommerce_sales'])",
    );
    const original = pages.record_types;
    const page = pages.pages[0];
    if (!page) throw new Error("Missing test page");
    const sections = page.sections;
    page.sections = [
      { blocks: [{ records: { type: type.name, history: true } }] },
    ];
    pages.record_types = [type];
    const oldNames = pages.value_names;
    pages.value_names = [
      {
        field: "orders.channel",
        datasets: ["ecommerce_sales"],
        names: { web: "Online" },
      },
    ];
    try {
      const { app, export_id } = await queue(
        "pdf",
        application(createAuthorizer(policies.url("allowed"))),
      );
      const filters = [
        { record_type: type.name, entity_key: "A", history: true },
      ];
      await migrator.query(
        "update page_export set required_filters=(select jsonb_agg(scope) from jsonb_array_elements(required_filters) scope where scope ? 'catalog_datasets') || $2::jsonb where id=$1",
        [export_id, JSON.stringify(filters)],
      );
      const targets = await migrator.query<{ id: string; entity_key: string }>(
        "insert into record(type,entity_key,created_by,created_by_kind) values ($1,'A','test','person'),($1,'B','test','person') returning id,entity_key",
        [type.name],
      );
      const render = createPageExportRender(fixture.built.auth);
      const { access_token } = await render.exchange(await claim(export_id));
      const path = "/api/v1/pages/sales/overview";
      const reader = await from(app, path, { headers: { cookie } });
      expect(await reader.json()).toHaveProperty(
        ["value_names", "orders.channel", "names", "web"],
        "Online",
      );
      const print = await from(app, path, {
        headers: { authorization: `Bearer ${access_token}` },
      });
      expect(print.status).toBe(200);
      expect(await print.json()).not.toHaveProperty("value_names");
      const probe = new Hono();
      probe.get("*", async (c) =>
        c.json(await render.authenticate(c, access_token)),
      );
      for (const record of targets.rows)
        expect(
          (
            await probe.request(
              `/api/v1/records/${type.name}/${record.id}/history`,
            )
          ).status,
        ).toBe(record.entity_key === "A" ? 200 : 401);
      await migrator.query(
        "update page_export set required_filters=(select jsonb_agg(scope) from jsonb_array_elements(required_filters) scope where scope ? 'catalog_datasets') || $2::jsonb where id=$1",
        [
          export_id,
          JSON.stringify([
            { record_type: type.name, entity_key: "A,B", history: true },
          ]),
        ],
      );
      for (const [query, status] of [
        [new URLSearchParams({ keys_json: JSON.stringify(["A,B"]) }), 200],
        [new URLSearchParams({ keys_json: JSON.stringify(["A", "B"]) }), 401],
        [new URLSearchParams({ keys: "A,B" }), 401],
        [
          new URLSearchParams({
            keys: "A",
            keys_json: JSON.stringify(["A,B"]),
          }),
          401,
        ],
      ] as const) {
        expect(
          (
            await probe.request(
              `/api/v1/records/${type.name}?${query.toString()}`,
            )
          ).status,
        ).toBe(status);
      }
      const own = targets.rows.find((row) => row.entity_key === "A");
      if (!own) throw new Error("Missing scoped record");
      await migrator.query(
        "update page_export set required_filters=(select jsonb_agg(scope) from jsonb_array_elements(required_filters) scope where scope ? 'catalog_datasets') || $2::jsonb where id=$1",
        [export_id, JSON.stringify([{ ...filters[0], history: false }])],
      );
      expect(
        (await probe.request(`/api/v1/records/${type.name}/${own.id}/history`))
          .status,
      ).toBe(401);
      expect(
        (
          await from(app, `/api/v1/page-exports/${export_id}`, {
            headers: { cookie },
          })
        ).status,
      ).toBe(202);
      await migrator.query(
        "update catalog_node set datasets=array_append(datasets,'ecommerce_profit') where id='dimension:export_entity.key'",
      );
      expect(
        (
          await from(app, `/api/v1/page-exports/${export_id}`, {
            headers: { cookie },
          })
        ).status,
      ).toBe(404);
      await migrator.query(
        "update catalog_node set datasets=array['ecommerce_sales'] where id='dimension:export_entity.key'",
      );
      expect(
        (
          await from(
            application(createAuthorizer(policies.url("denied"))),
            `/api/v1/page-exports/${export_id}`,
            { headers: { cookie } },
          )
        ).status,
      ).toBe(404);
    } finally {
      page.sections = sections;
      pages.record_types = original;
      pages.value_names = oldNames;
    }
  });
});

it("pins a custom-only dataset's period before queuing its render grant", async () => {
  const app = application();
  const metadata = await from(app, "/api/v1/datasets/ecommerce_sales", {
    headers: { cookie },
  });
  expect(metadata.status).toBe(200);
  const dataset = z
    .object({
      metrics: z.array(z.object({ name: z.string() })),
      truncated: z.literal(false),
    })
    .parse(await metadata.json());
  expect(dataset.metrics.map((metric) => metric.name)).toContain(
    RULE.metric.metric,
  );
  expect(
    (
      await from(app, "/api/v1/datasets/ecommerce_profit", {
        headers: { cookie },
      })
    ).status,
  ).toBe(404);
  const page = pages.pages[0];
  if (!page) throw new Error("Missing test page");
  const sections = page.sections;
  page.sections = [
    {
      blocks: [
        { custom: { datasets: ["ecommerce_sales"], script: "overview" } },
      ],
    },
  ];
  try {
    const { export_id } = await queue();
    const { rows } = await pool.query<{ required_filters: unknown }>(
      "select required_filters from page_export where id=$1",
      [export_id],
    );
    const scope = z
      .array(
        z.object({
          dataset: z.string().optional(),
          condition: z.string().optional(),
        }),
      )
      .parse(rows[0]?.required_filters)
      .find((entry) => entry.dataset === "ecommerce_sales");
    expect(scope?.condition).toContain(
      "dim_ecommerce_high_level__dates.calendar_date >= @",
    );
  } finally {
    page.sections = sections;
  }
});

describe("a catalog that grows or shrinks under a queued export", () => {
  const policies = policiesBefore({
    denied: {
      "dataset.yaml": `
    - actions: [describe]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.id == "ecommerce_sales"
`,
    },
    enlarged: {
      "dataset.yaml": `
    - actions: [describe, query]
      effect: EFFECT_ALLOW
      roles: [viewer]
`,
    },
  });

  it("pins described catalog inputs independently of query access and rechecks cached metadata", async () => {
    const page = pages.pages[0];
    if (!page) throw new Error("Missing test page");
    const original = page.sections;
    page.sections = [{ blocks: [{ metric_list: {} }] }];
    try {
      const { export_id, app } = await queue();
      const { access_token } = await createPageExportRender(
        fixture.built.auth,
      ).exchange(await claim(export_id));
      const headers = { authorization: `Bearer ${access_token}` };
      const added = application(createAuthorizer(policies.url("enlarged")));
      const tree = async (authHeaders: Record<string, string>) => {
        const result = await from(added, "/api/v1/catalog/tree", {
          headers: authHeaders,
        });
        expect(result.status).toBe(200);
        return z
          .object({ datasets: z.array(z.object({ name: z.string() })) })
          .parse(await result.json())
          .datasets.map(({ name }) => name);
      };
      expect(await tree({ cookie })).toContain("ecommerce_profit");
      expect(await tree(headers)).toEqual(["ecommerce_sales"]);
      const query = await from(added, "/api/v1/query", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          dataset: "ecommerce_sales",
          aql: "explore { measures { total_net_sales_excl_vat } }",
        }),
      });
      expect(query.status).toBe(401);
      await migrator.query("select page_export_finish($1,$2)", [
        export_id,
        Buffer.from("%PDF-"),
      ]);
      const download = (target: typeof app) =>
        from(target, `/api/v1/page-exports/${export_id}`, {
          headers: { cookie },
        });
      expect((await download(app)).status).toBe(200);
      expect(
        (await download(application(createAuthorizer(policies.url("denied")))))
          .status,
      ).toBe(404);
    } finally {
      page.sections = original;
    }
  });
});

it("exchanges a single-use render grant through the anonymous app and charges failed attempts", async () => {
  const limits = createAnonymousLimits(
    { ...ANONYMOUS_LIMITS, requests: 2 },
    () => Promise.resolve({ bavail: 500, blocks: 1000 }),
  );
  const auth = {
    ...fixture.built.auth,
    anonymous: { version: 1 as const, roles: ["viewer"] },
    anonymousLimits: limits,
  };
  const app = application(undefined, { auth });
  const path = "/api/v1/page-export-render/exchange";
  const exchange = (grant: string) =>
    from(
      app,
      path,
      { method: "POST", headers: { authorization: `Bearer ${grant}` } },
      "192.0.2.118",
    );
  try {
    const { export_id } = await queue();
    const grant = await claim(export_id);
    expect((await from(app, path, { method: "POST" })).status).toBe(401);
    expect(
      (
        await from(app, "/api/v1/me", {
          headers: { authorization: `Bearer ${grant}` },
        })
      ).status,
    ).toBe(401);
    const successful = await exchange(grant);
    expect(successful.status).toBe(200);
    expect(
      z
        .object({ access_token: z.string() })
        .parse(await successful.json())
        .access_token.startsWith("mb_pr_"),
    ).toBe(true);
    expect((await exchange(grant)).status).toBe(401);
    expect((await exchange("mb_pg_invalid")).status).toBe(401);
    expect((await exchange("mb_pg_invalid")).status).toBe(429);
  } finally {
    limits.close();
  }
});

it.each(["pdf", "pptx"])(
  "preserves the request date for a %s renderer after midnight",
  async (format) => {
    let now = new Date("2026-11-24T23:59:59Z");
    const app = application(undefined, { now: () => now });
    const { export_id } = await queue(format, app);
    now = new Date("2026-11-25T00:00:01Z");
    const { access_token } = await createPageExportRender(
      fixture.built.auth,
    ).exchange(await claim(export_id));
    const response = await from(app, "/api/v1/pages/sales/overview", {
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      reference_date: "2026-11-24",
    });
  },
);

it("omits report references from both render principals when the metric has a visible report", async () => {
  const report = "report:preview/related.html";
  const ref = `${RULE.metric.dataset}.${RULE.metric.metric}`;
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values($1,'report','report','related.html','Related report',$2,array[$2],'{}')",
    [report, RULE.metric.dataset],
  );
  try {
    await migrator.query(
      "insert into catalog_edge(child_id,parent_id,level,edge_type) values($1,$2,'column','uses')",
      [report, `metric:${ref}`],
    );
    const catalog = fixture.catalog.withReports({
      visibleReportIds: () => Promise.resolve([report]),
    });
    const { export_id } = await queue();
    const renderer = createPageExportRender(fixture.built.auth);
    const { access_token } = await renderer.exchange(await claim(export_id));
    const probe = new Hono();
    probe.get("*", async (c) => {
      const person = await renderer.authenticate(c, access_token);
      const ordinary = { ...person, page_export: undefined };
      const accounts: Principal[] = [
        ordinary,
        person,
        {
          ...ordinary,
          kind: "service_account",
          id: "report_preview",
          observePreviewCatalog: () => Promise.resolve(),
        },
      ];
      return c.json(
        await Promise.all(
          accounts.map(async (account) =>
            (await catalog.getMetric(account, { name: ref })).reports.map(
              ({ label }) => label,
            ),
          ),
        ),
      );
    });
    const answer = await probe.request(`/api/v1/metrics/${ref}`);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual([["Related report"], [], []]);
  } finally {
    await migrator.query("delete from catalog_edge where child_id=$1", [
      report,
    ]);
    await migrator.query("delete from catalog_node where id=$1", [report]);
  }
});

it("reads only rendered metric-card owners under the issuing session", async () => {
  const page = pages.pages[0];
  if (!page) throw new Error("Missing test page");
  const original = page.sections;
  const other = { dataset: RULE.metric.dataset, metric: "other_owner_metric" };
  const shownPath = `/api/v1/metrics/${RULE.metric.dataset}.${RULE.metric.metric}`;
  const otherPath = `/api/v1/metrics/${other.dataset}.${other.metric}`;
  const otherId = `metric:${other.dataset}.${other.metric}`;
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,attrs,dataset,datasets)
     select $1,kind,layer,$2,attrs,dataset,datasets from catalog_node
     where id=$3`,
    [
      otherId,
      other.metric,
      `metric:${RULE.metric.dataset}.${RULE.metric.metric}`,
    ],
  );
  try {
    page.sections = [
      {
        blocks: [
          { metric_card: { metric: RULE.metric } },
          { kpi_tiles: { metrics: [other] } },
          { metric_card: { metric: other, exports: ["pptx"] } },
        ],
      },
    ];
    const { app, export_id } = await queue();
    const { access_token } = await createPageExportRender(
      fixture.built.auth,
    ).exchange(await claim(export_id));
    const headers = { authorization: `Bearer ${access_token}` };
    const ordinary = await from(app, `${shownPath}/owners`, {
      headers: { cookie },
    });
    expect(ordinary.status).toBe(200);
    expect(
      (await from(app, `${otherPath}/owners`, { headers: { cookie } })).status,
    ).toBe(200);
    const shown = await from(app, `${shownPath}/owners`, { headers });
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual(await ordinary.json());
    expect((await from(app, `${otherPath}/owners`, { headers })).status).toBe(
      401,
    );
    expect(
      (await from(app, `${shownPath}/owner`, { method: "DELETE", headers }))
        .status,
    ).toBe(401);
    expect(
      (await from(app, "/api/v1/metrics/owners", { headers })).status,
    ).toBe(401);
    await migrator.query(
      `update page_export set required_filters=(
        select jsonb_agg(item - 'owner_metrics' order by position)
        from jsonb_array_elements(required_filters) with ordinality as scope(item,position))
        where id=$1`,
      [export_id],
    );
    expect((await from(app, `${shownPath}/owners`, { headers })).status).toBe(
      401,
    );
  } finally {
    page.sections = original;
    await migrator.query("delete from catalog_node where id=$1", [otherId]);
  }
});

it("uses the queued alert day and denies direct queries to its alert-only dataset", async () => {
  const page = pages.pages[0];
  if (!page) throw new Error("Missing test page");
  const original = page.sections;
  const savedRules = pages.alert_rules;
  try {
    pages.alert_rules = [{ ...RULE, grain: "day" }];
    page.sections = [{ blocks: [{ alerts: { rules: [RULE.name] } }] }];
    const { app, export_id } = await queue(
      "pdf",
      application(undefined, { now: () => new Date("2026-10-19T23:59:59Z") }),
    );
    const { access_token } = await createPageExportRender(
      fixture.built.auth,
    ).exchange(await claim(export_id));
    const headers = { authorization: `Bearer ${access_token}` };
    const alerts = async (credentials: Record<string, string>) => {
      const response = await from(app, `/api/v1/alerts?rules=${RULE.name}`, {
        headers: credentials,
      });
      expect(response.status).toBe(200);
      return z
        .object({
          alerts: z.array(
            z.object({ period: z.object({ end: z.iso.date() }) }),
          ),
        })
        .parse(await response.json()).alerts;
    };
    expect(await alerts({ cookie })).toMatchObject([
      { period: { end: "2026-10-20" } },
    ]);
    expect(await alerts(headers)).toMatchObject([
      { period: { end: "2026-10-19" } },
    ]);
    const direct = await from(app, "/api/v1/query", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        dataset: RULE.metric.dataset,
        aql: "explore { measures { total_net_sales_excl_vat } }",
        input: {
          filters: [
            { field: "orders.channel", operator: "is", values: ["web"] },
          ],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      }),
    });
    expect(direct.status).toBe(401);
  } finally {
    page.sections = original;
    pages.alert_rules = savedRules;
  }
});

describe("an alert on a second dataset", () => {
  const policies = policiesBefore({
    granted: {
      "dataset.yaml": `
    - actions: [describe, query]
      effect: EFFECT_ALLOW
      roles: [viewer]
`,
    },
    denied: {
      "dataset.yaml": `
    - actions: [describe]
      effect: EFFECT_ALLOW
      roles: [viewer]
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.id == "ecommerce_profit"
`,
    },
  });

  it.each(["pdf", "pptx"])(
    "binds cached %s alert values to the secondary dataset at queue, render and download",
    async (format) => {
      const page = pages.pages[0];
      if (!page) throw new Error("Missing test page");
      const original = page.sections,
        savedRules = pages.alert_rules;
      const metricId = `metric:${RULE.metric.dataset}.${RULE.metric.metric}`;
      try {
        pages.alert_rules = [RULE];
        page.sections = [{ blocks: [{ alerts: { rules: [RULE.name] } }] }];
        await migrator.query(
          "update catalog_node set datasets=array[$2,'ecommerce_profit'] where id=$1",
          [metricId, RULE.metric.dataset],
        );
        const { app, export_id } = await queue(
          format,
          application(createAuthorizer(policies.url("granted"))),
        );
        const pinned = (
          await pool.query<{ datasets: string[] }>(
            "select datasets from page_export where id=$1",
            [export_id],
          )
        ).rows[0];
        expect(pinned?.datasets.sort()).toEqual([
          "ecommerce_profit",
          "ecommerce_sales",
        ]);
        const { access_token } = await createPageExportRender(
          fixture.built.auth,
        ).exchange(await claim(export_id));
        const render = async () => {
          const response = await from(
            app,
            `/api/v1/alerts?rules=${RULE.name}`,
            {
              headers: { authorization: `Bearer ${access_token}` },
            },
          );
          expect(response.status).toBe(200);
          return z
            .object({ alerts: z.array(z.unknown()) })
            .parse(await response.json()).alerts;
        };
        expect(await render()).toHaveLength(1);
        await migrator.query(
          "update catalog_node set datasets=array[$2] where id=$1",
          [metricId, RULE.metric.dataset],
        );
        expect(await render()).toEqual([]);
        await migrator.query(
          "update catalog_node set datasets=array[$2,'ecommerce_profit'] where id=$1",
          [metricId, RULE.metric.dataset],
        );
        await migrator.query("select page_export_finish($1,$2)", [
          export_id,
          format === "pdf"
            ? Buffer.from("%PDF-")
            : Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        ]);
        const download = (target: typeof app) =>
          from(target, `/api/v1/page-exports/${export_id}`, {
            headers: { cookie },
          });
        expect((await download(app)).status).toBe(200);
        expect(
          (
            await download(
              application(createAuthorizer(policies.url("denied"))),
            )
          ).status,
        ).toBe(404);
        await migrator.query(
          "update catalog_node set datasets=array[$2] where id=$1",
          [metricId, RULE.metric.dataset],
        );
        expect((await download(app)).status).toBe(404);
        await migrator.query(
          "update catalog_node set datasets=array[$2,'ecommerce_profit'] where id=$1",
          [metricId, RULE.metric.dataset],
        );
        await migrator.query(
          "update page_export set required_filters=(select jsonb_agg(value-'alert_receipts') from jsonb_array_elements(required_filters)) where id=$1",
          [export_id],
        );
        expect((await download(app)).status).toBe(404);
      } finally {
        await migrator.query(
          "update catalog_node set datasets=array[$2] where id=$1",
          [metricId, RULE.metric.dataset],
        );
        page.sections = original;
        pages.alert_rules = savedRules;
      }
    },
  );
});

describe("a scheduled picture and its downloading viewer", () => {
  const policies = policiesBefore({
    recordDenied: async () => {
      const { export_id } = await queue();
      const { rows } = await pool.query<{ requested_by: string }>(
        "select requested_by from page_export where id=$1",
        [export_id],
      );
      const person = z.string().parse(rows[0]?.requested_by);
      return {
        "dataset.yaml": `
    - actions: [describe, query]
      effect: EFFECT_ALLOW
      roles: [viewer]
`,
        "record_type.yaml": `
    - actions: [read]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: P.id == ${JSON.stringify(person)}
`,
      };
    },
    queryDenied: {
      "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.id == "ecommerce_sales"
`,
    },
    describeDenied: {
      "dataset.yaml": `
    - actions: [describe]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.id == "ecommerce_sales"
`,
    },
    secondaryDenied: {
      "dataset.yaml": `
    - actions: [describe]
      effect: EFFECT_ALLOW
      roles: [viewer]
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.id == "ecommerce_profit"
`,
    },
  });

  it("rechecks scheduled PNG record, entity and named alert permissions for the downloading viewer", async () => {
    const page = pages.pages[0];
    if (!page) throw new Error("Missing test page");
    const original = page.sections;
    const savedTypes = pages.record_types;
    const savedRules = pages.alert_rules;
    const entity = "preview_entity.key";
    const type = {
      name: "preview_note",
      entity,
      key: entity,
      fields: [],
      edit: "own" as const,
    };
    const other = await signIn(fixture.built, ["viewer"]);
    const get = (url: URL, session = cookie) =>
      from(
        application(createAuthorizer(url), { previews: true }),
        "/api/v1/pages/sales/overview/preview?theme=light",
        { headers: { cookie: session } },
      );
    const run = randomUUID();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZfoAAAAASUVORK5CYII=",
      "base64",
    );
    try {
      await migrator.query(
        "insert into catalog_node(id,kind,layer,name,attrs,datasets) values ($1,'dimension','semantic',$2,'{}',array['ecommerce_sales'])",
        [`dimension:${entity}`, entity],
      );
      await migrator.query(
        "insert into run(id,job,trigger,git_sha,started_at,finished_at,status) values($1,'chain','manual','test',now(),now(),'passed')",
        [run],
      );
      await migrator.query(
        "insert into page_preview(page_path,role,theme,png,sha256,rendered_at,run_id,catalog_datasets) values($1,'viewer','light',$2,$3,now(),$4,'{scope:page-alerts-v1}')",
        [page.path, png, createHash("sha256").update(png).digest("hex"), run],
      );
      pages.record_types = [type];
      const blocks: PageCatalog["pages"][number]["sections"][number]["blocks"] =
        [
          { records: { type: type.name, history: true } },
          { table: { columns: [{ record: type.name, show: "latest" }] } },
        ];
      for (const block of blocks) {
        page.sections = [{ blocks: [block] }];
        expect((await get(policies.url("recordDenied"))).status).toBe(404);
        const granted = await get(policies.url("recordDenied"), other);
        expect(granted.status).toBe(200);
        expect(Buffer.from(await granted.arrayBuffer())).toEqual(png);
        expect((await get(policies.url("queryDenied"), other)).status).toBe(
          404,
        );
      }
      page.sections = [{ blocks: [{ records: { type: type.name } }] }];
      const recordOnly = await queue();
      const recordGrant = await createPageExportRender(
        fixture.built.auth,
      ).exchange(await claim(recordOnly.export_id));
      const direct = await from(recordOnly.app, "/api/v1/query", {
        method: "POST",
        headers: {
          authorization: `Bearer ${recordGrant.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          dataset: "ecommerce_sales",
          aql: "explore { measures { total_net_sales_excl_vat } }",
          input: {
            filters: [
              { field: "orders.channel", operator: "is", values: ["web"] },
            ],
            conditions: [],
            sorts: [],
            dateDrills: [],
          },
        }),
      });
      expect(direct.status).toBe(401);
      const annotation = {
        name: "annotation",
        attach: {
          metrics: "any" as const,
          date: "point" as const,
          narrow_by: [],
        },
        fields: [],
        edit: "own" as const,
      };
      pages.record_types = [annotation];
      const digest = createHash("sha256").update(randomUUID()).digest();
      const authorizer = createAuthorizer(policies.url("recordDenied"));
      const records = createRecordService({
        store: createRecordStore(pool, authorizer, pages),
        authorizer,
        pool,
        catalog: fixture.datasets,
        audit: fixture.audit,
        recordTypes: [annotation],
      });
      await records.listByAttachment(
        {
          id: "report_preview",
          kind: "service_account",
          roles: ["viewer"],
          attributes: {},
          via: "api",
          client_id: null,
          observePreviewCatalog: async (inputs) => {
            await pool.query(
              "select page_preview_observe_catalog($1,$2,now()+interval '5 minutes')",
              [digest, inputs],
            );
          },
        },
        annotation.name,
        { metric: RULE.metric.metric, from: "2026-10-01", to: "2026-10-10" },
      );
      await migrator.query(
        "update page_preview set catalog_datasets=(select catalog_datasets||array['scope:page-alerts-v1'] from page_preview_catalog_scope where token_digest=$1) where run_id=$2",
        [digest, run],
      );
      const trendBlocks: PageCatalog["pages"][number]["sections"][number]["blocks"] =
        [
          { trend: { metrics: [RULE.metric] } },
          { custom: { datasets: [RULE.metric.dataset], script: "draw_trend" } },
        ];
      for (const block of trendBlocks) {
        page.sections = [{ blocks: [block] }];
        expect((await get(policies.url("recordDenied"), other)).status).toBe(
          200,
        );
        expect((await get(policies.url("recordDenied"))).status).toBe(404);
      }
      const metricId = `metric:${RULE.metric.dataset}.${RULE.metric.metric}`;
      const saved = await migrator.query<{ datasets: string[] }>(
        "select datasets from catalog_node where id=$1",
        [metricId],
      );
      expect(saved.rows).toHaveLength(1);
      await migrator.query(
        "update catalog_node set datasets=array_append(datasets,'ecommerce_profit') where id=$1",
        [metricId],
      );
      try {
        expect((await get(policies.url("recordDenied"), other)).status).toBe(
          404,
        );
      } finally {
        await migrator.query(
          "update catalog_node set datasets=$2 where id=$1",
          [metricId, saved.rows[0]?.datasets],
        );
      }
      await migrator.query(
        "update page_preview set catalog_datasets='{}' where run_id=$1",
        [run],
      );
      pages.alert_rules = [RULE];
      page.sections = [{ blocks: [{ alerts: { rules: [RULE.name] } }] }];
      expect((await get(policies.url("recordDenied"))).status).toBe(404);
      const alertDigest = createHash("sha256").update(randomUUID()).digest();
      await migrator.query(
        "update catalog_node set datasets=array_append(datasets,'ecommerce_profit') where id=$1",
        [metricId],
      );
      try {
        const rendered = await fixture
          .withAuthorizer(authorizer, [RULE])
          .service.evaluate(
            {
              id: "report_preview",
              kind: "service_account",
              roles: ["viewer"],
              attributes: {},
              via: "api",
              client_id: null,
              observePreviewCatalog: async (inputs) => {
                await pool.query(
                  "select page_preview_observe_catalog($1,$2,now()+interval '5 minutes')",
                  [alertDigest, inputs],
                );
              },
            },
            [RULE.name],
            new Date("2026-10-20T12:00:00Z"),
          );
        expect(rendered).toHaveLength(1);
        await migrator.query(
          "update page_preview set catalog_datasets=(select catalog_datasets||array['scope:page-alerts-v1',$3::text] from page_preview_catalog_scope where token_digest=$1) where run_id=$2",
          [alertDigest, run, `planned-alert:${RULE.name}`],
        );
        expect((await get(policies.url("recordDenied"))).status).toBe(200);
        expect((await get(policies.url("secondaryDenied"))).status).toBe(404);
        expect((await get(policies.url("queryDenied"))).status).toBe(404);
        expect((await get(policies.url("describeDenied"))).status).toBe(404);
        await migrator.query(
          "update catalog_node set datasets=$2 where id=$1",
          [metricId, saved.rows[0]?.datasets],
        );
        expect((await get(policies.url("recordDenied"))).status).toBe(404);
      } finally {
        await migrator.query(
          "update catalog_node set datasets=$2 where id=$1",
          [metricId, saved.rows[0]?.datasets],
        );
      }

      page.sections = [{ blocks: [{ metric_list: {} }] }];
      const catalogDigest = createHash("sha256").update(randomUUID()).digest();
      for (const seen of [[], ["ecommerce_sales"], []]) {
        await pool.query(
          "select page_preview_observe_catalog($1,$2,now()+interval '5 minutes')",
          [catalogDigest, seen],
        );
      }
      await migrator.query(
        "update page_preview set catalog_datasets=(select catalog_datasets||array['scope:page-alerts-v1'] from page_preview_catalog_scope where token_digest=$1) where run_id=$2",
        [catalogDigest, run],
      );
      const readable = await get(policies.url("recordDenied"));
      expect(readable.status).toBe(200);
      expect(Buffer.from(await readable.arrayBuffer())).toEqual(png);
      expect((await get(policies.url("describeDenied"))).status).toBe(404);
      expect((await get(policies.url("queryDenied"))).status).toBe(200);
      await migrator.query(
        "update page_preview set catalog_datasets=null where run_id=$1",
        [run],
      );
      expect((await get(policies.url("recordDenied"))).status).toBe(404);
    } finally {
      page.sections = original;
      pages.record_types = savedTypes;
      pages.alert_rules = savedRules;
    }
  });
});

it("lets jobs finish or fail a claimed export once and clears both credentials", async () => {
  const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
  try {
    for (const outcome of ["done", "failed"]) {
      const { export_id, app } = await queue();
      const finish = () =>
        jobs.query<{ ok: boolean }>("select page_export_finish($1,$2) as ok", [
          export_id,
          Buffer.from("%PDF-"),
        ]);
      const fail = () =>
        jobs.query<{ ok: boolean }>(
          "select page_export_fail($1,'render_failed') as ok",
          [export_id],
        );
      expect((await finish()).rows).toEqual([{ ok: false }]);
      expect((await fail()).rows).toEqual([{ ok: false }]);
      const claimed = await jobs.query<{ item: unknown }>(
        "select page_export_claim($1) as item",
        [export_id],
      );
      const { grant } = z
        .object({ grant: z.string() })
        .parse(claimed.rows[0]?.item);
      const { access_token } = await createPageExportRender(
        fixture.built.auth,
      ).exchange(grant);
      expect((await (outcome === "done" ? finish() : fail())).rows).toEqual([
        { ok: true },
      ]);
      expect((await finish()).rows).toEqual([{ ok: false }]);
      expect((await fail()).rows).toEqual([{ ok: false }]);
      expect(
        (await jobs.query("select page_export_claim($1) as item", [export_id]))
          .rows,
      ).toEqual([{ item: null }]);
      const result = await pool.query(
        "select status,grant_digest is null and bearer_digest is null and bearer_expires_at is null as cleared from page_export where id=$1",
        [export_id],
      );
      expect(result.rows).toEqual([{ status: outcome, cleared: true }]);
      expect(
        (
          await from(app, "/api/v1/catalog/tree", {
            headers: { authorization: `Bearer ${access_token}` },
          })
        ).status,
      ).toBe(401);
    }
  } finally {
    await jobs.end();
  }
});
