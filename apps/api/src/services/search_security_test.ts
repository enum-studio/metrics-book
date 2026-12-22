import { DEFAULT_UI } from "./ui.js";
import { createReportService } from "./reports.js";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createAuditLog } from "../audit/audit-log.js";
import { createAuthorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { QueryEmbedder } from "../embedding/embedder.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { createRateLimiter } from "./rate-limit.js";
import { createSearchService } from "./search.js";
import { searchPages } from "./search-pages.js";
import { SEARCH_SQL } from "./search.js";
import { VISIBLE } from "./lineage.js";
import { fakeEmbedder } from "../../test/fake-embedder.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
let fixture: Fixture;
const principals: string[] = [];
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(async () => fixture.remove());
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await migrator.query(
    "delete from query_rate where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), api.end(), auditPool.end()]);
});

const ROLES: [string[], ("sales" | "eu" | "finance")[]][] = [
  [["viewer"], ["sales", "eu"]],
  [["sales_viewer"], ["sales", "eu"]],
  [["finance_viewer"], ["finance"]],
  [["admin"], ["sales", "eu", "finance"]],
  [["unassigned"], []],
  [[], []],
];

describe("search applies authorization in the SQL result", () => {
  it("holds the catalog's exact VISIBLE literal in search", () => {
    expect(VISIBLE).toBe(
      "((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))",
    );
    expect(SEARCH_SQL).toContain(VISIBLE);
    expect(SEARCH_SQL).not.toContain("<@");
  });

  it.each(ROLES)(
    "roles %j get identical hybrid answers with hidden nodes present or absent",
    async (roles, visible) => {
      const principal = person(roles, "search-security-");
      principals.push(principal.id);
      const authorizer = createAuthorizer(cerbosUrl());
      const reportPaths = [
        fixture.id.salesReport.slice(7),
        fixture.id.financeReport.slice(7),
      ];
      const reportDecisions = await authorizer.authorize(
        principal,
        "view",
        reportPaths.map((id) => ({
          id,
          kind: "report",
          attr: { audience: ["finance_viewer"] },
        })),
      );
      const service = createSearchService({
        pool: {
          connect: () => fixture.pool.connect(),
          query: api.query.bind(api),
        },
        authorizer,
        catalog: fixture.datasetCatalog,
        reports: {
          names: () => reportPaths,
          attributes: () => Promise.resolve({ audience: ["finance_viewer"] }),
        },
        audit: createAuditLog(auditPool, api),
        limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
        embedder: fakeEmbedder(),
      });
      const vector = JSON.stringify([1, ...Array<number>(1535).fill(0)]);
      await fixture.db.query(
        "update catalog_node set search_text = 'visibilityword', embedding = $2::vector, embedding_model = 'text-embedding-3-large', embedding_hash = repeat('a', 64) where id = any($1::text[])",
        [Object.values(fixture.id), vector],
      );
      await fixture.db.query(
        "update catalog_node set datasets = datasets || $2::text[] where id = $1",
        [fixture.id.margin, [fixture.sales]],
      );
      const { rows: nodes } = await fixture.db.query<{
        id: string;
        kind: string;
        datasets: string[];
        dataset: string | null;
      }>(
        "select id, kind, datasets, dataset from catalog_node where id = any($1::text[])",
        [Object.values(fixture.id)],
      );
      const allowedDatasets = visible.map((name) => fixture[name]);
      const hidden = nodes
        .filter((node) => {
          if (node.id.startsWith("template:")) return false;
          const accessible =
            (node.kind === "term" && node.datasets.length === 0) ||
            node.datasets.some((dataset) => allowedDatasets.includes(dataset));
          const owner =
            !["metric", "dataset"].includes(node.kind) ||
            (node.dataset !== null && allowedDatasets.includes(node.dataset));
          const report =
            node.kind !== "report" ||
            reportDecisions[reportPaths.indexOf(node.id.slice(7))] === true;
          return !accessible || !owner || !report;
        })
        .map((node) => node.id);
      const queries = [
        "visibilityword",
        fixture.id.margin,
        fixture.id.unused,
        fixture.id.salesReport,
      ];
      for (const query of queries) {
        const input = { query, include_templates: true, limit: 5 };
        const before = await service.search(principal, input);
        expect(before.mode).toBe("hybrid");
        expect(before).toHaveProperty("truncated", expect.any(Boolean));
        expect(before.anchors.some((hit) => hidden.includes(hit.id))).toBe(
          false,
        );
        const all = await service.search(principal, { ...input, limit: 50 });
        expect(all.anchors.some((hit) => hidden.includes(hit.id))).toBe(false);
        await fixture.db.query("savepoint hidden_nodes");
        try {
          await fixture.db.query(
            "delete from catalog_node where id = any($1::text[])",
            [hidden],
          );
          expect(await service.search(principal, input)).toEqual(before);
          expect(
            await service.search(principal, { ...input, limit: 50 }),
          ).toEqual(all);
        } finally {
          await fixture.db.query("rollback to savepoint hidden_nodes");
        }
        expect(await service.search(principal, input)).toEqual(before);
        expect(
          await service.search(principal, { ...input, limit: 50 }),
        ).toEqual(all);
      }
    },
  );

  it("does not let hidden, orphan, denied-report or unsearchable embeddings change words mode", async () => {
    const principal = person(["viewer"], "search-security-");
    principals.push(principal.id);
    const service = createSearchService({
      pool: {
        connect: () => fixture.pool.connect(),
        query: api.query.bind(api),
      },
      authorizer: createAuthorizer(cerbosUrl()),
      catalog: fixture.datasetCatalog,
      reports: {
        names: () => [fixture.id.salesReport.slice(7)],
        attributes: () => Promise.resolve({ audience: ["finance_viewer"] }),
      },
      audit: createAuditLog(auditPool, api),
      limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
      embedder: fakeEmbedder(),
    });
    await fixture.db.query(
      "update catalog_node set attrs = attrs || '{\"searchable\": false}'::jsonb where id = $1",
      [fixture.id.euSales],
    );
    const input = { query: fixture.id.netSales, limit: 50 };
    const before = await service.search(principal, input);
    expect(before.mode).toBe("words");
    expect(before.notice).toMatch(/documents.*not embedded/i);
    await fixture.db.query(
      "update catalog_node set embedding = $2::vector, embedding_model = 'text-embedding-3-large', embedding_hash = repeat('a', 64) where id = any($1::text[])",
      [
        [
          fixture.id.margin,
          fixture.id.unused,
          fixture.id.salesReport,
          fixture.id.euSales,
        ],
        JSON.stringify([1, ...Array<number>(1535).fill(0)]),
      ],
    );
    expect(await service.search(principal, input)).toEqual(before);
  });

  it.each(ROLES)(
    "roles %j cannot find a hidden metric by exact id",
    async (roles, visible) => {
      const principal: Principal = person(roles, "search-security-");
      principals.push(principal.id);
      await fixture.db.query(
        "update catalog_node set search_text = case when id = $1 then 'margin cost' when id = $2 then 'margin report' when id = $3 then 'fct_finance' when id = $4 then 'cost' else search_text end where id = any($5::text[])",
        [
          fixture.id.margin,
          fixture.id.financeReport,
          fixture.id.martFinance,
          fixture.id.cost,
          [
            fixture.id.margin,
            fixture.id.financeReport,
            fixture.id.martFinance,
            fixture.id.cost,
          ],
        ],
      );
      const service = createSearchService({
        pool: {
          connect: () => fixture.pool.connect(),
          query: api.query.bind(api),
        },
        authorizer: createAuthorizer(cerbosUrl()),
        catalog: fixture.datasetCatalog,
        reports: {
          names: () => [
            fixture.id.salesReport.slice(7),
            fixture.id.financeReport.slice(7),
          ],
          attributes: (path) =>
            Promise.resolve({
              audience: [
                path.includes("finance") ? "finance_viewer" : "viewer",
              ],
            }),
        },
        audit: createAuditLog(auditPool, api),
        limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
        embedder: null,
      });
      for (const query of [
        fixture.id.margin,
        "margin",
        "fct_finance",
        "cost",
      ]) {
        const result = await service.search(principal, {
          query,
          include_templates: true,
        });
        if (
          visible.includes("finance") &&
          (query === fixture.id.margin || query === "margin")
        )
          expect(
            result.anchors.some((hit) => hit.id === fixture.id.margin),
          ).toBe(true);
        if (query === "margin" && visible.includes("finance"))
          expect(
            result.anchors.some((hit) => hit.id === fixture.id.financeReport),
          ).toBe(true);
        if (!visible.includes("finance")) {
          expect(
            result.anchors.some((hit) => hit.id === fixture.id.margin),
          ).toBe(false);
          expect(
            result.anchors.some((hit) => hit.id === fixture.id.financeReport),
          ).toBe(false);
          expect(
            result.anchors.some((hit) => hit.id === fixture.id.martFinance),
          ).toBe(false);
          expect(result.anchors.some((hit) => hit.id === fixture.id.cost)).toBe(
            false,
          );
        }
        expect(result.anchors.some((hit) => hit.id === fixture.id.unused)).toBe(
          false,
        );
      }
    },
  );
});

it.each(["viewer", "sales_viewer"])(
  "filters report hits and counts by view for %s",
  async (role) => {
    const principal = person([role], "search-security-");
    principals.push(principal.id);
    const service = createSearchService({
      pool: { ...fixture.pool, query: api.query.bind(api) },
      authorizer: createAuthorizer(cerbosUrl()),
      catalog: fixture.datasetCatalog,
      reports: {
        names: () => [fixture.id.salesReport.slice(7)],
        attributes: () => Promise.resolve({ audience: ["viewer"] }),
      },
      audit: createAuditLog(auditPool, api),
      limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
      embedder: null,
    });
    const input = {
      query: fixture.id.salesReport,
      kinds: ["report"],
      limit: 1,
    };
    const present = await service.search(principal, input);
    expect(present.anchors.map((node) => node.id)).toEqual(
      role === "viewer" ? [fixture.id.salesReport] : [],
    );
    expect(present.truncated).toBe(false);
    if (role === "sales_viewer") {
      await fixture.db.query("savepoint denied_report");
      await fixture.db.query("delete from catalog_node where id = $1", [
        fixture.id.salesReport,
      ]);
      try {
        expect(await service.search(principal, input)).toEqual(present);
      } finally {
        await fixture.db.query("rollback to savepoint denied_report");
      }
    }
  },
);

it("filters by labels without finding a hidden labelled node, and refuses a malformed filter", async () => {
  const principal = person(["sales_viewer"], "search-security-");
  principals.push(principal.id);
  const service = createSearchService({
    pool: {
      connect: () => fixture.pool.connect(),
      query: api.query.bind(api),
    },
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    reports: {
      names: () => [],
      attributes: () => Promise.resolve({ audience: ["finance_viewer"] }),
    },
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
    embedder: fakeEmbedder(),
  });
  const label = `l${fixture.prefix}`;
  await fixture.db.query(
    `update catalog_node set attrs = attrs || jsonb_build_object('labels', jsonb_build_array($2::text))
      where id = any($1::text[])`,
    [[fixture.id.netSales, fixture.id.margin], label],
  );
  for (const query of [fixture.id.netSales, fixture.id.margin]) {
    const found = await service.search(principal, {
      query,
      limit: 50,
      labels: [label],
    });
    expect(found.anchors.map((hit) => hit.id)).toEqual(
      query === fixture.id.netSales ? [fixture.id.netSales] : [],
    );
    expect(
      (
        await service.search(principal, {
          query,
          limit: 50,
          labels: ["no_such_label"],
        })
      ).anchors,
    ).toEqual([]);
  }
  for (const labels of [[], ["Not A Label"], Array(21).fill("a")])
    await expect(
      service.search(principal, { query: "sales", labels }),
    ).rejects.toMatchObject({ code: "invalid_labels", status: 400 });
});

it("fails closed when report Cerbos is unavailable despite visible datasets", async () => {
  const principal = person(["viewer"], "search-security-");
  principals.push(principal.id);
  const path = fixture.id.salesReport.slice(7);
  const audit = createAuditLog(auditPool, api);
  const reports = createReportService({
    ui: DEFAULT_UI,
    pool: fixture.pool,
    reports: new Map([
      [
        path,
        {
          path,
          label: "Sales",
          description: "Report.",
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
    ]),
    catalog: fixture.datasetCatalog,
    authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
    audit,
    projectRoot: process.cwd(),
  });
  const service = createSearchService({
    pool: { ...fixture.pool, query: api.query.bind(api) },
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    reports,
    audit,
    limiter: createRateLimiter(api),
    embedder: null,
  });
  await expect(
    service.search(principal, { query: fixture.id.salesReport }),
  ).rejects.toMatchObject({ status: 503, code: "unavailable" });
});

describe("reports in search", () => {
  const secret = "Which partner do we drop?";
  const page = (
    path: string,
    audience: CatalogPage["audience"],
    family: Partial<CatalogPage> = {},
  ): CatalogPage => ({
    path,
    title: path,
    parent: null,
    subpages: [],
    tab: path,
    subtitle: "",
    kind: "dashboard",
    layout_definition: STANDARD_LAYOUT,
    parameter: null,
    dimension: null,
    filters: [],
    exports: [],
    csv: false,
    audience,
    sections: [],
    about: [
      [
        {
          section: "question",
          name: "Question",
          origin: "core",
          text: `${path}: ${secret}`,
        },
      ],
    ],
    ...family,
  });
  const print: NonNullable<Principal["page_export"]> = {
    id: "00000000-0000-4000-8000-000000000001",
    format: "pdf",
    catalog_datasets: [],
    query_datasets: [],
    row_scopes: {},
    alert_sources: {},
    record_sources: {},
    alert_rules: [],
    reference_date: "2026-11-28",
    conditions: [],
    filters: [],
  };
  const OPEN = page("sales/overview", "everyone");
  const HIDDEN = [
    page("finance/costs", ["finance_viewer"], {
      subpages: ["finance/costs/by-market"],
    }),
    // Open itself, and closed by its parent.
    page("finance/costs/by-market", "everyone", { parent: "finance/costs" }),
  ];
  const service = (
    pages: CatalogPage[],
    authorizer = createAuthorizer(cerbosUrl()),
    embedder: QueryEmbedder | null = null,
    limit = 1000,
  ) =>
    createSearchService({
      pool: {
        connect: () => fixture.pool.connect(),
        query: api.query.bind(api),
      },
      authorizer,
      catalog: fixture.datasetCatalog,
      reports: { names: () => [], attributes: () => Promise.resolve(null) },
      pages: {
        shell: { groups: [], filters: [], exports: [], csv: true },
        pages,
        record_types: [],
      },
      audit: createAuditLog(auditPool, api),
      limiter: createRateLimiter(api, { limit, windowSeconds: 86400 }),
      embedder,
    });
  const reader = (roles: string[]) => {
    const principal = person(roles, "search-security-");
    principals.push(principal.id);
    return principal;
  };

  it.each([["viewer"], ["sales_viewer"]])(
    "answers %s as if a report they may not open did not exist",
    async (role) => {
      const principal = reader([role]);
      const all = service([OPEN, ...HIDDEN]);
      const without = service([OPEN]);
      for (const query of [
        "partner drop",
        "finance/costs",
        "page:finance/costs/by-market",
        "finance costs market partner",
      ])
        for (const limit of [1, 50]) {
          const answer = await all.search(principal, { query, limit });
          expect(answer).toEqual(
            await without.search(principal, { query, limit }),
          );
          expect(JSON.stringify(answer)).not.toContain("finance/costs:");
        }
      expect(
        (
          await all.search(principal, {
            query: "partner drop",
            kinds: ["page"],
          })
        ).anchors.map(({ id }) => id),
      ).toEqual(["page:sales/overview"]);
    },
  );

  it("gives a reader of the parent both, and a person without a role none", async () => {
    const search = service([OPEN, ...HIDDEN]);
    const ids = async (roles: string[]) =>
      (
        await search.search(reader(roles), {
          query: "partner drop",
          kinds: ["page"],
        })
      ).anchors.map(({ id }) => id);
    expect((await ids(["viewer", "finance_viewer"])).sort()).toEqual([
      "page:finance/costs",
      "page:finance/costs/by-market",
      "page:sales/overview",
    ]);
    expect(await ids([])).toEqual([]);
  });

  it("refuses when the page decision cannot be made", async () => {
    const real = createAuthorizer(cerbosUrl());
    const failing = {
      ...real,
      authorize: (...asked: Parameters<typeof real.authorize>) =>
        asked[2].some(({ kind }) => kind === "page")
          ? Promise.reject(new Error("cerbos is down"))
          : real.authorize(...asked),
    };
    await expect(
      service([OPEN], failing).search(reader(["admin"]), {
        query: "partner drop",
      }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("does not call missing embeddings a fault when only reports are asked for", async () => {
    const embedder = fakeEmbedder();
    const embed = vi.spyOn(embedder, "embed");
    const answer = await service([OPEN], undefined, embedder).search(
      reader(["viewer"]),
      { query: "partner drop", kinds: ["page"] },
    );
    expect(answer.anchors.map(({ id }) => id)).toEqual([`page:${OPEN.path}`]);
    expect(answer).toMatchObject({ mode: "words" });
    expect(answer.notice).toBeUndefined();
    expect(embed).not.toHaveBeenCalled();
  });

  it.each([
    ["a preview", { observePreviewCatalog: () => Promise.resolve() }],
    ["a print", { page_export: print }],
  ] as const)("finds no report for %s of one page", async (_, session) => {
    const answer = await service([OPEN]).search(
      { ...reader(["viewer"]), ...session },
      { query: "partner drop", kinds: ["page"] },
    );
    expect(answer.anchors).toEqual([]);
  });

  it("reads many long reports for the longest query within the api's statement timeout", async () => {
    // Every word is its own stem: the most a query of 8192 characters can hold.
    const words = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        (index + 46656).toString(36),
      ).join(" ");
    const many = Array.from({ length: 150 }, (_, index) =>
      page(`sales/page-${String(index)} ${words(900)}`, "everyone"),
    );
    const client = await api.connect();
    try {
      await client.query("begin read only");
      await client.query("set local statement_timeout = 2000");
      const found = await searchPages(client, many, {
        query: words(2000).slice(0, 8192),
        labels: undefined,
        limit: 10,
        rank: (position) => 1 / position,
      });
      expect(found.anchors).toHaveLength(10);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("asks about no report for a refused query or a caller past the limit", async () => {
    const authorizer = createAuthorizer(cerbosUrl());
    const asked = vi.spyOn(authorizer, "authorize");
    const pagesAsked = () =>
      asked.mock.calls.filter(([, , resources]) =>
        resources.some(({ kind }) => kind === "page"),
      ).length;
    const principal = reader(["viewer"]);
    const limited = service([OPEN], authorizer, null, 1);
    const ask = (query: string) =>
      limited.search(principal, { query, kinds: ["page"] });
    await expect(ask(" ")).rejects.toMatchObject({ status: 400 });
    expect(pagesAsked()).toBe(0);
    await ask("partner drop");
    expect(pagesAsked()).toBe(1);
    await expect(ask("partner drop")).rejects.toMatchObject({ status: 429 });
    expect(pagesAsked()).toBe(1);
  });
});
