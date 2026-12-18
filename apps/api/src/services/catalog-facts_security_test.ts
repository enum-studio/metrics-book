import { DEFAULT_UI } from "./ui.js";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  every,
  publishScope,
  recordTestRun,
  seedModelTests,
  TEST_ID_KEY,
  type ModelTestsSeed,
} from "../../test/model-tests-fixture.js";
import { createAuthorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog, type AuditLog } from "../audit/audit-log.js";
import type { Report } from "../access/report-catalog.js";
import { createCatalogService } from "./catalog.js";
import type { MetricDocumentation } from "./catalog-shapes.js";
import type { DatasetCatalog } from "./query.js";
import { createModelTestsService } from "./model-tests.js";
import { createReportService } from "./reports.js";
import { notFound } from "./service-error.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

vi.setConfig({ testTimeout: 60_000 });

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const cerbos = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const principals: string[] = [];
let fixture: Fixture;
let seed: ModelTestsSeed;

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  seed = await seedModelTests(fixture);
  const { db, id, prefix } = fixture;
  // net sales is the sum of revenue (sales) less margin (finance), and the
  // product of revenue alone; a sales reader may not see margin.
  await db.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
    [
      id.netSales,
      JSON.stringify({
        tags: [
          "domain:sales",
          "tier:driver",
          "importance:high",
          "budget:growth",
        ],
        tree: [
          {
            operator: "sum",
            children: [
              { metric: `${prefix}_revenue`, sign: 1 },
              { metric: `${prefix}_margin`, sign: -1 },
            ],
          },
          {
            operator: "product",
            children: [{ metric: `${prefix}_revenue`, sign: 1 }],
          },
          {
            operator: "influences",
            children: [{ metric: `${prefix}_revenue`, sign: 1 }],
          },
        ],
      }),
    ],
  );
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

const caller = (roles: string[]) => {
  const principal = person(roles, "catalog-facts-");
  principals.push(principal.id);
  return principal;
};

const guide = (
  path: string,
  audience: "everyone" | string[],
  blocks: PageCatalog["pages"][number]["sections"][number]["blocks"],
  kind: "guide" | "dashboard" = "guide",
): PageCatalog["pages"][number] => ({
  path,
  title: `Title of ${path}`,
  parent: null,
  subpages: [],
  tab: `Title of ${path}`,
  subtitle: "",
  kind,
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  dimension: null,
  filters: [],
  exports: [],
  csv: false,
  audience,
  sections: [{ blocks }],
});

/** What a test changes about the pages and the tests service. */
type Setup = {
  pages?: Partial<PageCatalog>;
  /** Wraps the model tests service, to count or break its calls. */
  tests?: (real: ModelTestsFn) => ModelTestsFn;
  /** The audit log the real tests service writes to, in place of the working one. */
  testsAudit?: AuditLog;
  /** What mb build wrote for net sales beside its documentation. */
  built?: Pick<MetricDocumentation, "technical_owner" | "changes">;
};
type ModelTestsFn = NonNullable<
  Parameters<typeof createCatalogService>[0]["modelTests"]
>;

/**
 * The fixture catalog plus the built documentation that says where each tree
 * term lives, as mb build writes it: a tree names a metric by its key alone.
 */
function documented(built?: Setup["built"]): DatasetCatalog {
  const { prefix, sales, finance } = fixture;
  const homes: Record<string, string> = {
    [`${prefix}_revenue`]: sales,
    [`${prefix}_margin`]: finance,
  };
  const netSales = `${prefix}_net_sales`;
  if (built !== undefined) homes[netSales] = sales;
  return {
    ...fixture.datasetCatalog,
    metricDocumentation: (dataset, metric) =>
      homes[metric] === dataset
        ? {
            dataset,
            who_may_see: "",
            where_it_sits: null,
            documentation: {},
            moves_with: [],
            ...(metric === netSales && built),
          }
        : null,
  };
}

function service(withTests = false, setup: Setup = {}) {
  const { prefix, sales } = fixture;
  const metric = { dataset: sales, metric: `${prefix}_net_sales` };
  const pages: PageCatalog = {
    shell: {
      groups: [
        {
          name: "Book",
          pages: ["open", "finance_only", "dashboard", "limited"],
        },
      ],
      filters: [],
      exports: [],
      csv: false,
    },
    pages: [
      guide("open", "everyone", [{ kpi_tiles: { metrics: [metric] } }]),
      guide(
        "finance_only",
        ["finance_viewer"],
        [{ prose: { text: `Read [[${metric.dataset}.${metric.metric}]].` } }],
      ),
      guide(
        "dashboard",
        "everyone",
        [{ kpi_tiles: { metrics: [metric] } }],
        "dashboard",
      ),
      // Only a limited figure names the metric: a mask may keep it from a
      // reader, so it lists the page for no one.
      guide(
        "limited",
        "everyone",
        [
          {
            kpi_tiles: {
              metrics: [
                {
                  ...metric,
                  label: "Net sales, one channel",
                  where: [
                    {
                      field: `${sales}.channel`,
                      label: "Channel",
                      values: ["web"],
                    },
                  ],
                },
              ],
            },
          },
        ],
        "dashboard",
      ),
      // Not in the shell: never listed, whoever asks.
      guide("unlisted", "everyone", [{ kpi_tiles: { metrics: [metric] } }]),
    ],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
    areas: [{ name: "sales", label: "Sales", question: "How are sales?" }],
  };
  return createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer: cerbos,
    catalog: documented(setup.built),
    audit,
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      reports: new Map<string, Report>(),
      catalog: fixture.datasetCatalog,
      authorizer: cerbos,
      audit,
      projectRoot: process.cwd(),
    }),
    pages: { ...pages, ...setup.pages },
    ...(withTests && {
      modelTests: (setup.tests ?? ((real: ModelTestsFn) => real))(
        createModelTestsService({
          pool: fixture.pool,
          catalog: fixture.datasetCatalog,
          authorizer: cerbos,
          audit: setup.testsAudit ?? audit,
          gitSha: fixture.gitSha,
          publicDemo: false,
          testIdKey: TEST_ID_KEY,
        }),
      ),
    }),
  });
}

/** The metric page's read: the one caller that asks for the trust. */
const net = (roles: string[], withTests = false, setup: Setup = {}) =>
  service(withTests, setup).getMetric(
    caller(roles),
    { name: fixture.ask.netSales },
    withTests ? { include: ["trust"] } : undefined,
  );

it("collapses an edge with a child the reader may not see and leaves influences out", async () => {
  const { prefix, sales } = fixture;
  const answer = await net(["sales_viewer"]);
  expect(answer.tree_edges).toEqual([
    { operator: "sum", children: [{ visible: false }] },
    {
      operator: "product",
      children: [
        {
          visible: true,
          dataset: sales,
          metric: `${prefix}_revenue`,
          label: null,
          date: null,
          sign: 1,
        },
      ],
    },
  ]);
  // Nothing of the hidden child, nor of the visible one beside it, leaks.
  expect(JSON.stringify(answer.tree_edges?.[0])).not.toContain(`${prefix}_`);
});

it("shows every child of an edge to a reader who may see them all", async () => {
  const answer = await net(["admin"]);
  expect(answer.tree_edges?.[0]?.children).toMatchObject([
    { visible: true, sign: 1 },
    { visible: true, sign: -1 },
  ]);
});

it("lists only the guides this reader may see, and the metric's area", async () => {
  expect((await net(["sales_viewer"])).explained_in).toEqual({
    guides: [{ path: "open", title: "Title of open" }],
    area: { name: "sales", label: "Sales" },
  });
  const admin = (await net(["admin"])).explained_in;
  expect(admin?.guides.map((entry) => entry.path)).toEqual([
    "open",
    "finance_only",
  ]);
  expect(
    JSON.stringify((await net(["sales_viewer"])).explained_in),
  ).not.toContain("finance_only");
});

/** The pages that use a model, as `GET /catalog/models/{name}/pages` answers. */
const pagesOf = async (roles: string[], id: string) =>
  (
    await service().modelPages(caller(roles), {
      name: id.slice("dbt_model:".length),
    })
  ).pages;

it("lists the pages showing a metric the model feeds, only to whoever may see both", async () => {
  const { martSales, martFinance } = fixture.id;
  expect(await pagesOf(["sales_viewer"], martSales)).toEqual([
    { path: "open", title: "Title of open", kind: "guide" },
    { path: "dashboard", title: "Title of dashboard", kind: "dashboard" },
  ]);
  expect((await pagesOf(["admin"], martSales)).map(({ path }) => path)).toEqual(
    ["open", "finance_only", "dashboard"],
  );
  // No page names a metric of this model.
  expect(await pagesOf(["admin"], martFinance)).toEqual([]);
  // A metric the reader may not see leads to no page, though the model shows.
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\": true}'::jsonb where id = $1",
    [fixture.id.netSales],
  );
  expect(await pagesOf(["sales_viewer"], martSales)).toEqual([]);
});

it("refuses the pages of a model the reader may not see as it does one that is not there", async () => {
  const refusal = async (roles: string[], id: string) =>
    pagesOf(roles, id).then(
      () => "answered",
      (error: unknown) => (error as { code?: string }).code,
    );
  const { martSales, martFinance } = fixture.id;
  expect(await refusal(["sales_viewer"], martFinance)).toBe("node_not_found");
  expect(await refusal(["admin"], "dbt_model:no_such_model")).toBe(
    "node_not_found",
  );
  expect(await refusal(["no_such_role"], martSales)).toBe("node_not_found");
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\": true}'::jsonb where id = $1",
    [martSales],
  );
  expect(await refusal(["admin"], martSales)).toBe("node_not_found");
});

it("names the budget owner from the budget tag", async () => {
  expect((await net(["sales_viewer"])).budget_owner).toBe("growth");
  await fixture.db.query(
    'update catalog_node set attrs = attrs || \'{"tags":["domain:sales","tier:driver"]}\'::jsonb where id = $1',
    [fixture.id.netSales],
  );
  expect((await net(["sales_viewer"])).budget_owner).toBeNull();
});

it("counts the latest test results of the marts the metric reads", async () => {
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'depends_on')",
    [fixture.id.netSales, `dbt_model:${seed.model}`],
  );
  await fixture.db.query(
    "update catalog_node set layer = 'mart' where id = $1",
    [`dbt_model:${seed.model}`],
  );
  await publishScope(fixture, seed, [fixture.sales, fixture.eu]);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:03:11.000Z",
    results: every(seed, "pass"),
  });
  const answer = await net(["admin"], true);
  expect(answer.lineage_summary.marts.map((mart) => mart.id)).toContain(
    `dbt_model:${seed.model}`,
  );
  expect(answer.trust?.tests).toMatchObject({
    failing: 0,
    last_run_at: "2100-01-01T14:03:11.000Z",
  });
  expect(answer.trust?.tests.total).toBeGreaterThan(0);
  expect(answer.trust?.tests.passing).toBe(answer.trust?.tests.total);
  // Without the tests service an older deployment leaves it out.
  expect((await net(["admin"])).trust).toBeUndefined();
});

/** The mart the metric reads, with a passing run, scoped to `datasets`. */
async function readMart(datasets: string[]) {
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'depends_on')",
    [fixture.id.netSales, `dbt_model:${seed.model}`],
  );
  await fixture.db.query(
    "update catalog_node set layer = 'mart' where id = $1",
    [`dbt_model:${seed.model}`],
  );
  await publishScope(fixture, seed, datasets);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:03:11.000Z",
    results: every(seed, "pass"),
  });
}

const modelTestRows = async (principalId: string) =>
  Number(
    (
      await migrator.query<{ n: string }>(
        "select count(*) as n from audit_event where principal_id = $1 and resource_kind = 'model_tests'",
        [principalId],
      )
    ).rows[0]?.n,
  );

it("makes no test read and writes no test audit row unless the caller asks for trust", async () => {
  await readMart([fixture.sales, fixture.eu]);
  const calls = vi.fn();
  const principal = caller(["admin"]);
  const answer = await service(true, {
    tests:
      (real) =>
      (...inputs) => {
        calls();
        return real(...inputs);
      },
  }).getMetric(principal, { name: fixture.ask.netSales });
  expect(answer.trust).toBeUndefined();
  expect(calls).not.toHaveBeenCalled();
  expect(await modelTestRows(principal.id)).toBe(0);
});

it("counts only the tests the reader may see and names no hidden model", async () => {
  await readMart([fixture.sales, fixture.eu]);
  const admin = (await net(["admin"], true)).trust?.tests.total ?? 0;
  const viewer = await net(["sales_viewer"], true);
  expect(viewer.trust?.tests.total).toBeGreaterThan(0);
  expect(viewer.trust?.tests.total).toBeLessThan(admin);
  expect(JSON.stringify(viewer.trust)).not.toContain(fixture.prefix);
});

it("counts no test of a mart the reader may not see, and names no model", async () => {
  // The mart belongs to finance alone: the sales reader's page never sees it.
  await readMart([fixture.finance]);
  await fixture.db.query(
    "update catalog_node set datasets = $2::text[] where id = $1",
    [`dbt_model:${seed.model}`, [fixture.finance]],
  );
  const viewer = await net(["sales_viewer"], true);
  expect(viewer.id).toBe(fixture.id.netSales);
  // The mart answers, but every run is scoped to finance: the reader's trust
  // counts none of it, exactly, and no call was refused (the refused case has
  // its own test).
  expect(viewer.trust).toEqual({
    tests: { total: 0, passing: 0, failing: 0, last_run_at: null },
  });
  expect(JSON.stringify(viewer)).not.toContain(seed.model);
});

it("leaves trust out, rather than zeros, when every test call is refused", async () => {
  await readMart([fixture.sales, fixture.eu]);
  const calls = vi.fn();
  const answer = await net(["sales_viewer"], true, {
    tests: () => (): Promise<never> => {
      calls();
      return Promise.reject(notFound("node_not_found"));
    },
  });
  expect(calls).toHaveBeenCalled();
  expect(answer.trust).toBeUndefined();
});

it("leaves trust out when the tests service fails, and still answers the read", async () => {
  await readMart([fixture.sales, fixture.eu]);
  const answer = await net(["admin"], true, {
    tests: () => () => Promise.reject(new Error("tests are down")),
  });
  expect(answer.id).toBe(fixture.id.netSales);
  expect(answer.trust).toBeUndefined();
});

it("leaves trust out when the real tests service cannot write its audit row", async () => {
  await readMart([fixture.sales, fixture.eu]);
  const answer = await net(["admin"], true, {
    testsAudit: {
      record: () => Promise.reject(new Error("audit is down")),
    },
  });
  expect(answer.id).toBe(fixture.id.netSales);
  expect(answer.trust).toBeUndefined();
});

it("names the area only where the book shows it to this reader", async () => {
  const { prefix, finance } = fixture;
  const declared = [
    {
      name: "sales",
      label: "Sales",
      question: "How are sales?",
      metrics: [{ dataset: finance, metric: `${prefix}_margin` }],
    },
  ];
  // The area's one declared headline metric is a finance metric.
  expect(
    (await net(["sales_viewer"], false, { pages: { areas: declared } }))
      .explained_in?.area,
  ).toBeNull();
  expect(
    (await net(["admin"], false, { pages: { areas: declared } })).explained_in
      ?.area,
  ).toEqual({ name: "sales", label: "Sales" });
});

it("lists no guide whose only mention sits in a block the reader may not see", async () => {
  const { prefix, sales, finance } = fixture;
  const mixed = guide("mixed", "everyone", [
    {
      kpi_tiles: {
        metrics: [
          { dataset: sales, metric: `${prefix}_net_sales` },
          { dataset: finance, metric: `${prefix}_margin` },
        ],
      },
    },
  ]);
  const setup: Setup = {
    pages: {
      shell: {
        groups: [{ name: "Book", pages: ["mixed"] }],
        filters: [],
        exports: [],
        csv: false,
      },
      pages: [mixed],
    },
  };
  expect(
    (await net(["sales_viewer"], false, setup)).explained_in?.guides,
  ).toEqual([]);
  expect(
    (await net(["admin"], false, setup)).explained_in?.guides.map(
      (entry) => entry.path,
    ),
  ).toEqual(["mixed"]);
});

it("names the technical owner mb build recorded, and an email only to the person's own sign-in or mb", async () => {
  const { ask } = fixture;
  const ownerOf = async (
    principal: Principal,
    owner: string | null = "sales-data@example.com",
  ) =>
    (
      await service(false, { built: { technical_owner: owner } }).getMetric(
        principal,
        { name: ask.netSales },
      )
    ).technical_owner;
  const signedIn = (overrides: Partial<Principal>) => ({
    ...caller(["sales_viewer"]),
    ...overrides,
  });
  const browser = signedIn({
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  });
  const mb = signedIn({
    via: "api",
    client_id: "mb-cli",
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: "s1",
      issuedAt: 0,
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
  });
  // The person's own browser session and mb carry the email.
  expect(await ownerOf(browser)).toBe("sales-data@example.com");
  expect(await ownerOf(mb)).toBe("sales-data@example.com");
  // MCP, another OAuth client, an API key and the demo get it left out;
  // metric-facts.test.ts covers impersonation and the export renderer.
  const withheld: Principal[] = [
    caller(["sales_viewer"]),
    signedIn({
      via: "api",
      client_id: "another-app",
      connection: {
        kind: "oauth",
        id: "another-app",
        sessionId: "s1",
        issuedAt: 0,
        expiresAt: Number.MAX_SAFE_INTEGER,
      },
    }),
    signedIn({
      via: "api",
      client_id: "mb-cli",
      connection: { kind: "api_key", id: "k1" },
    }),
    { ...caller(["sales_viewer"]), kind: "anonymous", id: "anonymous" },
  ];
  for (const principal of withheld) {
    const answer = await service(false, {
      built: { technical_owner: "sales-data@example.com" },
    }).getMetric(principal, { name: ask.netSales });
    expect(answer, principal.via).not.toHaveProperty("technical_owner");
    expect(JSON.stringify(answer)).not.toContain("sales-data@example.com");
  }
  // A team name crosses every channel; null stays null.
  for (const principal of [...withheld, browser, mb])
    expect(await ownerOf(principal, "Sales data")).toBe("Sales data");
  expect(await ownerOf(caller(["sales_viewer"]), null)).toBeNull();
  expect(await net(["sales_viewer"])).not.toHaveProperty("technical_owner");
});

it("answers the definition's changes, withholding a hidden metric a subject names", async () => {
  const { prefix } = fixture;
  const built = {
    changes: {
      count: 3,
      latest: {
        subject: `Take ${prefix}_margin out of net sales`,
        at: "2026-11-12T09:30:00Z",
      },
    },
  };
  const admin = (await net(["admin"], false, { built })).changes;
  expect(admin).toEqual(built.changes);
  const viewer = (await net(["sales_viewer"], false, { built })).changes;
  expect(viewer?.count).toBe(3);
  expect(viewer?.latest?.at).toBe("2026-11-12T09:30:00Z");
  expect(viewer?.latest?.subject).toContain("out of net sales");
  expect(JSON.stringify(viewer)).not.toContain(`${prefix}_margin`);
  // A build without git, and an older catalog, leave it out.
  expect(await net(["admin"])).not.toHaveProperty("changes");
});

it("reads the time grain and time column from the metric's Values block", async () => {
  const { prefix } = fixture;
  expect(await net(["sales_viewer"])).not.toHaveProperty("time_grain");
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('values', $2::jsonb) where id = $1",
    [
      fixture.id.netSales,
      JSON.stringify({
        matures_after_days: 0,
        date: `${prefix}_sales_m.channel`,
        periods: ["28d"],
        period: "28d",
        compare: "none",
        grain: "month",
        breakdowns: {},
        breakdown: "none",
      }),
    ],
  );
  const answer = await net(["sales_viewer"]);
  expect(answer.time_grain).toBe("month");
  expect(answer.time_column).toBe(`${prefix}_sales_m.channel`);
  // `auto` follows the period the reader picks: no grain to name.
  await fixture.db.query(
    "update catalog_node set attrs = jsonb_set(attrs, '{values,grain}', '\"auto\"') where id = $1",
    [fixture.id.netSales],
  );
  const auto = await net(["sales_viewer"]);
  expect(auto).not.toHaveProperty("time_grain");
  expect(auto.time_column).toBe(`${prefix}_sales_m.channel`);
});

/** Gives net sales a Values block whose breakdowns name these fields. */
const breaksDownBy = (fields: Record<string, string>) =>
  fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('values', $2::jsonb) where id = $1",
    [
      fixture.id.netSales,
      JSON.stringify({
        matures_after_days: 0,
        date: `${fixture.prefix}_sales_m.channel`,
        periods: ["28d"],
        period: "28d",
        compare: "none",
        grain: "auto",
        breakdowns: fields,
        breakdown: "none",
      }),
    ],
  );

it("offers the Values breakdowns to split by, each once, without hidden ones", async () => {
  const { prefix } = fixture;
  // Without a Values block there are no breakdowns to name.
  expect(await net(["sales_viewer"])).not.toHaveProperty("split_by");
  await breaksDownBy({
    channel: `${prefix}_sales_m.channel`,
    route: `${prefix}_sales_m.channel`,
    customer: `${prefix}_sales_m.customer_key`,
    id: `${prefix}_cust_m.cust_id`,
    restricted: `${prefix}_cust_m.restricted_key`,
  });
  const visible = [
    `${prefix}_sales_m.channel`,
    `${prefix}_sales_m.customer_key`,
  ];
  // cust_id is hidden in AML; restricted_key belongs to finance alone.
  expect((await net(["sales_viewer"])).split_by).toEqual(visible);
  expect((await net(["admin"])).split_by).toEqual(visible);
  // Each offered field says what it is, in this reader's words: one sentence,
  // a metric they may not see unnamed, and no word of a field not offered.
  const margin = fixture.id.margin.slice("metric:".length);
  for (const [field, description] of [
    [fixture.id.channel, `Where it sold, next to ${margin}. More.`],
    [fixture.id.restrictedKey, "A finance secret."],
  ])
    await fixture.db.query(
      "update catalog_node set description = $2, attrs = attrs || '{\"defined_in_dataset\": false}'::jsonb where id = $1",
      [field, description],
    );
  const said = (await net(["sales_viewer"])).split_by_descriptions;
  expect(said?.[`${prefix}_sales_m.channel`]).toEqual({
    label: "Channel",
    text: "Where it sold, next to another metric.",
  });
  expect(visible).toEqual(expect.arrayContaining(Object.keys(said ?? {})));
  expect(JSON.stringify(said)).not.toMatch(/secret/u);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\": true}'::jsonb where id = $1",
    [fixture.id.channel],
  );
  expect((await net(["sales_viewer"])).split_by).toEqual([
    `${prefix}_sales_m.customer_key`,
  ]);
  expect(
    (await net(["sales_viewer"])).split_by_descriptions ?? {},
  ).not.toHaveProperty([`${prefix}_sales_m.channel`]);
});

it("leaves a dimension out of split_by when the reader's mask would refuse the breakdown", async () => {
  const { prefix } = fixture;
  const tag = (name: string, mask: string) =>
    fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'A tag.',
         jsonb_build_object('name', $1::text, 'description', 'A tag.',
           'applies_when', 'At the source.', 'examples', '[]'::jsonb,
           'mask', $2::text, 'aggregates', 'allowed'))`,
      [name, mask],
    );
  // A null mask merges every value into one; a hash keeps them apart.
  await tag(`${prefix}_nulled`, "null");
  await tag(`${prefix}_hashed`, "sha256");
  const carries = (id: string, name: string) =>
    fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1",
      [id, name],
    );
  await breaksDownBy({
    channel: `${prefix}_sales_m.channel`,
    customer: `${prefix}_sales_m.customer_key`,
  });
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"defined_in_dataset\": false}'::jsonb where id = $1",
    [fixture.id.channel],
  );
  await carries(fixture.id.channel, `${prefix}_nulled`);
  await carries(fixture.id.customerKey, `${prefix}_hashed`);
  const answer = await net(["sales_viewer"]);
  expect(answer.split_by).toEqual([`${prefix}_sales_m.customer_key`]);
  expect(answer.split_by_descriptions ?? {}).not.toHaveProperty([
    `${prefix}_sales_m.channel`,
  ]);
  // It has a description, which the tag's own readers get with the field.
  expect(
    (await net(["sales_viewer", `${prefix}_nulled_reader`]))
      .split_by_descriptions,
  ).toHaveProperty([`${prefix}_sales_m.channel`]);
  // The tag's own readers see the real values, so they may split by it.
  expect(
    (await net(["sales_viewer", `${prefix}_nulled_reader`])).split_by,
  ).toEqual([`${prefix}_sales_m.channel`, `${prefix}_sales_m.customer_key`]);
});

it("counts the pages and reports the metric is used on, under page visibility", async () => {
  // open and dashboard are everyone's; finance_only is finance's, and
  // unlisted is in no shell group.
  const viewer = await net(["sales_viewer"]);
  expect(viewer.used_on).toEqual({
    pages: 2,
    reports: viewer.reports.length,
  });
  const admin = await net(["admin"]);
  expect(admin.used_on).toEqual({ pages: 3, reports: admin.reports.length });
  // Explained in still lists guides alone.
  expect(admin.explained_in?.guides.map((entry) => entry.path)).toEqual([
    "open",
    "finance_only",
  ]);
});
