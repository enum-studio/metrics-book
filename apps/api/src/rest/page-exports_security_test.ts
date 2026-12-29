import { DEFAULT_UI } from "../services/ui.js";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import {
  drawnAlone,
  GUIDE_FIGURES,
  GUIDE_WORDS,
} from "@metrics-book/charts/block-view";
import { guideRanges } from "@metrics-book/charts/page-filters";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ANONYMOUS_LIMITS } from "../config.js";
import {
  createAnonymousLimits,
  type AnonymousLimits,
} from "../http/anonymous-limits.js";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import {
  BASE,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createAuthorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createApp } from "../app.js";
import { createPageExportRender } from "../auth/page-export-render.js";
import type { DataDaysReader } from "../services/clock-days.js";
import { createPageService } from "../services/pages.js";
import { createPageExports } from "../services/page-exports.js";
import { exportCatalogScope } from "../services/page-export-scope.js";
import { createPageMarkdown } from "../services/page-markdown.js";
import { createRecordService } from "../services/records.js";
import { createRecordStore } from "../services/record-store.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let cookie: string;
const pages: PageCatalog = {
  shell: {
    groups: [],
    filters: [
      { name: "period", kind: "period", default: "last_30_days" },
      { name: "country", kind: "dimension", dimension: "orders.country" },
    ],
    exports: ["present", "markdown", "pdf", "pptx"],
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
      filters: ["period"],
      exports: ["present", "markdown", "pdf", "pptx"],
      csv: true,
      sections: [
        {
          blocks: [
            { prose: { text: "Public prose" } },
            { kpi_tiles: { metrics: [RULE.metric] } },
          ],
        },
      ],
    },
    {
      // A picture's page: the prose is the PDF's alone, each number a picture.
      path: "sales/pictures",
      title: "Pictures",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Pictures",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: ["period"],
      exports: ["markdown", "pdf", "png"],
      csv: true,
      sections: [
        {
          blocks: [
            { prose: { text: "Public prose", exports: ["pdf"] } },
            { kpi_tiles: { metrics: [RULE.metric] } },
          ],
        },
      ],
    },
    {
      path: "finance/hidden",
      title: "Private title",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Private title",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: ["finance_viewer"],
      parameter: null,
      dimension: null,
      filters: [],
      exports: ["markdown"],
      csv: true,
      sections: [],
    },
    {
      path: "sales/off",
      title: "Off",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Off",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: [],
      exports: [],
      csv: true,
      sections: [{ blocks: [{ kpi_tiles: { metrics: [RULE.metric] } }] }],
    },
    {
      path: "sales/one-country",
      title: "One country",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "One country",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: ["period", "country"],
      filter_options: {
        country: { needed: "one", datasets: [RULE.metric.dataset] },
      },
      exports: ["present", "markdown", "pdf"],
      csv: true,
      sections: [{ blocks: [{ kpi_tiles: { metrics: [RULE.metric] } }] }],
    },
    {
      path: "sales/orders/[order]",
      title: "Order details",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Order details",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: "order",
      dimension: "orders.order_id",
      // Its one number stands in the header.
      header: { dataset: RULE.metric.dataset, facts: [RULE.metric] },
      filters: ["period"],
      exports: ["markdown", "pdf", "pptx"],
      csv: true,
      sections: [{ blocks: [{ prose: { text: "Public prose" } }] }],
    },
    ...[
      { path: "finance/profit", audience: ["finance_viewer"] },
      { path: "sales/family", audience: "everyone" as const },
    ].flatMap(({ path, audience }) =>
      [
        { path, parent: null, subpages: [`${path}/by-market`], audience },
        {
          path: `${path}/by-market`,
          parent: path,
          subpages: [],
          audience: "everyone" as const,
        },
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
        exports: ["present" as const, "markdown" as const],
        csv: true,
        sections: [{ blocks: [{ kpi_tiles: { metrics: [RULE.metric] } }] }],
      })),
    ),
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
function application(
  authorizer = createAuthorizer(cerbosUrl()),
  limits?: AnonymousLimits,
  days?: DataDaysReader,
) {
  const runtime = fixture.withAuthorizer(authorizer);
  const common = {
    pool,
    authorizer,
    audit: fixture.audit,
    catalog: runtime.datasets,
  };
  const pageService = createPageService({
    ...common,
    pages,
    catalogService: runtime.catalog,
    ...(days && { days }),
  });
  const records = createRecordService({
    ...common,
    store: createRecordStore(pool, authorizer, pages),
    recordTypes: [],
  });
  const pageExports = createPageExports({
    ui: DEFAULT_UI,
    gitSha: "test",
    metricCatalog: runtime.catalog,
    ...common,
    datasets: runtime.datasets,
    pageService,
    pageMarkdown: createPageMarkdown({
      ui: DEFAULT_UI,
      brand: DEFAULT_NUMBER_BRAND,
      queries: runtime.queries,
      catalog: runtime.catalog,
      records,
      alerts: runtime.service,
      now: () => NOW,
    }),
  });
  const app = createApp({
    pool,
    auth: limits
      ? {
          ...fixture.built.auth,
          anonymous: { version: 1, roles: ["viewer"] },
          anonymousLimits: limits,
        }
      : fixture.built.auth,
    logger,
    gitSha: "test",
    pageService,
    pageExports,
  });
  return { app, runtime };
}
const post = (
  app: ReturnType<typeof createApp>,
  path: string,
  signedIn: string | null = cookie,
  format = "markdown",
  address?: string,
  filters?: Record<string, string | string[]>,
) =>
  from(
    app,
    `/api/v1/pages/${path}/export`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(signedIn ? { cookie: signedIn, origin: BASE } : {}),
      },
      body: JSON.stringify({ format, filters }),
    },
    address,
  );
beforeAll(async () => {
  fixture = await alertFixture();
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
  await fixture.close();
});

it("requires a credential on export and polling", async () => {
  const { app } = application();
  expect((await post(app, "sales/overview", null)).status).toBe(401);
  expect(
    (
      await from(
        app,
        "/api/v1/page-exports/00000000-0000-0000-0000-000000000000",
      )
    ).status,
  ).toBe(401);
});
function demoLimits(queries = ANONYMOUS_LIMITS.queries) {
  return createAnonymousLimits({ ...ANONYMOUS_LIMITS, queries }, () =>
    Promise.resolve({ bavail: 500, blocks: 1000 }),
  );
}

it("wires the deployed Markdown catalog with report visibility", async () => {
  const main = await readFile(new URL("../main.ts", import.meta.url), "utf8");
  // Markdown reads the catalog directly, outside createApp's route adapters, so
  // the catalog it gets must hide the reports its reader may not see.
  const built =
    /^function catalogServices\(base: typeof services\) \{\n(.*?)^\}/msu.exec(
      main,
    )?.[1];
  expect(built).toMatch(
    /const reportService = createReportService\(\{\s*\.\.\.base,\s*reports,/u,
  );
  expect(built).toMatch(
    /const catalogService = createCatalogService\(\{\s*\.\.\.base,\s*reports: reportService,/u,
  );
  expect(built).toMatch(
    /return \{ reportService, modelTests, catalogService \};\s*$/u,
  );
  // That return is the only one, over the services the caller passed.
  expect(built?.match(/\breturn\b/gu)).toHaveLength(1);
  expect(built).not.toMatch(/\bbase\s*=/u);
  // Built over the request path's authorizer and audit log. The pages' planner
  // builds its own catalog, which decides for the planner alone.
  expect(main).toMatch(/^const live = catalogServices\(services\);$/mu);
  // Wrapped only to time its calls (http/timing.ts).
  expect(main).toMatch(
    /^const catalogService = timeService\(live\.catalogService, "catalog"\);$/mu,
  );
  expect(main).toMatch(
    /pageMarkdown: createPageMarkdown\(\{\s*queries,\s*catalog: catalogService,/u,
  );
});

it("admits only synchronous anonymous exports under the page and dataset policies", async () => {
  const limits = demoLimits();
  const { app, runtime } = application(undefined, limits);
  const rowCount = async () =>
    (
      await migrator.query<{ count: string }>(
        "select count(*) from job_request where job='page_exports'",
      )
    ).rows;
  try {
    const before = await rowCount();
    const receipt = await post(app, "sales/overview", null, "present");
    expect(receipt.status).toBe(200);
    expect(receipt.headers.get("cache-control")).toBe("no-store");
    expect(await receipt.json()).toEqual({
      format: "present",
      page: "sales/overview",
    });
    expect(runtime.reads).toEqual([]);

    for (const format of ["pdf", "pptx", "png"]) {
      const response = await post(app, "sales/overview", null, format);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "forbidden" });
    }
    expect(await rowCount()).toEqual(before);
    expect(runtime.reads).toEqual([]);
    expect(
      (
        await from(
          app,
          "/api/v1/page-exports/00000000-0000-0000-0000-000000000000",
        )
      ).status,
    ).toBe(401);

    const markdown = await post(app, "sales/overview", null);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("cache-control")).toBe("no-store");
    expect(await markdown.text()).toContain("Metrics on this page");
    expect(runtime.reads.length).toBeGreaterThan(0);

    const hidden = await post(app, "finance/hidden", null);
    const missing = await post(app, "missing", null);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());
    expect(
      (
        await pool.query(
          "select distinct decision, status from audit_event where principal_kind='anonymous' and action='export' and resource_id='page:sales/overview' order by decision",
        )
      ).rows,
    ).toEqual([
      { decision: "allow", status: "decided" },
      { decision: "deny", status: "forbidden" },
    ]);
  } finally {
    limits.close();
  }
});

it("charges both the public export and each internal query without starting unbudgeted reads", async () => {
  const limits = demoLimits(1);
  const { app, runtime } = application(undefined, limits);
  try {
    const address = "192.0.2.119";
    expect(
      (await post(app, "sales/overview", null, "present", address)).status,
    ).toBe(200);
    const refused = await post(
      app,
      "sales/overview",
      null,
      "markdown",
      address,
    );
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "demo_rate_limited" });
    const internal = await post(
      app,
      "sales/overview",
      null,
      "markdown",
      "192.0.2.120",
    );
    expect(internal.status).toBe(429);
    expect(await internal.json()).toMatchObject({ error: "demo_rate_limited" });
    expect(runtime.reads).toEqual([]);
  } finally {
    limits.close();
  }
});

it("hides a page like a missing page without reading data", async () => {
  const { app, runtime } = application();
  const hidden = await post(app, "finance/hidden");
  const missing = await post(app, "missing");
  expect(hidden.status).toBe(404);
  expect(missing.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
  expect(runtime.reads).toEqual([]);
});
it("refuses a switched-off format before any data read", async () => {
  const { app, runtime } = application();
  const result = await post(app, "sales/off");
  expect(result.status).toBe(403);
  expect(await result.json()).toMatchObject({
    error: "pages.export_off",
    field: "format",
    suggestion: "[]",
  });
  expect(runtime.reads).toEqual([]);
});
it("refuses to export a page whose needed filter is open, before any data read or job", async () => {
  const { app, runtime } = application();
  for (const format of ["markdown", "pdf"]) {
    const result = await post(app, "sales/one-country", cookie, format);
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({
      error: "pages.filter_needed",
      field: "filters.country",
    });
  }
  expect(runtime.reads).toEqual([]);
});
it("refuses to export several values of a pick: one filter, before any data read or job", async () => {
  const country = pages.shell.filters.find(({ name }) => name === "country");
  if (country === undefined) throw new Error("no country filter");
  country.pick = "one";
  try {
    const { app, runtime } = application();
    for (const format of ["markdown", "pdf"]) {
      const result = await post(
        app,
        "sales/one-country",
        cookie,
        format,
        undefined,
        { country: ["DK", "SE"] },
      );
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({
        error: "pages.filter_takes_one",
        field: "filters.country",
      });
    }
    expect(runtime.reads).toEqual([]);
  } finally {
    delete country.pick;
  }
});
it.each([
  [{ nonsense: "x" }, "pages.filter_not_offered", "filters.nonsense"],
  [{ country: ["DK"] }, "pages.filter_not_offered", "filters.country"],
  [{ period: "last month" }, "pages.filter_value_unknown", "filters.period"],
  [
    { period: "2026-11-01 to 2026-11-30" },
    "pages.filter_value_unknown",
    "filters.period",
  ],
  [
    { "kpi_tiles.0.1.unfolded": "1" },
    "pages.choice_not_offered",
    "filters.kpi_tiles.0.1.unfolded",
  ],
])(
  "refuses filters the page cannot read (%j), before any data read or job",
  async (filters, error, field) => {
    const { app, runtime } = application();
    const before = await migrator.query("select count(*) from page_export");
    for (const format of ["markdown", "pdf"]) {
      const result = await post(
        app,
        "sales/overview",
        cookie,
        format,
        undefined,
        filters,
      );
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({ error, field });
    }
    expect(runtime.reads).toEqual([]);
    expect(
      (await migrator.query("select count(*) from page_export")).rows,
    ).toEqual(before.rows);
  },
);
it("refuses a trend's step the page does not offer, before any data read or job", async () => {
  const { app, runtime } = application();
  for (const format of ["markdown", "pdf"]) {
    const result = await post(
      app,
      "sales/overview",
      cookie,
      format,
      undefined,
      {
        "trend.no_such_metric.grain": "week",
      },
    );
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({
      error: "pages.grain_not_offered",
      field: "filters.trend.no_such_metric.grain",
    });
  }
  expect(runtime.reads).toEqual([]);
});
it("refuses open rows of a table the page does not have, before any data read or job", async () => {
  const { app, runtime } = application();
  for (const format of ["markdown", "pdf"]) {
    const result = await post(
      app,
      "sales/overview",
      cookie,
      format,
      undefined,
      { "table.9.9.open": "DK" },
    );
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({
      error: "pages.open_not_offered",
      field: "filters.table.9.9.open",
    });
  }
  expect(runtime.reads).toEqual([]);
});
it("records the export decision before the first query", async () => {
  const { app, runtime } = application();
  const recorded: string[] = [];
  // Every query the export asks for, stored or not.
  const reads = runtime.queries as Required<typeof runtime.queries>;
  const observed = (["queryDataset", "queryPageDataset"] as const).map(
    (name) => {
      const query = reads[name].bind(reads) as (
        ...request: Parameters<typeof reads.queryDataset>
      ) => Promise<unknown>;
      return vi.spyOn(reads, name).mockImplementation((async (
        ...args: Parameters<typeof reads.queryDataset>
      ) => {
        const result = await pool.query<{ action: string }>(
          "select action from audit_event where principal_id=$1 and action='export' and status='decided' and resource_id=$2",
          [args[0].id, "page:sales/overview"],
        );
        recorded.push(...result.rows.map((row) => row.action));
        return query(...args);
      }) as never);
    },
  );
  try {
    const result = await post(app, "sales/overview");
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toContain("text/markdown");
    expect(await result.text()).toContain("Metrics on this page");
    expect(recorded.length).toBeGreaterThan(0);
  } finally {
    for (const spy of observed) spy.mockRestore();
  }
});
it("omits a block whose dataset may be described but not queried", async () => {
  const policy = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
`,
  });
  try {
    const { app, runtime } = application(createAuthorizer(policy.url));
    const result = await post(app, "sales/overview");
    expect(result.status).toBe(200);
    const text = await result.text();
    expect(text).toContain("Public prose");
    expect(text).not.toContain("total_net_sales_excl_vat");
    expect(text).not.toContain("Metrics on this page");
    expect(runtime.reads).toEqual([]);
  } finally {
    policy.close();
  }
});
it.each(["pdf", "pptx"])(
  "queues %s without running data queries",
  async (format) => {
    const { app, runtime } = application();
    const queued = await post(app, "sales/overview", cookie, format);
    expect(queued.status).toBe(202);
    expect(await queued.json()).toMatchObject({ status: "pending" });
    expect(runtime.reads).toEqual([]);
  },
);

const picture = (
  app: ReturnType<typeof createApp>,
  body: Record<string, unknown>,
  path = "sales/pictures",
) =>
  from(app, `/api/v1/pages/${path}/export`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: BASE,
    },
    body: JSON.stringify(body),
  });

it("queues a block's picture with that block alone, without running data queries", async () => {
  const { app, runtime } = application();
  const queued = await picture(app, {
    format: "png",
    block: "0.1",
    width: 343,
    window_width: 390,
    theme: "dark",
  });
  expect(queued.status).toBe(202);
  const { export_id } = z
    .object({ export_id: z.uuid() })
    .parse(await queued.json());
  const { rows } = await migrator.query<{
    format: string;
    block: string | null;
    width: number | null;
    window_width: number | null;
    theme: string;
    datasets: string[];
  }>(
    "select format,block,width,window_width,theme,datasets from page_export where id=$1",
    [export_id],
  );
  // The renderer draws the prose too, so the number keeps its place there.
  expect(rows).toEqual([
    {
      format: "png",
      block: "0.1",
      width: 343,
      window_width: 390,
      theme: "dark",
      datasets: [RULE.metric.dataset],
    },
  ]);
  expect(runtime.reads).toEqual([]);
});

it("lays a picture out for a window that suits its width when none is named", async () => {
  const { app } = application();
  for (const [width, expected] of [
    [343, 343],
    [560, 1280],
    [1900, 1900],
  ]) {
    const queued = await picture(app, {
      format: "png",
      block: "0.1",
      width,
      theme: "light",
    });
    const { export_id } = z
      .object({ export_id: z.uuid() })
      .parse(await queued.json());
    const { rows } = await migrator.query(
      "select window_width from page_export where id=$1",
      [export_id],
    );
    expect(rows).toEqual([{ window_width: expected }]);
  }
});

it.each([
  ["a choice its block does not offer", "kpi_tiles.0.1.unfolded", "1"],
  ["a choice of a block that is not there", "trend.0.1.metric", "x.y"],
])("refuses a picture that names %s", async (_name, key, value) => {
  const { app, runtime } = application();
  const refused = await picture(app, {
    format: "png",
    block: "0.1",
    width: 900,
    theme: "light",
    filters: { [key]: value },
  });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: "pages.choice_not_offered",
    field: `filters.${key}`,
  });
  expect(runtime.reads).toEqual([]);
  const { rows } = await migrator.query<{ decision: string }>(
    "select decision from audit_event where action='export' and resource_id='page:sales/pictures' and status='pages.choice_not_offered'",
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(new Set(rows.map((row) => row.decision))).toEqual(new Set(["deny"]));
});

it.each([
  [
    "no block for a picture",
    { format: "png", width: 900, theme: "light" },
    400,
    "pages.export_block_needed",
  ],
  [
    "a block for another format",
    { format: "pdf", block: "0.1" },
    400,
    "pages.export_block_unused",
  ],
  [
    "a place that names no block",
    { format: "png", block: "3.0", width: 900, theme: "light" },
    400,
    "pages.export_block_unknown",
  ],
  [
    "a block whose exports leave png out",
    { format: "png", block: "0.0", width: 900, theme: "light" },
    403,
    "pages.export_block_left_out",
  ],
] as const)(
  "refuses %s before queuing a file",
  async (_name, body, status, error) => {
    const { app, runtime } = application();
    const before = await migrator.query("select count(*) from page_export");
    const refused = await picture(app, body);
    expect(refused.status).toBe(status);
    expect(await refused.json()).toMatchObject({ error, field: "block" });
    expect(
      (await migrator.query("select count(*) from page_export")).rows,
    ).toEqual(before.rows);
    expect(runtime.reads).toEqual([]);
    // A block the picture may not draw is a denial in the audit, with the
    // refusal's code, as the other refusals of the export are.
    if (
      error === "pages.export_block_unknown" ||
      error === "pages.export_block_left_out"
    ) {
      const { rows } = await migrator.query<{ decision: string }>(
        "select decision from audit_event where action='export' and resource_id='page:sales/pictures' and status=$1",
        [error],
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((row) => row.decision))).toEqual(
        new Set(["deny"]),
      );
    }
  },
);

it.each([
  ["no width", { format: "png", block: "0.1", theme: "light" }, "needed"],
  [
    "a width for a PDF",
    { format: "pdf", width: 900, theme: "light" },
    "unused",
  ],
  [
    "a width under 160",
    { format: "png", block: "0.1", width: 159, theme: "dark" },
    "invalid",
  ],
  [
    "a width over 2000",
    { format: "png", block: "0.1", width: 2001, theme: "dark" },
    "invalid",
  ],
  [
    "a fractional width",
    { format: "png", block: "0.1", width: 343.5, theme: "dark" },
    "invalid",
  ],
] as const)("refuses %s before queuing a file", async (_name, body, kind) => {
  const { app, runtime } = application();
  const before = await migrator.query("select count(*) from page_export");
  const refused = await picture(app, body);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: `pages.export_width_${kind}`,
    field: "width",
  });
  expect(
    (await migrator.query("select count(*) from page_export")).rows,
  ).toEqual(before.rows);
  expect(runtime.reads).toEqual([]);
});

it.each([
  ["a window for a PDF", { format: "pdf", window_width: 900 }, "unused"],
  ["a window under 320", { window_width: 319 }, "invalid"],
  ["a window over 4000", { window_width: 4001 }, "invalid"],
  ["a fractional window", { window_width: 1280.5 }, "invalid"],
] as const)("refuses %s before queuing a file", async (_name, body, kind) => {
  const { app } = application();
  const refused = await picture(app, {
    ...(kind === "invalid" && { format: "png", block: "0.1", width: 900 }),
    theme: "light",
    ...body,
  });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: `pages.export_width_${kind}`,
    field: "window_width",
  });
});

it("refuses a picture without a theme, and a theme that is neither light nor dark", async () => {
  const { app } = application();
  const without = await picture(app, {
    format: "png",
    block: "0.1",
    width: 900,
  });
  expect(without.status).toBe(400);
  expect(await without.json()).toMatchObject({
    error: "pages.export_theme_needed",
    field: "theme",
  });
  const sepia = await picture(app, {
    format: "png",
    block: "0.1",
    width: 900,
    theme: "sepia",
  });
  expect(sepia.status).toBe(400);
  expect(await sepia.json()).toMatchObject({ error: "invalid_input" });
});

it("pins a guide's bridge to its own route, its datasets and the guide's period", async () => {
  const page = pages.pages.find(({ path }) => path === "sales/pictures");
  if (page === undefined) throw new Error("Missing test page");
  const { sections } = page;
  page.sections = [{ blocks: [{ bridge: { metric: RULE.metric } }] }];
  try {
    const { app } = application();
    const queued = await picture(app, {
      format: "png",
      block: "0.0",
      width: 900,
      theme: "light",
    });
    expect(queued.status).toBe(202);
    const { export_id } = z
      .object({ export_id: z.uuid() })
      .parse(await queued.json());
    const { rows } = await migrator.query<{
      datasets: string[];
      required_filters: {
        explained_metrics?: string[];
        condition?: string;
      }[];
    }>("select datasets,required_filters from page_export where id=$1", [
      export_id,
    ]);
    const { dataset, metric } = RULE.metric;
    expect(rows[0]?.datasets).toEqual([dataset]);
    const scopes = rows[0]?.required_filters ?? [];
    expect(scopes.flatMap((scope) => scope.explained_metrics ?? [])).toEqual([
      `${dataset}.${metric}/bridge`,
    ]);
    const { range, comparison } = guideRanges({
      today: new Date().toISOString().slice(0, 10),
    });
    const pinned = scopes.flatMap(({ condition }) => condition ?? []);
    expect(pinned).toHaveLength(1);
    for (const { start, end } of [range, comparison])
      expect(pinned[0]).toMatch(
        new RegExp(`>= @${start} and \\S+ <= @${end}\\)`, "u"),
      );
  } finally {
    page.sections = sections;
  }
});

// One list, whatever page the block stands on: a guide's words and lists.
it.each([...GUIDE_FIGURES, ...GUIDE_WORDS].filter((kind) => !drawnAlone(kind)))(
  "refuses a picture of a %s block, and audits the denial",
  async (kind) => {
    const page = pages.pages.find(({ path }) => path === "sales/pictures");
    if (page === undefined) throw new Error("Missing test page");
    const { sections } = page;
    const inputs = {
      metric: RULE.metric,
      metrics: [RULE.metric],
      text: "Public prose",
      exports: ["png" as const],
    };
    page.sections = [{ blocks: [{ [kind]: inputs }] }];
    try {
      const { app } = application();
      const denials = async () =>
        Number(
          (
            await migrator.query<{ count: string }>(
              "select count(*) from audit_event where action='export' and decision='deny' and resource_id='page:sales/pictures' and status='pages.export_block_left_out'",
            )
          ).rows[0]?.count,
        );
      const before = await denials();
      const refused = await picture(app, {
        format: "png",
        block: "0.0",
        width: 900,
        theme: "light",
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        error: "pages.export_block_left_out",
        field: "block",
        value: "0.0",
      });
      expect(await denials()).toBe(before + 1);
    } finally {
      page.sections = sections;
    }
  },
);

it("refuses a picture of a block the reader may not query, and one of a page without png", async () => {
  const policy = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
`,
  });
  try {
    const { app } = application(createAuthorizer(policy.url));
    const hidden = await picture(app, {
      format: "png",
      block: "0.1",
      width: 900,
      theme: "light",
    });
    expect(hidden.status).toBe(403);
    expect(await hidden.json()).toMatchObject({
      error: "pages.export_block_left_out",
      suggestion:
        "No block of this page can be downloaded as a picture; export the page as a PDF.",
    });
  } finally {
    policy.close();
  }
  const { app } = application();
  const off = await picture(
    app,
    { format: "png", block: "0.1", width: 900, theme: "light" },
    "sales/overview",
  );
  expect(off.status).toBe(403);
  expect(await off.json()).toMatchObject({ error: "pages.export_off" });
});

it("pins the period of a dataset only an entity page's header measures", async () => {
  const { app } = application();
  const queued = await post(app, "sales/orders/42", cookie, "pdf");
  expect(queued.status).toBe(202);
  const { export_id } = z
    .object({ export_id: z.uuid() })
    .parse(await queued.json());
  const { rows } = await migrator.query<{
    required_filters: { dataset?: string; condition?: string }[];
  }>("select required_filters from page_export where id=$1", [export_id]);
  const pinned = rows[0]?.required_filters.filter(
    ({ condition }) => condition !== undefined,
  );
  expect(pinned).toEqual([
    {
      dataset: RULE.metric.dataset,
      condition: expect.stringMatching(/ >= @\d{4}-\d\d-\d\d and /u) as string,
    },
  ]);
});

it("tells a renderer the pinned days of its own datasets, not the days when it runs", async () => {
  const own = `${RULE.metric.dataset}.${RULE.metric.metric}`;
  let today = "2026-12-23";
  const days: DataDaysReader = {
    today: () => today,
    read: () =>
      Promise.resolve({
        today,
        through: "2026-12-22",
        late: { [own]: "2026-12-19", "unpinned.secret_cost": "2026-12-18" },
      }),
  };
  const { app } = application(undefined, undefined, days);
  const queued = await post(app, "sales/overview", cookie, "pdf");
  expect(queued.status).toBe(202);
  const { export_id } = z
    .object({ export_id: z.uuid() })
    .parse(await queued.json());
  const { rows } = await migrator.query<{
    required_filters: Record<string, unknown>[];
  }>("select required_filters from page_export where id=$1", [export_id]);
  const scope = exportCatalogScope.parse(
    rows[0]?.required_filters.find((each) => "catalog_datasets" in each),
  );
  const pinned = {
    today: "2026-12-23",
    through: "2026-12-22",
    late: { [own]: "2026-12-19" },
  };
  expect(scope.days).toEqual(pinned);
  expect(JSON.stringify(rows[0]?.required_filters)).not.toContain(
    "secret_cost",
  );
  // The render starts after midnight and still reads the day it was asked on,
  // through its own credential.
  today = "2026-12-24";
  const grant = `mb_pg_${randomBytes(32).toString("hex")}`;
  await migrator.query(
    "update page_export set status='running',grant_digest=$2,grant_expires_at=now()+interval '3 minutes' where id=$1",
    [export_id, createHash("sha256").update(grant).digest()],
  );
  const { access_token } = await createPageExportRender(
    fixture.built.auth,
  ).exchange(grant);
  const read = await from(app, "/api/v1/pages/sales/overview", {
    headers: { authorization: `Bearer ${access_token}` },
  });
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ days: pinned });
});

it("authorizes and audits Present without querying data or queuing a file", async () => {
  const { app, runtime } = application();
  const before = await pool.query("select count(*) from page_export");
  const response = await post(app, "sales/overview", cookie, "present");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    format: "present",
    page: "sales/overview",
  });
  expect(runtime.reads).toEqual([]);
  expect((await pool.query("select count(*) from page_export")).rows).toEqual(
    before.rows,
  );
  expect(
    (
      await pool.query(
        "select resource_id,decision,status from audit_event where request_id=$1 and action='export'",
        [response.headers.get("x-request-id")],
      )
    ).rows,
  ).toEqual([
    {
      resource_id: "page:sales/overview",
      decision: "allow",
      status: "decided",
    },
  ]);
});

it("checks Present credentials, page visibility and the format switch", async () => {
  const { app, runtime } = application();
  expect((await post(app, "sales/overview", null, "present")).status).toBe(401);
  const hidden = await post(app, "finance/hidden", cookie, "present");
  const missing = await post(app, "missing", cookie, "present");
  expect(hidden.status).toBe(404);
  expect(missing.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
  const off = await post(app, "sales/off", cookie, "present");
  expect(off.status).toBe(403);
  expect(await off.json()).toMatchObject({ error: "pages.export_off" });
  expect(runtime.reads).toEqual([]);
});

it("refuses Present when page view is allowed but export is denied", async () => {
  const policy = startCerbosPolicy({
    "page.yaml": `
    - actions: [export]
      effect: EFFECT_DENY
      roles: [viewer]
`,
  });
  try {
    const { app, runtime } = application(createAuthorizer(policy.url));
    const response = await post(app, "sales/overview", cookie, "present");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "forbidden" });
    expect(runtime.reads).toEqual([]);
    expect(
      (
        await pool.query(
          "select decision from audit_event where request_id=$1 and action='export'",
          [response.headers.get("x-request-id")],
        )
      ).rows,
    ).toEqual([{ decision: "deny" }]);
  } finally {
    policy.close();
  }
});

it("hides a sub page whose parent is hidden like a missing page, in every format", async () => {
  const { app, runtime } = application();
  for (const format of ["markdown", "present"]) {
    const sub = await post(app, "finance/profit/by-market", cookie, format);
    const missing = await post(app, "missing", cookie, format);
    expect(sub.status, format).toBe(404);
    expect(await sub.json(), format).toEqual(await missing.json());
  }
  expect(runtime.reads).toEqual([]);
});

it("refuses a sub page's export when its parent's export is denied", async () => {
  const policy = startCerbosPolicy({
    "page.yaml": `
    - actions: [export]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.attr.path == "sales/family"
`,
  });
  try {
    const { app, runtime } = application(createAuthorizer(policy.url));
    for (const format of ["markdown", "present"]) {
      const response = await post(
        app,
        "sales/family/by-market",
        cookie,
        format,
      );
      expect(response.status, format).toBe(403);
      expect(await response.json()).toMatchObject({ error: "forbidden" });
      expect(
        (
          await pool.query(
            "select decision from audit_event where request_id=$1 and action='export'",
            [response.headers.get("x-request-id")],
          )
        ).rows,
      ).toEqual([{ decision: "deny" }]);
    }
    expect(runtime.reads).toEqual([]);
    const markdown = await post(app, "sales/overview", cookie);
    expect(markdown.status).toBe(200);
  } finally {
    policy.close();
  }
});

it("withholds a Present receipt when the export audit fails", async () => {
  const { app, runtime } = application();
  const record = vi
    .spyOn(fixture.audit, "record")
    .mockRejectedValue(new Error("audit unavailable"));
  try {
    const response = await post(app, "sales/overview", cookie, "present");
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("format");
    expect(runtime.reads).toEqual([]);
  } finally {
    record.mockRestore();
  }
});

it.each([
  ["pdf", "pending"],
  ["pdf", "done"],
  ["pptx", "pending"],
  ["pptx", "done"],
])(
  "withholds a %s %s export after its format is disabled",
  async (format, status) => {
    const { app } = application();
    const queued = await post(app, "sales/overview", cookie, format);
    expect(queued.status).toBe(202);
    const { export_id } = z
      .object({ export_id: z.uuid() })
      .parse(await queued.json());
    if (status === "done")
      await migrator.query(
        "update page_export set status='done',file=$2 where id=$1",
        [
          export_id,
          format === "pdf" ? Buffer.from("%PDF-") : Buffer.from([80, 75, 3, 4]),
        ],
      );
    const download = () =>
      from(app, `/api/v1/page-exports/${export_id}`, { headers: { cookie } });
    expect((await download()).status).toBe(status === "done" ? 200 : 202);
    const page = pages.pages[0];
    if (!page) throw new Error("Missing export page");
    const enabled = page.exports;
    page.exports = enabled.filter((entry) => entry !== format);
    try {
      const response = await download();
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: "not_found" });
      expect(
        (
          await pool.query(
            "select decision,status from audit_event where request_id=$1 and resource_kind='page_export' and action='export'",
            [response.headers.get("x-request-id")],
          )
        ).rows,
      ).toEqual([{ decision: "deny", status: "not_found" }]);
    } finally {
      page.exports = enabled;
    }
  },
);
