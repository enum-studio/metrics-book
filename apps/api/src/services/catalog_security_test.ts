import { DEFAULT_UI } from "./ui.js";
import { bestAsyncCpuCost, expectLinearCost } from "../../test/linear-cost.js";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { loadDatasetCatalog } from "../access/catalog.js";
import { visibleDatasets } from "./visibility.js";
import { createSearchService, SEARCH_SQL } from "./search.js";
import { createRateLimiter } from "./rate-limit.js";
import type { Report } from "../access/report-catalog.js";
import { createReportService } from "./reports.js";
import { createServer } from "node:net";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  allowing,
  type Fixture,
  person,
  seedCatalog,
  seedMetricLinks,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { projectSourceSettings } from "../access/project-source.js";
import { type AuditLog, createAuditLog } from "../audit/audit-log.js";
import { AuditUnavailable } from "../audit/audit-log.js";
import type { DatasetAnswer } from "./catalog-shapes.js";
import { CATALOG_STATEMENTS, createCatalogService } from "./catalog.js";
import { LABEL_STATEMENTS } from "./labels.js";
import { POLICY_TAG_STATEMENTS } from "./policy-tag-catalog.js";
import { DATA_FRESHNESS_STATEMENT } from "./catalog-data-freshness.js";
import {
  catalogTreeAnswer,
  MODEL_PAGE_SIZE,
  TREE_LIMIT,
  TREE_MODELS_STATEMENT,
  TREE_STATEMENT,
  type TreeRow,
} from "./catalog-tree.js";
import { SOURCES_STATEMENT } from "./pipeline-catalog.js";
import { deadlinedPool } from "./deadlined-pool.js";
import {
  MODELS_STATEMENT,
  SHOWN_COLUMNS_STATEMENT,
} from "./catalog-models-sql.js";
import { LINEAGE_STATEMENTS, VISIBLE } from "./lineage.js";
import { ServiceError } from "./query.js";
import { catalogGraph } from "./catalog-graph.js";
import {
  definitionTexts,
  describedMetricTexts,
  metricText,
  metricTextParts,
  VISIBLE_METRICS,
  VISIBLE_FIELDS,
  VISIBLE_MODELS,
  METRIC_TEXT_PARTS,
  METRIC_TEXT_STATEMENT,
} from "./metric-text.js";
import { z } from "zod";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import {
  auth,
  BASE,
  connect,
  mcp,
  register,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { createApp } from "../app.js";
import { logger } from "../../test/log-sink.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { termAnswer } from "./catalog-shapes.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";

vi.setConfig({ testTimeout: 60_000 });

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const cerbos = createAuthorizer(cerbosUrl());
const principals: string[] = [];

function reportsFor(decider = createAuthorizer(cerbosUrl())) {
  return createReportService({
    ui: DEFAULT_UI,
    pool: fixture.pool,
    reports: new Map<string, Report>(
      [fixture.id.salesReport, fixture.id.financeReport].map((id) => [
        id.slice(7),
        {
          path: id.slice(7),
          label: id,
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
      ]),
    ),
    catalog: fixture.datasetCatalog,
    authorizer: decider,
    audit: createAuditLog(auditPool, api),
    projectRoot: process.cwd(),
  });
}

let fixture: Fixture;

it.each(["prose", "aql"] as const)(
  "keeps stale references and prose shapes independent of hidden metric state in %s",
  async (mode) => {
    const ids = ["secret_margin", "refunds"].map(
      (key) => `metric:${fixture.finance}.${key}`,
    );
    for (const [index, key] of ["secret_margin", "refunds"].entries())
      await fixture.db.query(
        "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', $2, $3, array[$3])",
        [ids[index], key, fixture.finance],
      );
    const answers = [];
    for (const state of ["visible", "hidden", "deleted"]) {
      if (state === "deleted")
        await fixture.db.query(
          "delete from catalog_node where id = any($1::text[])",
          [ids],
        );
      const redact = await metricText(fixture.db, [
        [fixture.sales, ...(state === "visible" ? [fixture.finance] : [])],
        [],
      ]);
      answers.push([
        redact("old_model.secret_margin", fixture.id.netSales, mode),
        redact("refunds.csv", fixture.id.netSales, mode),
        redact("secret_margin.csv", fixture.id.netSales, mode),
        redact("@secret_margin.refunds", fixture.id.netSales, mode),
      ]);
    }
    expect(answers).toEqual(
      Array.from({ length: 3 }, () => [
        "another metric",
        mode === "prose" ? "refunds.csv" : "another metric",
        mode === "prose" ? "secret_margin.csv" : "another metric",
        mode === "prose" ? "@secret_margin.refunds" : "@another metric",
      ]),
    );
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[1]).toEqual(answers[2]);
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) values ('model:refunds', 'model', 'semantic', 'refunds', '{}')",
    );
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    expect(redact("refunds.csv", fixture.id.netSales, mode)).toBe(
      "another metric",
    );
  },
);

it.each(["prose", "aql"] as const)(
  "keeps hyphenated hidden dataset qualifiers redacted in %s",
  async (mode) => {
    const name = `${fixture.prefix}-private`;
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'dataset', 'semantic', $2, $2, array[$2])",
      [`dataset:${name}`, name],
    );
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    expect(redact(`${name}.x`, fixture.id.netSales, mode)).toBe(
      `${fixture.prefix}-another metric`,
    );
    expect(redact(`${name}.csv`, fixture.id.netSales, mode)).toBe(
      `${fixture.prefix}-another metric`,
    );
  },
);

it.each(["model", "dbt_model", "raw_table", "dataset", "source", "resource"])(
  "keeps hidden %s qualifiers redacted with every old token boundary",
  async (kind) => {
    const name = `${fixture.prefix}_private`;
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) values ($1, $2, 'semantic', $3, '{}')",
      [
        `${kind}:${kind === "raw_table" || kind === "resource" ? "schema." : ""}${name}`,
        kind,
        name,
      ],
    );
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    for (const mode of ["prose", "aql"] as const)
      for (const qualifier of [name, name.toUpperCase()])
        for (const [input, expected] of [
          [`${qualifier}.x`, "another metric"],
          [`${qualifier}.csv`, "another metric"],
          [`x.${qualifier}.csv`, "another metric"],
          [`@x.${qualifier}`, "@another metric"],
          [`{{ #x.${qualifier} }}`, "{{ #another metric }}"],
          [`{{ #SOURCE.${qualifier}.col }}`, "{{ #another metric }}"],
          [`(${qualifier}.x).`, "(another metric)."],
          [`data@${qualifier}.x`, "data@another metric"],
          [`#${qualifier}.x`, "#another metric"],
          [`\\${qualifier}.x`, "\\another metric"],
          [`{{ #${qualifier}.x }}`, "{{ #another metric }}"],
          [`model:${qualifier}.x`, "another metric"],
          [`template:missing@1/model:${qualifier}.x`, "another metric"],
        ] as const)
          expect
            .soft(redact(input, fixture.id.netSales, mode), `${mode}: ${input}`)
            .toBe(expected);
  },
);

it.each(["prose", "aql"] as const)(
  "redacts ordinary words that collide with a model in another scope in %s",
  async (mode) => {
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'model', 'semantic', 'e', '{}')",
      [`template:${fixture.prefix}@1/model:e`],
    );
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    expect(redact("e.g. E.G.", fixture.id.netSales, mode)).toBe(
      "another metric. another metric.",
    );
  },
);

let anfra: Awaited<ReturnType<typeof warmAnfraFixture>>;
beforeAll(async () => {
  anfra = await warmAnfraFixture();
}, 300_000);
afterAll(() => {
  anfra.close();
});

// A seed for each test, rolled back at its end: test files that drop or
// lock the catalog tables then wait for a moment, not for a file.
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await migrator.query(
    "delete from query_rate where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

const service = (
  overrides: Partial<Parameters<typeof createCatalogService>[0]> = {},
) =>
  createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    reports: reportsFor(),
    pool: fixture.pool,
    authorizer: cerbos,
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, api),
    ...overrides,
  });
const caller = (roles: string[]) => {
  const principal = person(roles, "catalog-security-");
  principals.push(principal.id);
  return principal;
};

it.each(["prose", "id", "markdown", "multiline", "long"])(
  "cuts lineage descriptions before hidden names in %s text",
  async (style) => {
    const hidden = fixture.id.margin;
    const key = hidden.slice(hidden.lastIndexOf(".") + 1);
    const tail =
      style === "prose"
        ? `on ${key}`
        : style === "markdown"
          ? `[${key}](/metrics/${hidden})`
          : style === "multiline"
            ? `[[${key}\n]]`
            : hidden;
    const safe =
      style === "long" ? "a".repeat(240) : "Orders ready for reporting.";
    await fixture.db.query(
      "update catalog_node set description = $2 where id = $1",
      [fixture.id.stg, `${safe} ${tail}`],
    );
    for (const expanded of [false, true]) {
      const answer = await service().traceLineage(caller(["sales_viewer"]), {
        node: fixture.id.stg,
        direction: "up",
        level: "table",
        depth: 1,
        expanded,
      });
      expect(
        answer.nodes.find((node) => node.id === fixture.id.stg),
      ).toMatchObject({ description: safe });
      expect(JSON.stringify(answer)).not.toContain(key);
    }
  },
);

it.each(["sales_viewer", "finance_viewer", "viewer", "admin"])(
  "expands a whole view with one audit row and no hidden comparison for %s",
  async (role) => {
    const principal = caller([role]);
    for (const compare of [
      undefined,
      fixture.id.margin,
      "metric:missing",
      "[[hostile\n]]?compare=../finance",
    ]) {
      const before = await migrator.query<{ count: number }>(
        "select count(*)::int as count from audit_event where principal_id = $1",
        [principal.id],
      );
      const answer = await service().traceLineage(principal, {
        node: fixture.id.stg,
        direction: "both",
        level: "table",
        depth: 5,
        expanded: true,
        include_metrics: true,
        compare,
      });
      const after = await migrator.query<{ count: number }>(
        "select count(*)::int as count from audit_event where principal_id = $1",
        [principal.id],
      );
      expect(after.rows[0]?.count).toBe(Number(before.rows[0]?.count) + 1);
      if (role === "sales_viewer") {
        expect(JSON.stringify(answer)).not.toContain(fixture.id.margin);
        const missing = await service().traceLineage(principal, {
          node: fixture.id.stg,
          direction: "both",
          level: "table",
          depth: 10,
          expanded: true,
          include_metrics: true,
          compare: "metric:missing",
        });
        if (compare !== undefined) expect(answer).toEqual(missing);
      }
    }
  },
);

it.each(["sales_viewer", "finance_viewer"])(
  "filters model columns before listing them for %s",
  async (role) => {
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'contains')",
      [fixture.id.stgCost, fixture.id.stg],
    );
    const hidden = `dbt_column:${fixture.prefix}_hidden`;
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets, attrs) values ($1, 'dbt_column', 'staging', 'hidden_field', $2::text[], '{\"hidden\":true}'::jsonb)",
      [hidden, [fixture.sales, fixture.finance]],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'contains')",
      [hidden, fixture.id.stg],
    );
    const principal = caller([role]);
    const request = {
      node: fixture.id.stg,
      direction: "both",
      level: "column",
      depth: 1,
    };
    const answer = await service().traceLineage(principal, request);
    const root = answer.nodes.find((node) => node.id === fixture.id.stg);
    expect(root).toMatchObject({
      columns:
        role === "sales_viewer"
          ? [{ id: fixture.id.stgNet }]
          : [{ id: fixture.id.stgCost }, { id: fixture.id.stgNet }],
      columns_truncated: false,
    });
    const excluded = [
      hidden,
      ...(role === "sales_viewer" ? [fixture.id.stgCost] : []),
    ];
    for (const id of excluded) expect(JSON.stringify(answer)).not.toContain(id);
    await fixture.db.query("savepoint omitted_columns");
    await fixture.db.query(
      "delete from catalog_node where id = any($1::text[])",
      [excluded],
    );
    try {
      expect(await service().traceLineage(principal, request)).toEqual(answer);
    } finally {
      await fixture.db.query("rollback to savepoint omitted_columns");
    }
  },
);

it("publishes dbt root documentation and visible column metadata", async () => {
  const privateMetric = fixture.id.margin.slice(
    fixture.id.margin.lastIndexOf(".") + 1,
  );
  await fixture.db.query(
    "update catalog_node set description = $2, attrs = attrs || jsonb_build_object('path', $3::text) where id = $1",
    [
      fixture.id.stg,
      `The first sentence. More context about [[${privateMetric}]].`,
      "models/staging/stg_orders.sql",
    ],
  );
  await fixture.db.query(
    "update catalog_node set description = $2, attrs = attrs || jsonb_build_object('data_type', $3::text) where id = $1",
    [
      fixture.id.stgNet,
      `Net amount. See [[${privateMetric}]].`,
      "decimal(18,2)",
    ],
  );
  await fixture.db.query(
    "update catalog_node set description = 'Finance-only cost documentation' where id = $1",
    [fixture.id.stgCost],
  );
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'contains')",
    [fixture.id.stgCost, fixture.id.stg],
  );
  const principal = caller(["sales_viewer"]);
  const request = {
    node: fixture.id.stg,
    direction: "both",
    level: "table",
    depth: 1,
    expanded: true,
  };
  const answer = await service().traceLineage(principal, request);
  expect(answer.root).toMatchObject({
    description: "The first sentence.",
    documentation: "The first sentence. More context about another metric.",
    columns: [
      {
        id: fixture.id.stgNet,
        description: "Net amount. See another metric.",
        data_type: "decimal(18,2)",
      },
    ],
  });
  expect(JSON.stringify(answer)).not.toContain(privateMetric);
  expect(JSON.stringify(answer)).not.toContain(
    "Finance-only cost documentation",
  );
  expect(JSON.stringify(answer)).not.toContain("models/staging/stg_orders.sql");
});

it("redacts hidden metric links in lineage descriptions", async () => {
  const key = fixture.id.margin.slice(fixture.id.margin.lastIndexOf(".") + 1);
  await fixture.db.query(
    "update catalog_node set description = $2 where id = $1",
    [fixture.id.stg, `See [[${key}]].`],
  );
  await fixture.db.query(
    "update catalog_node set label = 'Finance margin' where id = $1",
    [fixture.id.margin],
  );
  const answer = await service().traceLineage(caller(["sales_viewer"]), {
    node: fixture.id.stg,
    direction: "up",
    level: "table",
    depth: 1,
  });
  expect(answer.nodes.find((node) => node.id === fixture.id.stg)).toMatchObject(
    { description: "See another metric." },
  );
  expect(JSON.stringify(answer)).not.toContain(key);
  expect(JSON.stringify(answer)).not.toContain("Finance margin");
  const allowed = await service().traceLineage(caller(["finance_viewer"]), {
    node: fixture.id.stg,
    direction: "up",
    level: "table",
    depth: 1,
  });
  // A reader who may see the metric reads its name, never its brackets.
  expect(
    allowed.nodes.find((node) => node.id === fixture.id.stg),
  ).toMatchObject({ description: "See Finance margin." });
});

it("takes a written link to a hidden metric out of every text, as if it were missing", async () => {
  const [, dataset = "", key = ""] =
    /^metric:(.+)\.(.+)$/u.exec(fixture.id.margin) ?? [];
  const [, ownDataset = "", ownKey = ""] =
    /^metric:(.+)\.(.+)$/u.exec(fixture.id.netSales) ?? [];
  const link = `[SECRET words](/catalog/metrics/${dataset}/${key})`;
  const own = `[the net](/catalog/metrics/${ownDataset}/${ownKey})`;
  // A cut at 240 characters ends inside the second link.
  const text = `Less ${link}, beside ${own}. More on [SECRET](/catalog/metrics/${dataset}/${key} "SECRET").`;
  const long = `${"y ".repeat(95)}${own} and ${own} ${link}`;
  for (const id of [fixture.id.stg, fixture.id.stgNet, fixture.id.term])
    await fixture.db.query(
      "update catalog_node set description = $2, attrs = attrs || jsonb_build_object('summary', $3::text) where id = $1",
      [id, `Less ${link}. After it.`, long],
    );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('definition_text', $2::text, 'summary', $3::text, 'question', $4::text, 'formula', $5::text, 'aql', 'a', 'use_instead', $6::text) where id = $1",
    [
      fixture.id.netSales,
      `Less ${link}, beside ${own}.`,
      long,
      text,
      `${own} less ${link}`,
      `- ${link}: SECRET reason\n- ${own}: it stays`,
    ],
  );
  const principal = caller(["sales_viewer"]);
  const read = async () => {
    const metric = await service().getMetric(principal, {
      name: fixture.ask.netSales,
    });
    const tree = await service().catalogTree(principal);
    const lineage = await service().traceLineage(principal, {
      node: fixture.id.stg,
      direction: "both",
      level: "table",
      depth: 1,
      expanded: true,
    });
    const term = await service().getTerm(principal, { name: fixture.id.term });
    return {
      metric: {
        definition: metric.definition,
        question: metric.question,
        formula: metric.formula,
        aql: metric.aql,
      },
      summary: tree.domains
        .flatMap(({ metrics }) => metrics)
        .find(({ name, dataset: of }) => name === ownKey && of === ownDataset)
        ?.summary,
      term: { summary: term.summary, definition: term.definition },
      root: {
        description: lineage.root?.description,
        documentation: lineage.root?.documentation,
        column: lineage.root?.columns?.find(
          ({ id }) => id === fixture.id.stgNet,
        )?.description,
      },
    };
  };
  const before = await read();
  expect(before.metric).toEqual({
    definition: `Less another metric, beside ${own}.`,
    question: "another metric",
    formula: null,
    aql: null,
  });
  expect(before.summary).toBe(
    `${"y ".repeat(95)}the net and the net another metric`,
  );
  expect(before.term.definition).toBe("Less another metric. After it.");
  expect(before.root).toEqual({
    // The build's own summary, not the description's first sentence.
    description: `${"y ".repeat(95)}the net and the net another metric`,
    documentation: "Less another metric. After it.",
    column: "Less another metric. After it.",
  });
  expect(JSON.stringify(before)).not.toMatch(/SECRET/u);
  expect(JSON.stringify(before)).not.toContain(key);
  await fixture.db.query("delete from catalog_node where id = $1", [
    fixture.id.margin,
  ]);
  expect(await read()).toEqual(before);
});

it.each(["sales_viewer", "finance_viewer"])(
  "redacts metric links on every text surface for %s",
  async (role) => {
    await seedMetricLinks(fixture);
    const sales = role === "sales_viewer";
    const own = sales ? fixture.id.netSales : fixture.id.margin;
    const hidden = sales ? fixture.id.margin : fixture.id.netSales;
    const dataset = sales ? fixture.sales : fixture.finance;
    const hiddenKey = hidden.slice(hidden.lastIndexOf(".") + 1);
    const linked = `See [[${hiddenKey}]].`;
    await fixture.db.query(
      "update catalog_node set description = $2 where id = $1",
      [`dataset:${dataset}`, linked],
    );
    await fixture.db.query(
      "update catalog_node set description = $2, attrs = attrs || jsonb_build_object('summary', $2::text) where id = $1",
      [fixture.id.term, linked],
    );
    // A public template metric of the same name, with a label of its own:
    // project text never borrows it.
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, label, datasets) values ($1, 'metric', 'semantic', $2, 'Template lookalike', '{}')",
      [`template:${fixture.prefix}@1/metric:public.${hiddenKey}`, hiddenKey],
    );
    const principal = caller([role]);
    const answer = await service().getMetric(principal, { name: own });
    for (const list of [
      answer.built_from,
      answer.used_by,
      answer.mentions,
      answer.mentioned_by,
    ])
      expect(list).toEqual({ anchors: [], truncated: false });
    const search = createSearchService({
      pool: { ...fixture.pool, query: api.query.bind(api) },
      authorizer: cerbos,
      catalog: fixture.datasetCatalog,
      reports: reportsFor(),
      audit: createAuditLog(auditPool, api),
      limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
      embedder: null,
    });
    const datasetAnswer = await service().getDataset(principal, {
      name: dataset,
    });
    const found = await search.search(principal, {
      query: "linkvisibility",
      kinds: ["metric"],
    });
    const { rows } = await fixture.db.query<{
      name: string;
      label: string | null;
    }>("select name, label from catalog_node where id = $1", [hidden]);
    const term = await service().getTerm(principal, {
      name: fixture.ask.cohort,
    });
    // What a page's tiles and charts explain their names with.
    const described = await service().pageDescriptions(principal, {
      metrics: [own.slice("metric:".length)],
      dimensions: [],
    });
    expect(Object.keys(described.metrics)).toHaveLength(1);
    // What a drawing is told of the metrics its block uses.
    const drawn = await service().drawnMetrics(principal, [
      own.slice("metric:".length),
    ]);
    expect(Object.keys(drawn)).toEqual([own.slice("metric:".length)]);
    for (const surface of [
      answer,
      datasetAnswer,
      datasetAnswer.metrics.find((a) => a.id === own),
      found.anchors.find((a) => a.id === own),
      term,
      described,
      drawn,
    ]) {
      const text = JSON.stringify(surface);
      expect(text).toContain("another metric");
      expect(text).not.toContain(rows[0]?.name);
      if (rows[0]?.label) expect(text).not.toContain(rows[0].label);
      expect(text).not.toContain("**Definition:**");
      expect(text).not.toContain("Template lookalike");
    }
  },
);

const wordSearch = () =>
  createSearchService({
    pool: { ...fixture.pool, query: api.query.bind(api) },
    authorizer: cerbos,
    catalog: fixture.datasetCatalog,
    reports: reportsFor(),
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
    embedder: null,
  });

it.each(["sales_viewer", "finance_viewer"])(
  "leaves a hidden metric's name out of what tells two fields apart for %s",
  async (role) => {
    const sales = role === "sales_viewer";
    const own = sales ? fixture.id.netSales : fixture.id.margin;
    const hidden = sales ? fixture.id.margin : fixture.id.netSales;
    const field = sales ? fixture.id.channel : fixture.id.financeDimension;
    const dataset = sales ? fixture.sales : fixture.finance;
    const key = (id: string) => id.slice(id.lastIndexOf(".") + 1);
    // Linked, bare, in capitals and by id: every way a person writes it.
    const spelled = `[[${key(hidden)}]] adds VAT.\n  ${key(hidden).toUpperCase()} and ${hidden} too. [[${key(own)}]] stays.`;
    // A metric says it line by line. A line that names the hidden one goes
    // whole, with what carries it on; a line about a visible one stays.
    const lines = `- [[${key(hidden)}]]: the same with VAT\n  and with shipping\n- [[${key(own)}]]: beside ${key(hidden).toUpperCase()} and ${hidden}\n- [[${key(own)}]]: it stays`;
    await fixture.db.query(
      "update catalog_node set search_text = 'lookalike', attrs = attrs || jsonb_build_object('use_instead', $2::text) where id = $1",
      [own, lines],
    );
    await fixture.db.query(
      "update catalog_node set description = $2, attrs = attrs || jsonb_build_object('summary', 'A field.'::text, 'defined_in_dataset', false) where id = $1",
      [field, `A field. ${spelled}`],
    );
    const principal = caller([role]);
    const answer = await service().getDataset(principal, { name: dataset });
    const found = await wordSearch().search(principal, {
      query: "lookalike",
      kinds: ["metric"],
    });
    const ownLine = `- [[${key(own)}]]: it stays`;
    const shown = `another metric adds VAT. another metric and another metric too. [[${key(own)}]] stays.`;
    expect(
      answer.metrics.find((metric) => metric.id === own)?.use_instead,
    ).toBe(ownLine);
    expect(found.anchors.find((metric) => metric.id === own)?.use_instead).toBe(
      ownLine,
    );
    expect(
      answer.dimensions
        .find((dimension) => dimension.id === field)
        ?.details?.replace(/\s+/gu, " "),
    ).toBe(shown);
    for (const surface of [answer, found])
      expect(JSON.stringify(surface).toLowerCase()).not.toContain(
        key(hidden).toLowerCase(),
      );
  },
);

it("leaves no word of what is said of a hidden metric, however its line is written", async () => {
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  const key = (id: string) => id.slice(id.lastIndexOf(".") + 1);
  const hidden = key(fixture.id.margin);
  const own = key(fixture.id.projectRevenue);
  const reason = "same way, SECRET reason";
  const stays = `- [[${own}]]: either way, it stays`;
  for (const line of [
    `- [[${hidden}]]: ${reason}`,
    `[[${hidden}]]: ${reason}`,
    `-   [[${hidden}]]: ${reason}`,
    `* [[${hidden.toUpperCase()}]]: ${reason}`,
    `1. [[${hidden}]]: ${reason}`,
    `> [[${hidden}]]: ${reason}`,
    `- **[[${hidden}]]**: ${reason}`,
    `- *${hidden}*: ${reason}`,
    `- [[${fixture.id.margin.slice("metric:".length)}]]: ${reason}`,
    `- ${fixture.id.margin}: ${reason}`,
    `- [[${hidden}]]: same way, it is\r\n  SECRET reason`,
    `- [[${hidden}]]: same way, it is\nSECRET reason`,
    `- [[${hidden}]]: same way\n  - SECRET reason\n  - [[${own}]] less a SECRET`,
    `- [[${hidden}]]: same way\n\n  SECRET reason`,
    `- [[${hidden}]]: same way\n  *SECRET* reason`,
    `> [[${hidden}]]: same way, it is\n> SECRET reason`,
    `\u2022 [[${hidden}]]: ${reason}`,
    `- [ ] [[${hidden}]]: ${reason}`,
    `- [x] [[${hidden}]]: ${reason}`,
    `- \u201c[[${hidden}]]\u201d: ${reason}`,
    `| [[${hidden}]] | ${reason} |`,
    `| ${hidden} | ${reason} |`,
    `- ${hidden} - ${reason}`,
    `- ${hidden}, ${reason}`,
    `- **${hidden}** ${reason}`,
    `- ${hidden} (EUR): ${reason}`,
    `- Look at [[${hidden}]]: ${reason}`,
    `- Look at [[${hidden}]] often moves the ${reason}`,
    `- Look at [[${hidden}]] (EUR): ${reason}`,
    `- Look at [[${hidden}]] - ${reason}`,
    `- See [[${hidden}]]: ${reason}`,
    `- <b>[[${hidden}]]</b>: ${reason}`,
    `- SECRET reason, so check ${hidden}`,
    `- SECRET reason that carries on to\n  [[${hidden}]]`,
    `- [[${own}]] and [[${hidden}]]: ${reason}`,
    `- [[${hidden}]]: same way, it is\n[[${own}]] less a SECRET`,
    `- [[${hidden}]]: same way\n  - [ ] SECRET reason\n    - SECRET`,
    `| | [[${hidden}]] | [[${own}]] |\n|---|---|---|\n| Way | SECRET same | opposite |`,
    `| [[${hidden}]] | same way |\n| | SECRET carries on |`,
    `Compared with [[${hidden}]]:\n- SECRET one\n- SECRET two`,
    `Look at [[${hidden}]] when costs rise.\n\n- SECRET why`,
    `[[${hidden}]]:\n- SECRET one`,
    `- SECRET costs taken off:\n  - [[${hidden}]]: ${reason}`,
    `- [[${own}]]: both follow [[${hidden}]], SECRET reason`,
    `- [[${own}]]: SECRET reason that carries on to\n  [[${hidden}]]`,
    `- [[${own}]]: same way\nWhat is SECRET after costs:\n- [[${hidden}]]: ${reason}`,
  ]) {
    // What stands before it may lead up to it, so that goes as well.
    const text = `SECRET lead, before the list.\n${line}\n${stays}`;
    const { documentation } = definitionTexts(
      redact,
      fixture.id.netSales,
      null,
      null,
      { "When it moves": text, "Use instead": `${line}\n${stays}` },
    );
    expect.soft(documentation, line).toEqual({
      "When it moves": stays,
      "Use instead": stays,
    });
    // The description anfra serves holds the same sections, and one left
    // empty goes with its label.
    const { description } = describedMetricTexts(
      redact,
      fixture.id.netSales,
      `**Definition:** Sales.\n**Use instead:**\n${line}\n**When it moves:** ${text}`,
      null,
    );
    expect.soft(description, line).not.toMatch(/SECRET|another metric/u);
    expect.soft(description, line).not.toContain("Use instead");
    expect.soft(description, line).toContain(stays);
  }
  // A visible metric's own line stays, also where the list is indented under
  // its label, which leaves only its first item without the indent.
  expect(
    definitionTexts(redact, fixture.id.netSales, null, null, {
      "Use instead": `- [[${hidden}]]: ${reason}\n  - [[${own}]]: it stays`,
      "When it moves": `${stays}\n\nSECRET words.\n- [[${hidden}]]: ${reason}`,
    }).documentation,
  ).toEqual({
    "Use instead": `  - [[${own}]]: it stays`,
    "When it moves": stays,
  });
  // A reader who may see every metric in it gets the section as written.
  const whole = `Check the season first.\n\n| [[${own}]] | it stays |`;
  expect(
    definitionTexts(redact, fixture.id.netSales, null, null, {
      "When it moves": whole,
    }).documentation,
  ).toEqual({ "When it moves": whole });
  // The label after a line left out still starts a line of its own.
  expect(
    describedMetricTexts(
      redact,
      fixture.id.netSales,
      `**Use instead:**\n- [[${own}]]: it stays\n- [[${hidden}]]: ${reason}\n**Watch out:** Late.`,
      null,
    ).description,
  ).toBe(`**Use instead:**\n- [[${own}]]: it stays\n**Watch out:** Late.`);
  // The limit: a metric is known by its key or link. Metrics are named after
  // ordinary words, so a name in plain words alone stays, as in all prose.
  const label = "Contribution before marketing";
  await fixture.db.query("update catalog_node set label = $2 where id = $1", [
    fixture.id.margin,
    label,
  ]);
  const named = await metricText(fixture.db, [[fixture.sales], []]);
  expect(
    definitionTexts(named, fixture.id.netSales, null, null, {
      "When it moves": `- ${label} in words`,
      "Use instead": `- [[${hidden}]], ${label}: ${reason}\n${stays}`,
    }).documentation,
  ).toEqual({ "When it moves": `- ${label} in words`, "Use instead": stays });
  // Prose that names it goes too, however the name is written.
  for (const prose of [
    `Check [[${hidden}]] first, SECRET reason.`,
    `${hidden} (EUR): ${reason}`,
    `${hidden}, ${reason}`,
    `SECRET reason\nthat carries on to ${hidden}.`,
  ])
    expect
      .soft(
        definitionTexts(redact, fixture.id.netSales, null, null, {
          "When it moves": `${prose}\n${stays}`,
        }).documentation,
        prose,
      )
      .toEqual({ "When it moves": stays });
});

it("replaces a hidden metric's name in what tells a term from its look-alikes", async () => {
  const hidden = fixture.id.margin.slice(
    fixture.id.margin.lastIndexOf(".") + 1,
  );
  await fixture.db.query(
    "update catalog_node set search_text = 'lookalike', attrs = attrs || jsonb_build_object('not_the_same_as', $2::text) where id = $1",
    [fixture.id.term, `[[${hidden}]], which takes costs off.`],
  );
  const found = await wordSearch().search(caller(["sales_viewer"]), {
    query: "lookalike",
    kinds: ["term"],
  });
  expect(
    found.anchors.find(({ id }) => id === fixture.id.term)?.not_the_same_as,
  ).toBe("another metric, which takes costs off.");
  expect(JSON.stringify(found)).not.toContain(hidden);
});

it.each([true, null, "false"])(
  "keeps a dimension's own text from its model's other readers when defined_in_dataset is %j",
  async (declared) => {
    await fixture.db.query(
      "update catalog_node set search_text = 'lookalike', description = 'A band. Cut at 12 percent.', attrs = (attrs - 'defined_in_dataset') || jsonb_strip_nulls(jsonb_build_object('summary', 'A band.', 'not_the_same_as', 'The band cut at 12 percent.', 'defined_in_dataset', $2::jsonb)) where id = $1",
      [fixture.id.channel, JSON.stringify(declared)],
    );
    const answer = await service().getDataset(caller(["sales_viewer"]), {
      name: fixture.sales,
    });
    const field = answer.dimensions.find(({ id }) => id === fixture.id.channel);
    expect(field?.summary).toBe("A band.");
    expect(field).not.toHaveProperty("details");
    const found = await wordSearch().search(caller(["sales_viewer"]), {
      query: "lookalike",
    });
    const hit = found.anchors.find(({ id }) => id === fixture.id.channel);
    expect(hit?.summary).toBe("A band.");
    expect(hit).not.toHaveProperty("not_the_same_as");
  },
);

it.each(["true", "null", '"false"', "0", undefined, "false"])(
  "gives a dimension that is a term to its model's other readers by its summary alone when defined_in_dataset is %s",
  async (declared) => {
    // finance lists the model too; the text is in the file of sales.
    await fixture.db.query(
      "update catalog_node set datasets = array[$2, $3], description = 'A band. Cut at 12 percent.', attrs = (attrs - 'defined_in_dataset') || jsonb_build_object('summary', 'A band.', 'aliases', jsonb_build_array('band'), 'not_the_same_as', 'The band cut at 12 percent.') || $4::jsonb where id = $1",
      [
        fixture.id.channel,
        fixture.sales,
        fixture.finance,
        declared === undefined ? "{}" : `{"defined_in_dataset": ${declared}}`,
      ],
    );
    const ask = () =>
      service().getTerm(caller(["finance_viewer"]), {
        name: fixture.id.channel,
      });
    const answer = await ask();
    expect(answer).toMatchObject({
      id: fixture.id.channel,
      kind: "dimension",
      summary: "A band.",
      definition:
        declared === "false" ? "A band. Cut at 12 percent." : "A band.",
      aliases: ["band"],
      related_metrics: [],
    });
    if (declared === "false") return;
    // No other field carries the rest of the text.
    expect(JSON.stringify(answer)).not.toContain("12 percent");
    // A sentence that never ends is cut where every list of it is.
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('summary', $2::text) where id = $1",
      [fixture.id.channel, "x".repeat(300)],
    );
    const long = await ask();
    expect(long.summary).toBe("x".repeat(240));
    expect(long.definition).toBe("x".repeat(240));
    // Without a summary the text is not read in its place.
    await fixture.db.query(
      "update catalog_node set attrs = attrs - 'summary' where id = $1",
      [fixture.id.channel],
    );
    expect(await ask()).toMatchObject({ summary: null, definition: null });
  },
);

/** Every list that shows a dimension by its summary, as a reader of its model. */
async function listedSummaries(label: string) {
  const reader = caller(["sales_viewer"]);
  const dataset = await service().getDataset(reader, { name: fixture.sales });
  const found = await wordSearch().search(reader, { query: "lookalike" });
  const labelled = await service().getLabel(reader, { name: label });
  const walks = await Promise.all(
    [false, true].map((expanded) =>
      service().traceLineage(reader, {
        node: fixture.id.channel,
        direction: "up",
        level: "column",
        depth: 1,
        expanded,
      }),
    ),
  );
  const own = <T extends { id: string }>(items: readonly T[]) => {
    const item = items.find(({ id }) => id === fixture.id.channel);
    if (item === undefined) throw new Error("the dimension is not listed");
    return item;
  };
  return {
    answers: [dataset, found, labelled, ...walks],
    summaries: [
      own(dataset.dimensions).summary,
      own(found.anchors).summary,
      own(labelled.resources).summary ?? "",
      ...walks.map((walk) => {
        const node = own(walk.nodes.filter((each) => each.kind === "node"));
        return node.description;
      }),
    ],
  };
}

it.each(["true", "null", '"false"', "0", undefined, "false"])(
  "lists a dimension by its description only when the model declares it, with defined_in_dataset %s",
  async (declared) => {
    const label = `${fixture.prefix}_topic`;
    await fixture.db.query(
      "insert into catalog_label (name, description, applies_when) values ($1, 'A topic.', 'Label it.')",
      [label],
    );
    const write = (description: string, attrs: object) =>
      fixture.db.query(
        "update catalog_node set search_text = 'lookalike', description = $2, attrs = (attrs - 'defined_in_dataset' - 'summary') || $3::jsonb || $4::jsonb where id = $1",
        [
          fixture.id.channel,
          description,
          JSON.stringify({ labels: [label], ...attrs }),
          declared === undefined ? "{}" : `{"defined_in_dataset": ${declared}}`,
        ],
      );
    const whole = "Cut at 12 percent.";
    // No summary, or a null one: only the model's own dimension gives its text.
    for (const attrs of [{}, { summary: null }]) {
      await write(`${whole} A band.`, attrs);
      const { answers, summaries } = await listedSummaries(label);
      if (declared === "false") {
        for (const summary of summaries) expect(summary).toContain(whole);
        continue;
      }
      expect(summaries).toEqual(["", "", "", "", ""]);
      expect(JSON.stringify(answers)).not.toContain("12 percent");
    }
    if (declared === "false") return;
    // A summary that is not the description's first sentence is still the one
    // every list gives.
    await write(`**Rule:** ${whole}`, { summary: "A band." });
    const { answers, summaries } = await listedSummaries(label);
    expect(summaries).toEqual(Array(5).fill("A band."));
    expect(JSON.stringify(answers)).not.toContain("12 percent");
  },
);

it.each(["true", "null", undefined, "false"])(
  "describes a dimension of the dataset by the same rule when defined_in_dataset is %s",
  async (declared) => {
    const unused = () =>
      Promise.reject(new Error("the test does not use this"));
    const [model, name] = fixture.id.channel
      .replace("dimension:", "")
      .split(".") as [string, string];
    const field = (of: string) => ({
      fqn: `${model}.${of}`,
      name: of,
      role: "dimension" as const,
      type: "text",
      hidden: false,
      description: "A band. Cut at 12 percent.",
    });
    const queries = createQueryService({
      ui: DEFAULT_UI,
      pool: fixture.pool as unknown as pg.Pool,
      results: createQueryResultStore(api),
      engine: {
        timeoutMs: 30_000,
        weekStarts: "monday",
        show: () =>
          Promise.resolve({
            object: {
              kind: "dataset" as const,
              fqn: fixture.sales,
              name: fixture.sales,
              models: [
                {
                  fqn: model,
                  name: model,
                  // The catalog does not know the second one.
                  fields: [field(name), field("uncatalogued")],
                },
              ],
            },
            diagnostics: [],
          }),
        query: unused,
        queryRows: unused,
        compile: unused,
        lineage: unused,
        search: unused,
        validate: unused,
        status: unused,
      },
      authorizer: cerbos,
      catalog: fixture.datasetCatalog,
      audit: createAuditLog(auditPool, api),
      limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
      publicBaseUrl: new URL(BASE),
    });
    await fixture.db.query(
      "update catalog_node set attrs = (attrs - 'defined_in_dataset') || '{\"summary\": \"A band.\"}' || $2::jsonb where id = $1",
      [
        fixture.id.channel,
        declared === undefined ? "{}" : `{"defined_in_dataset": ${declared}}`,
      ],
    );
    const answer = await queries.describeDataset(
      caller(["sales_viewer"]),
      fixture.sales,
    );
    expect(
      answer.models?.[0]?.fields.map(({ description }) => description),
    ).toEqual([
      declared === "false" ? "A band. Cut at 12 percent." : "A band.",
      undefined,
    ]);
  },
);

type Dataset = "sales" | "eu" | "finance";

it("redacts hidden metric keys in lower, title and upper case", async () => {
  const key = `${fixture.prefix}_margin`;
  const variants = [
    key,
    key.charAt(0).toUpperCase() + key.slice(1),
    key.toUpperCase(),
  ];
  await fixture.db.query(
    "update catalog_node set description = $2 where id = $1",
    [fixture.id.term, variants.join(" is up; ")],
  );
  const answer = await service().getTerm(caller(["sales_viewer"]), {
    name: fixture.id.term,
  });
  expect(answer.definition).toBe(
    variants.map(() => "another metric").join(" is up; "),
  );
});

it("preserves visible metric keys in any case even with a hidden case variant", async () => {
  const key = `${fixture.prefix}_mixed_visible`;
  const variants = [
    key,
    key.charAt(0).toUpperCase() + key.slice(1),
    key.toUpperCase(),
  ];
  const body = variants
    .map((variant) => `${variant} [[${variant}]]`)
    .join("; ");
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', $2, $3, array[$3]), ($4, 'metric', 'semantic', $5, $6, array[$6])",
    [
      `metric:${fixture.sales}.${key.toUpperCase()}`,
      key.toUpperCase(),
      fixture.sales,
      `metric:${fixture.finance}.${key}`,
      key,
      fixture.finance,
    ],
  );
  await fixture.db.query(
    "update catalog_node set description = $2 where id = $1",
    [fixture.id.term, body],
  );
  const answer = await service().getTerm(caller(["sales_viewer"]), {
    name: fixture.id.term,
  });
  expect(answer.definition).toBe(body);
});

it.each(["term", "anchor", "search"])(
  "redacts a hidden metric key in %s aliases",
  async (surface) => {
    const hidden = `${fixture.prefix}_margin`;
    const visible = `${fixture.prefix}_net_sales`;
    const aliases = [`Hidden ${hidden}`, `Visible ${visible}`];
    await fixture.db.query(
      "update catalog_node set search_text = 'aliasredaction', attrs = attrs || jsonb_build_object('aliases', $2::jsonb) where id = any($1::text[])",
      [[fixture.id.term, fixture.id.netSales], JSON.stringify(aliases)],
    );
    const principal = caller(["sales_viewer"]);
    let actual: string[] | undefined;
    if (surface === "search") {
      const search = createSearchService({
        pool: { ...fixture.pool, query: api.query.bind(api) },
        authorizer: cerbos,
        catalog: fixture.datasetCatalog,
        reports: reportsFor(),
        audit: createAuditLog(auditPool, api),
        limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
        embedder: null,
      });
      const found = await search.search(principal, {
        query: "aliasredaction",
        kinds: ["term"],
      });
      actual = found.anchors.find(
        (anchor) => anchor.id === fixture.id.term,
      )?.aliases;
    } else {
      const term = await service().getTerm(principal, {
        name: fixture.id.term,
      });
      actual =
        surface === "term"
          ? term.aliases
          : term.related_metrics.find(
              (anchor) => anchor.id === fixture.id.netSales,
            )?.aliases;
    }
    expect(actual).toEqual(["Hidden another metric", `Visible ${visible}`]);
  },
);

it("redacts hidden ladder metric keys in term prose, code and tables through REST and MCP", async () => {
  const visible = `${fixture.prefix}_net_sales`;
  const hidden = `${fixture.prefix}_margin`;
  const body = `The ladder starts with ${visible}.\n\n| Step | Metric |\n| --- | --- |\n| CM1 | \`${visible}\` |\n| CM3 | \`${hidden}\` |\n\nUse \`${hidden}\`, [[${hidden}]] or ${hidden}; keep ${hidden}_target. [[${visible}]] stays.`;
  const expected = body
    .replaceAll(`\`${hidden}\``, "`another metric`")
    .replaceAll(`[[${hidden}]]`, "another metric")
    .replace(`or ${hidden};`, "or another metric;");
  await fixture.db.query(
    "update catalog_node set description = $2 where id = $1",
    [fixture.id.term, body],
  );
  try {
    const signedIn = await signIn(["sales_viewer"]);
    const identity = await connect(undefined, {
      signedIn,
      client: await register(),
    });
    const audit = createAuditLog(auditPool, api);
    const limiter = createRateLimiter(api, {
      limit: 1000,
      windowSeconds: 86400,
    });
    const reports = reportsFor();
    const application = createApp({
      pool: api,
      auth,
      logger,
      gitSha: fixture.prefix,
      reports,
      catalog: service(),
      search: createSearchService({
        pool: { ...fixture.pool, query: api.query.bind(api) },
        authorizer: cerbos,
        catalog: fixture.datasetCatalog,
        audit,
        limiter,
        embedder: null,
        reports,
      }),
      queries: createQueryService({
        ui: DEFAULT_UI,
        pool: api,
        results: createQueryResultStore(api),
        engine: anfra.engine,
        authorizer: cerbos,
        catalog: fixture.datasetCatalog,
        audit,
        limiter,
        publicBaseUrl: new URL(BASE),
      }),
    });
    const rest = await send(
      `/api/v1/terms/${encodeURIComponent(fixture.id.term)}`,
      { headers: { cookie: signedIn.cookie, origin: BASE } },
      undefined,
      application,
    );
    expect(rest.status).toBe(200);
    expect(termAnswer.parse(await rest.json()).definition).toBe(expected);
    const rpc = await mcp(identity.accessToken, {
      app: application,
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_term", arguments: { name: fixture.id.term } },
      },
    });
    expect(rpc.status).toBe(200);
    const result = z
      .object({ result: z.object({ structuredContent: termAnswer }) })
      .parse(await rpc.json());
    expect(result.result.structuredContent.definition).toBe(expected);
  } finally {
    await migrator.query("delete from audit_event where resource_id = $1", [
      fixture.id.term,
    ]);
  }
});
// What the example policies let each role describe (the same table
// visibility_security_test.ts holds).
const ROLES: [roles: string[], datasets: Dataset[]][] = [
  [["viewer"], ["sales", "eu"]],
  [["sales_viewer"], ["sales", "eu"]],
  [["finance_viewer"], ["finance"]],
  [["admin"], ["sales", "eu", "finance"]],
  [["unassigned"], []],
  [[], []],
];

/** Text that names a node of one dataset, and of no other. */
const TOKENS = (): Record<Dataset, string[]> => ({
  sales: [
    fixture.sales,
    "sales_m",
    "net_sales",
    "channel",
    "fct_sales",
    "sales.html",
    "customer_key",
    "cust_id",
  ],
  eu: [fixture.eu, "eu_m", "eu_sales"],
  finance: [
    fixture.finance,
    "fin_m",
    "margin",
    "fct_finance",
    "finance.html",
    "cost",
    "restricted_key",
    "fin_key",
  ],
});
const hiddenTokens = (visible: Dataset[]) => [
  "unused",
  ...Object.entries(TOKENS()).flatMap(([dataset, tokens]) =>
    visible.includes(dataset as Dataset) ? [] : tokens,
  ),
];

it("does not join visible nodes through a hidden intermediate in an expanded view", async () => {
  const prefix = `dbt_model:${fixture.prefix}_bridge_`;
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, datasets) select $1 || suffix, 'dbt_model', 'intermediate', suffix, case when suffix = 'private' then $2::text[] else $3::text[] end from unnest(array['start','private','end']) suffix",
    [prefix, [fixture.finance], [fixture.sales, fixture.finance]],
  );
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'depends_on'), ($2, $3, 'table', 'depends_on')",
    [`${prefix}start`, `${prefix}private`, `${prefix}end`],
  );
  const request = {
    node: `${prefix}start`,
    direction: "up",
    level: "table",
    depth: 10,
    expanded: true,
  };
  const sales = await service().traceLineage(caller(["sales_viewer"]), request);
  expect(sales.nodes.map((node) => node.id)).toEqual([`${prefix}start`]);
  expect(sales.edges).toEqual([]);
  expect(sales.truncated).toBe(false);
  const finance = await service().traceLineage(
    caller(["finance_viewer"]),
    request,
  );
  expect(finance.nodes).toHaveLength(3);
});

it("does not let hidden rows flip an expanded view's truncated flag", async () => {
  const prefix = `dbt_model:${fixture.prefix}_cap_`;
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, datasets) select $1 || n::text, 'dbt_model', 'staging', 'cap_' || n::text, case when n < 80 then $2::text[] else $3::text[] end from generate_series(0, 179) n",
    [prefix, [fixture.sales], [fixture.finance]],
  );
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) select $1 || '0', $1 || n::text, 'table', 'depends_on' from generate_series(1, 179) n",
    [prefix],
  );
  const request = {
    node: `${prefix}0`,
    direction: "up",
    level: "table",
    depth: 1,
    expanded: true,
  };
  const principal = caller(["sales_viewer"]);
  const answer = await service().traceLineage(principal, request);
  expect(answer.nodes).toHaveLength(80);
  expect(answer.truncated).toBe(false);
  await fixture.db.query(
    "update catalog_node set datasets = $2::text[] where id = $1",
    [`${prefix}80`, [fixture.sales]],
  );
  expect((await service().traceLineage(principal, request)).truncated).toBe(
    true,
  );
});

it("explains a page's names in the catalog's own words, and answers a name the reader may not see like one that does not exist", async () => {
  const { id, prefix } = fixture;
  const nameOf = (node: string) => node.slice(node.indexOf(":") + 1);
  const margin = nameOf(id.margin);
  await fixture.db.query(
    "update catalog_node set label = 'Net sales', attrs = attrs || jsonb_build_object('summary', $2::text) where id = $1",
    [id.netSales, `Sales less ${margin}, in euro. Also called revenue.`],
  );
  // A dimension one dataset's file declares never shows its whole description.
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"defined_in_dataset\": false}' where id = any($1::text[])",
    [[id.channel, id.restrictedKey, id.restrictedTerm]],
  );
  await fixture.db.query(
    "update catalog_node set description = 'A finance secret.' where id = any($1::text[])",
    [[id.restrictedKey, id.margin, id.customerKey]],
  );
  const asked = {
    metrics: [id.netSales, id.margin].map(nameOf),
    dimensions: [
      id.channel,
      id.customerKey,
      // sales sees this field's model, and only finance the field.
      id.restrictedKey,
      id.restrictedTerm,
      `dimension:${prefix}_sales_m.no_such_field`,
    ].map(nameOf),
  };
  const answer = await service().pageDescriptions(
    caller(["sales_viewer"]),
    asked,
  );
  expect(answer).toEqual({
    metrics: {
      [nameOf(id.netSales)]: {
        label: "Net sales",
        text: "Sales less another metric, in euro.",
      },
    },
    dimensions: {
      [nameOf(id.channel)]: {
        label: "Channel",
        text: "Where the order was placed.",
      },
    },
  });
});

it.each(ROLES.slice(0, 4))(
  "filters expanded table and column subgraphs for %j",
  async (roles, visible) => {
    const principal = caller(roles);
    const hidden = `dbt_column:${fixture.prefix}_internal`;
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets, attrs) values ($1, 'dbt_column', 'staging', 'internal_field', $2::text[], '{\"hidden\":true}'::jsonb)",
      [hidden, [fixture.sales, fixture.eu, fixture.finance]],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'pass_through'), ($1, $3, 'column', 'contains')",
      [hidden, fixture.id.stgNet, fixture.id.stg],
    );
    for (const level of ["table", "column"]) {
      const answer = await service().traceLineage(principal, {
        node: fixture.id.stg,
        direction: "both",
        level,
        depth: 10,
        expanded: true,
        include_metrics: true,
      });
      for (const token of [...hiddenTokens(visible), "internal_field", hidden])
        expect(JSON.stringify(answer)).not.toContain(token);
      const ids = new Set(answer.nodes.map((node) => node.id));
      for (const edge of answer.edges) {
        expect(ids.has(edge.child_id)).toBe(true);
        expect(ids.has(edge.parent_id)).toBe(true);
      }
      expect(answer.nodes.every((node) => node.kind === "node")).toBe(true);
    }
  },
);

/** The bytes a refusal puts on the wire: everything the error carries. */
const wire = (error: ServiceError) =>
  JSON.stringify({
    status: error.status,
    code: error.code,
    message: error.message,
    field: error.field,
    value: error.value,
    rule: error.rule,
    suggestion: error.suggestion,
    retryAfter: error.retryAfter,
  });
type Outcome = { answer?: unknown; refusal?: ServiceError };
const settle = (call: Promise<unknown>): Promise<Outcome> =>
  call.then(
    (answer) => ({ answer }),
    (caught: unknown) => {
      if (!(caught instanceof ServiceError)) throw caught;
      return { refusal: caught };
    },
  );
/** The bytes of the refusal a call is met with. */
const refusedWith = async (call: Promise<unknown>) => {
  const { refusal } = await settle(call);
  if (refusal === undefined) throw new Error("answered, not refused");
  return wire(refusal);
};

describe("every role against every get_* and trace_lineage call", () => {
  it.each(ROLES)(
    "roles %j see only what their datasets reach",
    async (roles, visible) => {
      const principal = caller(roles);
      const catalog = service();
      const { id } = fixture;
      const hidden = hiddenTokens(visible);
      const sees = (...datasets: Dataset[]) =>
        datasets.some((dataset) => visible.includes(dataset));
      const missing = {
        metric: await refusedWith(
          catalog.getMetric(principal, { name: "no.such_metric" }),
        ),
        dataset: await refusedWith(
          catalog.getDataset(principal, { name: "no_such_dataset" }),
        ),
        node: await refusedWith(
          catalog.traceLineage(principal, {
            node: "metric:no.such_metric",
            direction: "both",
            level: "column",
          }),
        ),
        term: await refusedWith(
          catalog.getTerm(principal, { name: "no such term" }),
        ),
      };
      type Case = [
        visible: boolean,
        kind: keyof typeof missing,
        call: () => Promise<unknown>,
      ];
      const cases: Case[] = [
        [
          sees("sales"),
          "metric",
          () =>
            catalog.getMetric(principal, {
              name: fixture.ask.netSales,
            }),
        ],
        [
          sees("eu"),
          "metric",
          () => catalog.getMetric(principal, { name: fixture.ask.euSales }),
        ],
        [
          sees("finance"),
          "metric",
          () => catalog.getMetric(principal, { name: fixture.ask.margin }),
        ],
        [
          sees("sales"),
          "dataset",
          () => catalog.getDataset(principal, { name: fixture.sales }),
        ],
        [
          sees("eu"),
          "dataset",
          () => catalog.getDataset(principal, { name: fixture.eu }),
        ],
        [
          sees("finance"),
          "dataset",
          () => catalog.getDataset(principal, { name: fixture.finance }),
        ],
        // A term file is visible to everyone signed in; a term that is a dimension follows its dataset.
        [
          true,
          "term",
          () => catalog.getTerm(principal, { name: fixture.ask.cohort }),
        ],
        [
          sees("sales"),
          "term",
          () => catalog.getTerm(principal, { name: fixture.ask.channel }),
        ],
      ];
      const starts: [string, Dataset[]][] = [
        [id.netSales, ["sales"]],
        [id.euSales, ["eu"]],
        [id.margin, ["finance"]],
        [id.net, ["sales", "eu", "finance"]],
        [id.cost, ["finance"]],
        [id.martFinance, ["finance"]],
        [id.unused, []],
      ];
      for (const [node, datasets] of starts)
        for (const direction of ["up", "down", "both"])
          for (const level of ["column", "table"])
            cases.push([
              sees(...datasets),
              "node",
              () =>
                catalog.traceLineage(principal, {
                  node,
                  direction,
                  level,
                  depth: 10,
                }),
            ]);

      for (const [isVisible, kind, call] of cases) {
        const outcome = await settle(call());
        if (isVisible) {
          expect(outcome.refusal).toBeUndefined();
          const text = JSON.stringify(outcome.answer);
          for (const token of hidden) expect(text, token).not.toContain(token);
        } else {
          expect(outcome.answer).toBeUndefined();
          expect(outcome.refusal && wire(outcome.refusal)).toBe(missing[kind]);
        }
      }
      // The template library is visible to everyone signed in.
      const template = await catalog.getMetric(principal, {
        name: id.template,
      });
      expect(template.from_template).toBe(true);
    },
  );

  it("answers an empty list of datasets with nothing, never with everything", async () => {
    const outcome = await settle(
      service().getMetric(caller([]), { name: fixture.ask.netSales }),
    );
    expect(outcome.refusal).toMatchObject({ code: "metric_not_found" });
    const node = await settle(
      service().traceLineage(caller([]), {
        node: fixture.id.net,
        direction: "both",
        level: "column",
      }),
    );
    expect(node.refusal).toMatchObject({ code: "node_not_found" });
  });

  it("hides a node no dataset reaches, even from an admin", async () => {
    const outcome = await settle(
      service().traceLineage(caller(["admin"]), {
        node: fixture.id.unused,
        direction: "both",
        level: "column",
      }),
    );
    expect(outcome.refusal).toMatchObject({ code: "node_not_found" });
  });
});

describe("lineage from a visible raw column", () => {
  it("never names a hidden dataset's metric, group, edge or count", async () => {
    const principal = caller(["viewer"]);
    for (const direction of ["down", "both"] as const) {
      const answer = await service().traceLineage(principal, {
        node: fixture.id.net,
        direction,
        level: "column",
        depth: 10,
      });
      const text = JSON.stringify(answer);
      for (const token of hiddenTokens(["sales", "eu"]))
        expect(text, token).not.toContain(token);
      expect(answer.hidden_count).toBe(1);
      // Visible, but only through a hidden node: not reached.
      expect(text).not.toContain(fixture.id.beyond);
      // The one number that may mention what is hidden is hidden_count.
      expect(Object.keys(answer).sort()).toEqual(
        [
          "catalog",
          "depth",
          "direction",
          "edges",
          "hidden_count",
          "level",
          "node",
          "nodes",
          "truncated",
        ].sort(),
      );
    }
  });

  it("gives a group the same members whether or not a hidden branch hangs off it", async () => {
    const principal = caller(["viewer"]);
    const answer = await service().traceLineage(principal, {
      node: fixture.id.net,
      direction: "down",
      level: "column",
      depth: 10,
    });
    const groups = answer.nodes.filter((entry) => entry.kind === "group");
    expect(
      groups.flatMap((group) => group.members.map((member) => member.id)),
    ).toEqual(
      expect.not.arrayContaining([
        fixture.id.martFinanceNet,
        fixture.id.margin,
      ]),
    );
  });
});

describe("a metric that another dataset's metric uses", () => {
  // The catalog job puts every dataset downstream of a node into its datasets,
  // so a metric used across datasets would be visible to the other dataset's
  // callers by overlap alone. Its own dataset must be allowed too.
  it("is hidden from a caller who may see only the dataset that uses it", async () => {
    const { db, id } = fixture;
    await db.query(
      "update catalog_node set datasets = datasets || $2::text[] where id = any($1::text[])",
      [[id.euSales, id.euDataset], [fixture.finance]],
    );
    await db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'uses')",
      [id.margin, id.euSales],
    );
    const principal = caller(["finance_viewer"]);
    const catalog = service();
    const missing = {
      metric: await refusedWith(
        catalog.getMetric(principal, { name: "no.such_metric" }),
      ),
      dataset: await refusedWith(
        catalog.getDataset(principal, { name: "no_such_dataset" }),
      ),
    };
    expect(
      await refusedWith(
        catalog.getMetric(principal, { name: fixture.ask.euSales }),
      ),
    ).toBe(missing.metric);
    expect(
      await refusedWith(catalog.getDataset(principal, { name: fixture.eu })),
    ).toBe(missing.dataset);
    const walked = await catalog.traceLineage(principal, {
      node: id.margin,
      direction: "up",
      level: "column",
      depth: 10,
    });
    expect(JSON.stringify(walked)).not.toContain("eu_sales");
    expect(walked.hidden_count).toBeGreaterThan(0);
  });
});

describe("a metric's lineage summary", () => {
  it("does not walk through a node the caller may not see", async () => {
    const { db, id } = fixture;
    const beyond = `raw_column:${fixture.prefix}_shop.orders.beyond`;
    await db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'raw_column', 'raw', 'beyond', $2)",
      [beyond, [fixture.sales, fixture.eu, fixture.finance]],
    );
    // channel (sales) reads a finance column, which reads a column all see.
    await db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'reads'), ($2, $3, 'column', 'pass_through')",
      [id.channel, id.martFinanceCost, beyond],
    );
    const answer = await service().getMetric(caller(["viewer"]), {
      name: fixture.ask.netSales,
    });
    expect(answer.lineage_summary.root_columns.map((root) => root.id)).toEqual([
      id.net,
    ]);
  });
});

describe("ambiguous_name", () => {
  it("lists visible candidates only, however many hidden metrics share the name", async () => {
    const outcome = await settle(
      service().getMetric(caller(["viewer"]), { name: fixture.ask.revenue }),
    );
    const error = outcome.refusal as ServiceError;
    expect(error).toMatchObject({ status: 409, code: "ambiguous_name" });
    const said = JSON.stringify(error);
    expect(said).toContain(fixture.id.netSales);
    expect(said).toContain(fixture.id.euSales);
    expect(said).not.toContain("margin");
    expect(said).not.toContain(fixture.finance);
  });

  it("is not raised by a hidden match: the one visible metric answers", async () => {
    const answer = await service().getMetric(caller(["finance_viewer"]), {
      name: fixture.ask.revenue,
    });
    expect(answer.id).toBe(fixture.id.margin);
  });
});

describe("relationships, for every role", () => {
  type Joined = string[] | null;
  /** The fields a relationship joins, or null when the dataset is not answered. */
  const joinedIn = async (
    catalog: ReturnType<typeof service>,
    principal: ReturnType<typeof caller>,
    dataset: Dataset,
  ): Promise<Joined> => {
    const { answer } = await settle(
      catalog.getDataset(principal, { name: fixture[dataset] }),
    );
    return answer === undefined
      ? null
      : (answer as DatasetAnswer).relationships.map(
          (each) => `${each.from.field}>${each.to.field}`,
        );
  };

  it.each(ROLES)(
    "roles %j see a relationship only when its dataset and both its fields are visible",
    async (roles, visible) => {
      const principal = caller(roles);
      const catalog = service();
      const sees = (dataset: Dataset) => visible.includes(dataset);
      // sales declares two relationships; the second joins restricted_key, a
      // field only finance sees, so a caller of sales alone gets the first only.
      const sales = sees("sales")
        ? sees("finance")
          ? ["channel>restricted_key", "customer_key>cust_id"]
          : ["customer_key>cust_id"]
        : null;
      expect(await joinedIn(catalog, principal, "sales")).toEqual(sales);
      expect(await joinedIn(catalog, principal, "eu")).toEqual(
        sees("eu") ? [] : null,
      );
      expect(await joinedIn(catalog, principal, "finance")).toEqual(
        sees("finance") ? ["margin>fin_key"] : null,
      );
    },
  );

  it.each(ROLES)(
    "roles %j never see a field of a relationship they cannot see, in any answer",
    async (roles, visible) => {
      const principal = caller(roles);
      const catalog = service();
      const hidden = hiddenTokens(visible);
      for (const dataset of ["sales", "eu", "finance"] as const) {
        const { answer } = await settle(
          catalog.getDataset(principal, { name: fixture[dataset] }),
        );
        if (answer === undefined) continue;
        const text = JSON.stringify(answer);
        for (const token of hidden) expect(text, token).not.toContain(token);
      }
    },
  );

  // A relationship is the ERD's, not lineage's: it answers like a missing
  // node to every role, whether the caller sees its dataset or not.
  it.each(ROLES)(
    "roles %j are told a relationship is not a node, as for a missing id",
    async (roles) => {
      const principal = caller(roles);
      const catalog = service();
      const missing = await refusedWith(
        catalog.traceLineage(principal, {
          node: "relationship:no.such/relationship",
          direction: "both",
          level: "column",
        }),
      );
      for (const node of [
        fixture.id.relSales,
        fixture.id.relRestricted,
        fixture.id.relFinance,
      ])
        for (const direction of ["up", "down", "both"])
          for (const level of ["column", "table"])
            expect(
              await refusedWith(
                catalog.traceLineage(principal, {
                  node,
                  direction,
                  level,
                  depth: 10,
                }),
              ),
              `${node} ${direction} ${level}`,
            ).toBe(missing);
    },
  );

  it("gives a caller of eu, who may not describe sales, none of sales' relationships", async () => {
    const principal = caller(["viewer"]);
    const catalog = service({ authorizer: allowing(fixture.eu) });
    const eu = await catalog.getDataset(principal, { name: fixture.eu });
    expect(eu.relationships).toEqual([]);
    expect(JSON.stringify(eu)).not.toContain("customer_key");
    const refused = await refusedWith(
      catalog.getDataset(principal, { name: fixture.sales }),
    );
    expect(refused).toBe(
      await refusedWith(
        catalog.getDataset(principal, { name: "no_such_dataset" }),
      ),
    );
  });

  // finance's relationship carries sales among its datasets, as a node does
  // that a sales node depends on. Its own dataset is still finance.
  it("hides a relationship from a caller of a dataset it only reaches, never its own", async () => {
    const { relFinance } = fixture.id;
    const read = async (allowed: string[]) =>
      (
        await fixture.db.query(CATALOG_STATEMENTS.byId, [
          allowed,
          [],
          relFinance,
        ])
      ).rows.length;
    expect(await read([fixture.sales])).toBe(0);
    expect(await read([fixture.sales, fixture.eu])).toBe(0);
    expect(await read([fixture.finance])).toBe(1);
  });
});

it("lists only visible project dbt models in bounded pages by layer and name", async () => {
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, description, datasets, attrs)
     select 'dbt_model:' || $1 || '_page_' || i, 'dbt_model',
            case when i = 1 then 'staging' when i = 2 then 'intermediate' else 'mart' end,
            $1 || '_page_' || lpad(i::text, 3, '0'), 'A visible project model.',
            array[$2]::text[], '{"materialization":"table"}'::jsonb
       from generate_series(1, $3::int) i`,
    [fixture.prefix, fixture.sales, MODEL_PAGE_SIZE + 1],
  );
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, datasets, attrs) values
       ($1, 'dbt_model', 'mart', 'denied_model', array[$2]::text[], '{}'),
       ($3, 'dbt_model', 'mart', 'hidden_model', array[$4]::text[], '{"hidden":true}')`,
    [
      `dbt_model:${fixture.prefix}_denied`,
      fixture.finance,
      `dbt_model:${fixture.prefix}_hidden_model`,
      fixture.sales,
    ],
  );
  const principal = caller(["sales_viewer"]);
  const catalog = service();
  const plain = await catalog.catalogTree(principal);
  expect(plain).not.toHaveProperty("models");
  expect(plain).not.toHaveProperty("next_model_offset");
  const first = await catalog.catalogTree(principal, { include_models: true });
  const second = await catalog.catalogTree(principal, {
    include_models: true,
    model_offset: first.next_model_offset ?? 0,
  });
  expect(first.models).toHaveLength(MODEL_PAGE_SIZE);
  expect(first.next_model_offset).toBe(MODEL_PAGE_SIZE);
  expect(second.next_model_offset).toBeNull();
  const models = [...(first.models ?? []), ...(second.models ?? [])];
  const seeded = models.filter((model) =>
    model.name.startsWith(`${fixture.prefix}_page_`),
  );
  expect(seeded).toHaveLength(MODEL_PAGE_SIZE + 1);
  expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
  expect(seeded.slice(0, 3)).toMatchObject([
    {
      name: `${fixture.prefix}_page_001`,
      layer: "staging",
      description: "A visible project model.",
      materialization: "table",
    },
    { name: `${fixture.prefix}_page_002`, layer: "intermediate" },
    { name: `${fixture.prefix}_page_003`, layer: "mart" },
  ]);
  expect(models).not.toContainEqual(
    expect.objectContaining({ name: "denied_model" }),
  );
  expect(models).not.toContainEqual(
    expect.objectContaining({ name: "hidden_model" }),
  );
});

it("shows only the named sample owner on public ecommerce metric documentation", async () => {
  const metricId = fixture.id.netSales;
  const metricKey = metricId.slice("metric:".length);
  const sampleId = "demo-business-owner-maya";
  const sampleEmail = "maya.chen@example.com";
  const ordinaryEmail = "ordinary-owner@example.com";
  const otherEmail = "different-sample@example.com";
  const secondSampleEmail = "sam.rivera@example.com";
  const viewer = caller(["sales_viewer"]);
  const anonymous = { ...viewer, kind: "anonymous" as const };
  const catalog = service();
  const read = (principal: typeof viewer = anonymous) =>
    catalog.getMetric(principal, { name: metricId });
  expect(
    (
      await api.query(`select
      has_table_privilege('metric_owner', 'select') as owner,
      has_column_privilege('"user"', 'provider', 'select') as provider,
      has_column_privilege('"user"', 'id', 'select') as id,
      has_column_privilege('"user"', 'email', 'select') as email`)
    ).rows[0],
  ).toEqual({ owner: true, provider: true, id: true, email: true });
  await fixture.db.query(
    `insert into "user"(id,name,email,provider) values
      ($1,'Private profile display name',$2,'demo_fixture'),
      ('ordinary-owner','Ordinary Owner',$3,'dev'),
      ('different-sample','Other Sample',$4,'demo_fixture'),
      ('demo-business-owner-sam','Sam Rivera',$5,'demo_fixture')`,
    [sampleId, sampleEmail, ordinaryEmail, otherEmail, secondSampleEmail],
  );
  await fixture.db.query(
    "insert into metric_owner(metric_key,email,assigned_by) values ($1,$2,'fixture')",
    [metricKey, sampleEmail],
  );
  await fixture.db.query(
    "update catalog_node set template='ecommerce@1' where id=$1",
    [metricId],
  );
  const publicMetric = await read();
  expect(publicMetric).toMatchObject({ demo_business_owner: "Maya Chen" });
  expect(JSON.stringify(publicMetric)).not.toContain(sampleEmail);
  expect(JSON.stringify(publicMetric)).not.toContain(
    "Private profile display name",
  );
  expect(await read(viewer)).not.toHaveProperty("demo_business_owner");
  await fixture.db.query('update "user" set provider=$1 where id=$2', [
    "dev",
    sampleId,
  ]);
  expect(await read()).not.toHaveProperty("demo_business_owner");
  await fixture.db.query('update "user" set provider=$1 where id=$2', [
    "demo_fixture",
    sampleId,
  ]);
  for (const email of [ordinaryEmail, otherEmail]) {
    await fixture.db.query(
      "update metric_owner set email=$2 where metric_key=$1",
      [metricKey, email],
    );
    const response = await read();
    expect(response).not.toHaveProperty("demo_business_owner");
    expect(JSON.stringify(response)).not.toContain(email);
  }
  await fixture.db.query(
    "update metric_owner set email=$2 where metric_key=$1",
    [metricKey, secondSampleEmail],
  );
  expect(await read()).toMatchObject({ demo_business_owner: "Sam Rivera" });
  await fixture.db.query("update catalog_node set template=null where id=$1", [
    metricId,
  ]);
  expect(await read()).not.toHaveProperty("demo_business_owner");
});

it("returns safe manifest paths only for fully authorized directory models", async () => {
  for (const [id, path] of [
    [fixture.id.stg, "models/staging/shared_orders.sql"],
    [fixture.id.martSales, "./analysis/published/orders_fact.sql"],
    [fixture.id.martFinance, "models/%2e%2e/refused.sql"],
  ]) {
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('path', $2::text) where id = $1",
      [id, path],
    );
  }
  const sales = caller(["sales_viewer"]);
  const admin = caller(["admin"]);
  const anonymous = { ...sales, kind: "anonymous" as const };
  const catalog = service();
  const demo = service({ allowAnonymousModelPaths: true });
  const request = { include_models: true };
  const salesTree = await catalog.catalogTree(sales, request);
  const adminTree = await catalog.catalogTree(admin, request);
  const unsignedTree = await catalog.catalogTree(anonymous, request);
  const demoTree = await demo.catalogTree(anonymous, request);
  const serviceTree = await catalog.catalogTree(
    { ...admin, kind: "service_account" },
    request,
  );
  const pathOf = (tree: typeof salesTree, id: string) =>
    tree.models?.find((model) => model.id === id)?.project_path;
  const ownPath = "transform/analysis/published/orders_fact.sql";
  expect(pathOf(salesTree, fixture.id.martSales)).toBe(ownPath);
  expect(salesTree.models?.some(({ id }) => id === fixture.id.stg)).toBe(true);
  expect(pathOf(salesTree, fixture.id.stg)).toBeUndefined();
  expect(pathOf(adminTree, fixture.id.stg)).toBe(
    "transform/models/staging/shared_orders.sql",
  );
  expect(pathOf(adminTree, fixture.id.martFinance)).toBeUndefined();
  expect(pathOf(unsignedTree, fixture.id.martSales)).toBeUndefined();
  expect(pathOf(demoTree, fixture.id.martSales)).toBe(ownPath);
  expect(pathOf(demoTree, fixture.id.stg)).toBeUndefined();
  expect(pathOf(serviceTree, fixture.id.martSales)).toBeUndefined();
});

it("links only the requested and fully authorized project SQL at the served commit", async () => {
  const repository = "Acme/shop";
  writeFileSync(
    join(fixture.project, "stack.yml"),
    `source_repository: ${repository}\n`,
  );
  expect(projectSourceSettings(fixture.project).source_repository).toBe(
    repository,
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('path', $2::text) where id = $1",
    [fixture.id.stg, "models/staging/orders.sql"],
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('path', $2::text) where id = $1",
    [fixture.id.martSales, "models/marts/another_file.sql"],
  );
  const projectSource = { repository, gitSha: fixture.gitSha };
  const catalog = service({ projectSource });
  const request = {
    node: fixture.id.stg,
    direction: "both",
    level: "table",
    depth: 1,
  };
  const url = `https://github.com/${repository}/blob/${fixture.gitSha}/transform/models/staging/orders.sql`;
  const sales = caller(["sales_viewer"]);
  const admin = caller(["admin"]);
  const partial = await catalog.traceLineage(sales, request);
  expect(partial.nodes.some(({ id }) => id === fixture.id.stg)).toBe(true);
  expect(JSON.stringify(partial)).not.toContain("orders.sql");

  const allowed = await catalog.traceLineage(admin, request);
  expect(allowed.nodes.find(({ id }) => id === fixture.id.stg)).toMatchObject({
    source_url: url,
  });
  expect(JSON.stringify(allowed)).not.toContain("another_file.sql");
  const column = await catalog.traceLineage(admin, {
    ...request,
    node: fixture.id.stgNet,
    level: "column",
    expanded: true,
  });
  expect(column.root?.source_url).toBe(url);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\":true}'::jsonb where id = $1",
    [fixture.id.stgNet],
  );
  const hiddenColumn = await catalog.traceLineage(admin, {
    ...request,
    node: fixture.id.stgNet,
    level: "column",
  });
  expect(JSON.stringify(hiddenColumn)).not.toContain("source_url");

  const unsigned = { ...caller(["admin"]), kind: "anonymous" as const };
  const hidden = [
    await catalog.traceLineage(unsigned, request),
    await service().traceLineage(admin, request),
    await service({
      projectSource: { repository, gitSha: "b".repeat(40) },
    }).traceLineage(admin, request),
  ];
  for (const graph of hidden)
    expect(JSON.stringify(graph)).not.toContain("source_url");

  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('path', $2::text) where id = $1",
    [fixture.id.stg, "models/%2e%2e/unsafe.sql"],
  );
  expect(
    JSON.stringify(await catalog.traceLineage(admin, request)),
  ).not.toContain("unsafe.sql");
});

it("traces current serving refresh to older raw inputs and hides restricted branches", async () => {
  const { db, id, sales, finance } = fixture;
  const insertRun = async () => {
    const { rows } = await db.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, status) values ('chain', 'manual', $1, 'passed') returning id",
      [fixture.gitSha],
    );
    const [row] = rows;
    if (!row) throw new Error("missing fixture run");
    return row.id;
  };
  const serving = await insertRun();
  const publish = (run: string, kind: "publish" | "rollback", at: string) =>
    db.query(
      "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1::uuid,$2,$2,$3,1,'passed',jsonb_build_object('run_id',$1::uuid))",
      [run, kind, at],
    );
  await publish(serving, "publish", "2096-01-01T00:00:00Z");

  const rebuilt = "2026-11-25T12:03:00Z";
  const loaded = "2026-11-21T07:00:00Z";
  const secret = "2026-01-10T12:03:00Z";
  const restrictedTable = `raw_table:${fixture.prefix}.restricted_orders`;
  await db.query(
    "insert into catalog_node (id,kind,layer,name,datasets,attrs) values ($1,'raw_table','raw','Restricted orders',array[$2::text],jsonb_build_object('freshness_run_id',$3::text,'ingested_at',$4::text))",
    [restrictedTable, finance, serving, secret],
  );
  await db.query(
    "update catalog_node set attrs=attrs || jsonb_build_object('freshness_run_id',$2::text,'transformed_at',$3::text) where id = any($1::text[])",
    [[id.martSales, id.stg], serving, rebuilt],
  );
  await db.query(
    "update catalog_node set datasets=array[$3::text], attrs=attrs || jsonb_build_object('freshness_run_id',$2::text,'ingested_at',$4::text) where id=$1",
    [id.table, serving, sales, loaded],
  );
  await db.query(
    "update catalog_node set datasets=array[$2::text] where id=any($1::text[])",
    [[id.stg, id.martSales], sales],
  );
  await db.query(
    "insert into catalog_edge (child_id,parent_id,level,edge_type) values ($1,$2,'table','depends_on'),($3,$4,'table','contains')",
    [id.martSales, restrictedTable, id.salesDataset, id.salesModel],
  );
  const admin = caller(["admin"]);
  const viewer = caller(["viewer"]);
  const catalog = service();
  const all = await catalog.getMetric(admin, { name: fixture.ask.netSales });
  expect(all.data_freshness).toEqual({
    transformed_at: rebuilt,
    inputs: [
      {
        node_id: restrictedTable,
        label: "Restricted orders",
        loaded_at: secret,
        source_updated_at: null,
      },
      {
        node_id: id.table,
        label: "orders",
        loaded_at: loaded,
        source_updated_at: null,
      },
    ],
    complete: true,
  });
  // The inputs are judged against the one rule page freshness reads by.
  expect(all.freshness_target_hours).toBe(36);
  const restricted = await catalog.getMetric(viewer, {
    name: fixture.ask.netSales,
  });
  const untold = {
    transformed_at: rebuilt,
    inputs: [
      {
        node_id: id.table,
        label: "orders",
        loaded_at: loaded,
        source_updated_at: null,
      },
    ],
    complete: false,
  };
  // One yes, for a live input the viewer may not see: no name and no date.
  const visible = { ...untold, live_input_withheld: true };
  expect(restricted.data_freshness).toEqual(visible);
  for (const hidden of [restrictedTable, "Restricted orders", secret])
    expect(JSON.stringify(restricted)).not.toContain(hidden);
  expect(
    (await catalog.getDataset(viewer, { name: sales })).data_freshness,
  ).toEqual(visible);
  const model = () =>
    catalog.traceLineage(viewer, {
      node: id.martSales,
      direction: "up",
      level: "table",
      expanded: true,
    });
  expect((await model()).root?.data_freshness).toEqual(visible);
  // Nor when a source the viewer may not see was last asked: the answer is the
  // same to the byte, while whoever may see the table reads both times.
  const asked = "2026-11-26T05:06:07Z";
  const quiet = async () =>
    JSON.stringify([
      (await catalog.getMetric(viewer, { name: fixture.ask.netSales }))
        .data_freshness,
      (await catalog.getDataset(viewer, { name: sales })).data_freshness,
      await catalog.pageDataFreshness(viewer, [fixture.ask.netSales]),
    ]);
  const before = await quiet();
  await db.query(
    "update catalog_node set attrs=attrs || jsonb_build_object('checked_at',$2::text) where id=$1",
    [restrictedTable, asked],
  );
  expect(await quiet()).toBe(before);
  expect(JSON.stringify(await model())).not.toContain(asked);
  expect(
    (await catalog.getMetric(admin, { name: fixture.ask.netSales }))
      .data_freshness?.inputs,
  ).toContainEqual({
    node_id: restrictedTable,
    label: "Restricted orders",
    loaded_at: secret,
    source_updated_at: null,
    checked_at: asked,
  });
  // One that was asked and never had a row has a known age: nothing is missing.
  await db.query(
    "update catalog_node set attrs=attrs - 'ingested_at' where id=$1",
    [restrictedTable],
  );
  expect(
    (await catalog.getMetric(admin, { name: fixture.ask.netSales }))
      .data_freshness,
  ).toMatchObject({
    complete: true,
    inputs: [
      { node_id: id.table, loaded_at: loaded },
      { node_id: restrictedTable, loaded_at: null, checked_at: asked },
    ],
  });
  await db.query(
    "update catalog_node set attrs=(attrs - 'checked_at') || jsonb_build_object('ingested_at',$2::text) where id=$1",
    [restrictedTable, secret],
  );
  // A frozen input brings nothing new, so leaving it out is not worth a word.
  const freeze = (frozen: boolean) =>
    db.query(
      "update catalog_node set attrs=attrs || jsonb_build_object('frozen',$2::boolean) where id=$1",
      [restrictedTable, frozen],
    );
  await freeze(true);
  expect((await model()).root?.data_freshness).toEqual(untold);
  await freeze(false);
  // A model that reads only seeds has no parent and no mark: nothing is unknown.
  const seeded = `dbt_model:${fixture.prefix}_seeded`;
  await db.query(
    "insert into catalog_node (id,kind,layer,name,datasets,attrs) values ($1,'dbt_model','staging','seeded',array[$2::text],'{}')",
    [seeded, sales],
  );
  await db.query(
    "insert into catalog_edge (child_id,parent_id,level,edge_type) values ($1,$2,'table','depends_on')",
    [id.martSales, seeded],
  );
  expect(
    (await catalog.getMetric(admin, { name: fixture.ask.netSales }))
      .data_freshness,
  ).toEqual(all.data_freshness);
  // With its whole branch hidden the answer still says a live input is missing.
  const hide = (hidden: boolean) =>
    db.query(
      "update catalog_node set attrs=attrs || jsonb_build_object('hidden',$2::boolean) where id=$1",
      [id.martSales, hidden],
    );
  await hide(true);
  expect(
    (await catalog.getMetric(viewer, { name: fixture.ask.netSales }))
      .data_freshness,
  ).toEqual({
    transformed_at: null,
    inputs: [],
    complete: false,
    live_input_withheld: true,
  });
  await hide(false);
  await db.query(
    `update catalog_node set attrs=attrs || '{"freshness_inputs_incomplete":true}'::jsonb where id=$1`,
    [id.stg],
  );
  expect(
    (await catalog.getMetric(admin, { name: fixture.ask.netSales }))
      .data_freshness,
  ).toEqual({ ...all.data_freshness, complete: false });
  await db.query(
    "update catalog_node set attrs=attrs - 'ingested_at' where id=$1",
    [id.table],
  );
  expect((await model()).root?.data_freshness).toEqual({
    ...visible,
    inputs: [
      {
        node_id: id.table,
        label: "orders",
        loaded_at: null,
        source_updated_at: null,
      },
    ],
  });
  await db.query(
    "update catalog_node set attrs=attrs || jsonb_build_object('ingested_at',$2::text) where id=$1",
    [id.table, loaded],
  );

  await db.query(
    `update catalog_node set attrs=attrs || '{"row_scoped":true}'::jsonb where id=$1`,
    [id.financeDataset],
  );
  expect(
    (await catalog.getMetric(admin, { name: fixture.ask.netSales }))
      .data_freshness,
  ).toEqual(visible);
  // The catalog recorded no date for the run now served, so none is told: the
  // input the viewer may see is listed without one, and the hidden one never.
  await publish(await insertRun(), "rollback", "2096-01-02T00:00:00Z");
  const unrecorded = (await model()).root?.data_freshness;
  expect(unrecorded).toEqual({
    transformed_at: null,
    inputs: [
      {
        node_id: id.table,
        label: "orders",
        loaded_at: null,
        source_updated_at: null,
      },
    ],
    complete: false,
    live_input_withheld: true,
  });
});

describe("the visibility predicate", () => {
  it("is one literal fragment, in every statement that reads nodes, and never <@", () => {
    expect(VISIBLE).toBe(
      "((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))",
    );
    for (const [name, statement] of Object.entries({
      ...CATALOG_STATEMENTS,
      ...LINEAGE_STATEMENTS,
      dataFreshness: DATA_FRESHNESS_STATEMENT,
      search: SEARCH_SQL,
      visibleMetrics: VISIBLE_METRICS,
      visibleFields: VISIBLE_FIELDS,
      visibleModels: VISIBLE_MODELS,
      metricText: METRIC_TEXT_STATEMENT,
      sources: SOURCES_STATEMENT,
      tree: TREE_STATEMENT,
      treeModels: TREE_MODELS_STATEMENT,
      labelList: LABEL_STATEMENTS.list,
      labelResources: LABEL_STATEMENTS.resources,
      policyTagCarriers: POLICY_TAG_STATEMENTS.carriers,
      policyTagParents: POLICY_TAG_STATEMENTS.parents,
      policyTagDatasets: POLICY_TAG_STATEMENTS.datasets,
    })) {
      expect(statement, name).toContain(VISIBLE);
      expect(statement, name).not.toContain("<@");
      for (const after of statement.split(VISIBLE).slice(1)) {
        expect(after.trimStart(), name).toMatch(
          /^and not \(kind = 'report' and id <> all\(\$2::text\[\]\)\)/,
        );
      }
    }
  });

  it("is in the model list's two statements too, each limited to one kind that is no report", () => {
    for (const [statement, kind] of [
      [MODELS_STATEMENT, "dbt_model"],
      [SHOWN_COLUMNS_STATEMENT, "dbt_column"],
    ] as const) {
      expect(statement.split(VISIBLE)).toHaveLength(2);
      expect(statement).not.toContain("<@");
      expect(statement.match(/\bkind = '(\w+)'/gu)).toContain(
        `kind = '${kind}'`,
      );
      expect(statement).toContain(`not (attrs @> '{"hidden": true}'::jsonb)`);
    }
  });

  it("guards each part of metricText's statement, and only its two lookup parts go without", () => {
    const { all, edges, ...guarded } = METRIC_TEXT_PARTS;
    expect(guarded).toEqual({
      metrics: VISIBLE_METRICS,
      fields: VISIBLE_FIELDS,
      models: VISIBLE_MODELS,
    });
    // Lookup data only: every node name and the uses and contains edges.
    expect(all).toBe(
      "select id, name, kind from catalog_node where kind in ('metric', 'dataset', 'model', 'dbt_model', 'raw_table', 'source', 'resource', 'dimension', 'dbt_column', 'raw_column')",
    );
    expect(edges).toBe(
      "select child_id, parent_id from catalog_edge where edge_type in ('uses', 'contains')",
    );
    // The statement is its parts and nothing else.
    let rest = METRIC_TEXT_STATEMENT;
    for (const [name, part] of Object.entries(METRIC_TEXT_PARTS))
      rest = rest.replace(
        `(select coalesce(json_agg(r), '[]'::json) from (${part}) r) as "${name}"`,
        "",
      );
    expect(rest.replace(/[\s,]/g, "")).toBe("select");
  });
});

describe("the kept catalog graph", () => {
  // The fixture's own nodes, and shapes the rule must judge by every clause:
  // a term in no dataset, a term in a hidden dataset, a template metric
  // owned by a dataset the reader may not see, and a report no list names.
  async function addEdgeShapes() {
    const { db, prefix, finance, sales } = fixture;
    await db.query(
      `insert into catalog_node (id, kind, layer, name, dataset, datasets)
       values ('term:' || $1 || '_loose', 'term', 'semantic', 'loose', null, '{}'),
              ('term:' || $1 || '_owned', 'term', 'semantic', 'owned', null, array[$2]),
              ('template:' || $1 || '_x@1/metric:' || $2 || '.tpl', 'metric', 'semantic', 'tpl', $2, array[$2]),
              ('template:' || $1 || '_x@1/dbt_model:' || $1 || '_free', 'dbt_model', 'mart', 'free', null, '{}'),
              ('report:' || $1 || '/unnamed.html', 'report', 'report', 'unnamed.html', null, array[$3])`,
      [prefix, finance, sales],
    );
  }
  const visibilities = (): [string[], string[]][] => {
    const { sales, eu, finance, id, prefix } = fixture;
    const datasets = [
      [],
      [sales],
      [eu],
      [finance],
      [sales, eu],
      [sales, finance],
      [sales, eu, finance],
      [`${prefix}_absent`],
    ];
    const reports = [
      [],
      [id.salesReport],
      [id.salesReport, id.financeReport, `report:${prefix}/unnamed.html`],
    ];
    return datasets.flatMap((each) =>
      reports.map((list): [string[], string[]] => [each, list]),
    );
  };
  const mine = <T extends { id: string }>(rows: T[]) =>
    rows.filter((row) => row.id.includes(fixture.prefix));
  const byId = <T extends { id: string }>(rows: T[]) =>
    [...rows].sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    );

  it("shows exactly the nodes the SQL visibility rule shows, for every visibility", async () => {
    await addEdgeShapes();
    const graph = await catalogGraph(fixture.db);
    let shown = 0;
    for (const allowed of visibilities()) {
      const { rows } = await fixture.db.query<{ id: string }>(
        `select id from catalog_node where ${VISIBLE} and not (kind = 'report' and id <> all($2::text[]))`,
        allowed,
      );
      const expected = byId(mine(rows)).map((row) => row.id);
      expect(
        byId(mine([...graph.visible(allowed)])).map((node) => node.id),
        JSON.stringify(allowed),
      ).toEqual(expected);
      shown += expected.length;
    }
    // The comparison covers visible nodes, not only empty answers.
    expect(shown).toBeGreaterThan(200);
  });

  it("gives metric text each part its statement reads, for every visibility", async () => {
    await addEdgeShapes();
    const graph = await catalogGraph(fixture.db);
    for (const allowed of visibilities()) {
      const parts = metricTextParts(graph, allowed);
      for (const [name, statement] of Object.entries(METRIC_TEXT_PARTS)) {
        const { rows } = await fixture.db.query<Record<string, string>>(
          statement,
          name === "all" || name === "edges" ? [] : allowed,
        );
        const own = (row: Record<string, string>) =>
          Object.values(row).some((value) => value.includes(fixture.prefix));
        const key = (row: Record<string, string>) =>
          JSON.stringify(Object.entries(row).sort());
        expect(
          (parts[name as keyof typeof parts] as Record<string, string>[])
            .filter(own)
            .map(key)
            .sort(),
          `${name}: ${JSON.stringify(allowed)}`,
        ).toEqual(rows.filter(own).map(key).sort());
      }
    }
  });
});

describe("failing closed on a lock", () => {
  it("answers 503, and records it, when another session holds the catalog's lock", async () => {
    // The seed's own transaction would make the other session wait for it.
    await fixture.remove();
    const locker = await migrator.connect();
    const pool = deadlinedPool(roleUrl("api_rw"), 300, 3000);
    try {
      await locker.query("begin");
      await locker.query("lock table catalog_node in access exclusive mode");
      const principal = caller(["admin"]);
      const outcome = await settle(
        service({ pool }).traceLineage(principal, {
          node: fixture.id.net,
          direction: "up",
          level: "column",
        }),
      );
      expect(outcome.refusal).toMatchObject({
        status: 503,
        code: "unavailable",
      });
      const { rows } = await migrator.query(
        "select decision, status from audit_event where principal_id = $1",
        [principal.id],
      );
      expect(rows).toEqual([{ decision: "deny", status: "unavailable" }]);
    } finally {
      await locker.query("rollback");
      locker.release();
      await pool.end();
    }
  });
});

describe("failing closed", () => {
  const closedPort = () =>
    new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => {
          resolve(port);
        });
      });
    });

  it("answers 503 when Cerbos is down", async () => {
    const down = createAuthorizer(
      new URL(`http://127.0.0.1:${String(await closedPort())}`),
    );
    const outcome = await settle(
      service({ authorizer: down }).getMetric(caller(["admin"]), {
        name: fixture.ask.netSales,
      }),
    );
    expect(outcome.refusal).toMatchObject({ status: 503, code: "unavailable" });
  });

  it("answers 503 when the database is down", async () => {
    const dead = new pg.Pool({
      connectionString: `postgresql://api_rw:x@127.0.0.1:${String(await closedPort())}/metrics_book`,
      connectionTimeoutMillis: 500,
    });
    try {
      const outcome = await settle(
        service({ pool: dead }).traceLineage(caller(["admin"]), {
          node: fixture.id.net,
          direction: "up",
          level: "column",
        }),
      );
      expect(outcome.refusal).toMatchObject({
        status: 503,
        code: "unavailable",
      });
    } finally {
      await dead.end();
    }
  });

  it("answers nothing the audit log could not record", async () => {
    const broken: AuditLog = {
      record: () =>
        Promise.reject(new AuditUnavailable({ cause: new Error("down") })),
    };
    const outcome = await settle(
      service({ audit: broken }).getDataset(caller(["admin"]), {
        name: fixture.sales,
      }),
    );
    expect(outcome.refusal).toMatchObject({ status: 503, code: "unavailable" });
  });
});

describe("the audit log", () => {
  it("holds exactly one row per call, allowed or refused", async () => {
    const principal = caller(["viewer"]);
    const catalog = service();
    await catalog.getMetric(principal, { name: fixture.ask.netSales });
    await settle(catalog.getMetric(principal, { name: fixture.ask.margin }));
    await catalog.getDataset(principal, { name: fixture.sales });
    await settle(catalog.getDataset(principal, { name: fixture.finance }));
    await catalog.getTerm(principal, { name: fixture.ask.cohort });
    await catalog.traceLineage(principal, {
      node: fixture.id.net,
      direction: "down",
      level: "column",
    });
    await settle(
      catalog.traceLineage(principal, {
        node: fixture.id.margin,
        direction: "down",
        level: "column",
      }),
    );
    const { rows } = await migrator.query(
      "select decision, resource_kind, action from audit_event where principal_id = $1 order by id",
      [principal.id],
    );
    expect(rows.map((row: { decision: string }) => row.decision)).toEqual([
      "allow",
      "deny",
      "allow",
      "deny",
      "allow",
      "allow",
      "deny",
    ]);
    expect(
      rows.every(
        (row: { resource_kind: string; action: string }) =>
          row.resource_kind === "catalog" && row.action === "describe",
      ),
    ).toBe(true);
  });
});

it.each(["viewer", "sales_viewer"])(
  "filters report references by report view permission for %s before limits",
  async (role) => {
    const principal = caller([role]);
    const catalog = service();
    const metric = await catalog.getMetric(principal, {
      name: fixture.ask.netSales,
    });
    expect(metric.reports.map((report) => report.id)).toEqual(
      role === "viewer" ? [fixture.id.salesReport] : [],
    );
    if (role === "sales_viewer") {
      await fixture.db.query("savepoint denied_report");
      await fixture.db.query("delete from catalog_node where id = $1", [
        fixture.id.salesReport,
      ]);
      try {
        expect(
          JSON.stringify(
            await catalog.getMetric(principal, { name: fixture.ask.netSales }),
          ),
        ).toBe(JSON.stringify(metric));
      } finally {
        await fixture.db.query("rollback to savepoint denied_report");
      }
    }
  },
);

it("fails closed on a report decision even when datasets can be described", async () => {
  const catalog = service({
    reports: reportsFor(createAuthorizer(new URL("http://127.0.0.1:1"))),
  });
  const outcome = await settle(
    catalog.getMetric(caller(["viewer"]), { name: fixture.ask.netSales }),
  );
  expect(outcome.refusal).toMatchObject({ status: 503, code: "unavailable" });
});

it("excludes denied reports before reference and lineage limits and direct id reads", async () => {
  const ids = Array.from(
    { length: 501 },
    (_, index) => `report:${fixture.prefix}/aaa_${String(index)}.html`,
  );
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) select id, 'report', 'report', id, $2, array[$2] from unnest($1::text[]) as id",
    [ids, fixture.sales],
  );
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) select id, $2, 'column', 'uses' from unnest($1::text[]) as id",
    [ids, fixture.id.netSales],
  );
  const principal = caller(["viewer"]);
  const reports = reportsFor();
  const decide = vi.spyOn(reports, "visibleReportIds");
  const catalog = service({ reports });
  expect(
    (
      await catalog.getMetric(principal, { name: fixture.ask.netSales })
    ).reports.map((report) => report.id),
  ).toEqual([fixture.id.salesReport]);
  expect(decide).toHaveBeenCalledTimes(1);
  const walk = await catalog.traceLineage(principal, {
    node: fixture.id.netSales,
    direction: "down",
    level: "column",
    depth: 1,
  });
  expect(walk.truncated).toBe(false);
  expect(walk.hidden_count).toBe(501);
  expect(walk.edges).toEqual([
    {
      child_id: fixture.id.salesReport,
      parent_id: fixture.id.netSales,
      edge_type: "uses",
      level: "column",
    },
  ]);
  expect(decide).toHaveBeenCalledTimes(2);
  const visible = await reports.visibleReportIds(principal);
  expect(
    (
      await fixture.db.query(CATALOG_STATEMENTS.byId, [
        [fixture.sales],
        visible,
        fixture.id.salesReport,
      ])
    ).rows,
  ).toHaveLength(1);
  expect(
    (
      await fixture.db.query(CATALOG_STATEMENTS.byId, [
        [fixture.sales],
        visible,
        ids[0],
      ])
    ).rows,
  ).toEqual([]);
});

it("refuses an unconfigured report visibility dependency instead of guessing an allowlist", async () => {
  await expect(
    service({ reports: undefined }).getDataset(caller(["viewer"]), {
      name: fixture.sales,
    }),
  ).rejects.toMatchObject({ status: 503, code: "unavailable" });
});

it("withholds folded AQL and its formula when an operand is a hidden metric", async () => {
  const hidden = fixture.id.margin.slice(
    fixture.id.margin.lastIndexOf(".") + 1,
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('aql', $1::text) where id = $2",
    [`safe_divide(${hidden}, 2)`, fixture.id.netSales],
  );
  const answer = await service().getMetric(caller(["sales_viewer"]), {
    name: fixture.id.netSales,
  });
  // The arrangement around a hidden operand would let a reader derive it.
  expect(answer).toMatchObject({
    aql: null,
    formula: null,
    definition_hidden: true,
  });
  expect(JSON.stringify(answer)).not.toContain("safe_divide");
});

it("removes the dataset prefix of a hidden metric id from metric prose", async () => {
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('definition_text', $1::text) where id = $2",
    [
      `See ${fixture.id.margin} or ${fixture.finance}.${fixture.id.margin.slice(fixture.id.margin.lastIndexOf(".") + 1)}.`,
      fixture.id.netSales,
    ],
  );
  const answer = await service().getMetric(caller(["sales_viewer"]), {
    name: fixture.id.netSales,
  });
  expect(answer.definition).toBe("See another metric or another metric.");
});

it.each(["visible mart column", "unreadable qualified metric"])(
  "answers identically with a hidden metric present or missing for a %s",
  async (reference) => {
    const hidden = `metric:${fixture.finance}.channel`;
    const column = fixture.id.channel.replace(/^dimension:/, "");
    const operand =
      reference === "visible mart column"
        ? column
        : `${fixture.finance}.channel`;
    const aql = `${operand} | where(${column} == 'web')`;
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('aql', $1::text, 'definition_text', $1::text) where id = $2",
      [aql, fixture.id.netSales],
    );
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'channel', $2, array[$2])",
      [hidden, fixture.finance],
    );
    const principal = caller(["sales_viewer"]);
    const catalog = service();
    const present = await catalog.getMetric(principal, {
      name: fixture.id.netSales,
    });
    expect(present.aql).toBe(reference === "visible mart column" ? aql : null);
    expect(present.definition_hidden).toBe(
      reference === "visible mart column" ? undefined : true,
    );
    const dataset = await catalog.getDataset(principal, {
      name: fixture.sales,
    });
    expect(
      dataset.models
        .flatMap((model) => model.fields)
        .some((field) => field.name === "channel"),
    ).toBe(true);
    await fixture.db.query("delete from catalog_node where id = $1", [hidden]);
    const missing = await catalog.getMetric(principal, {
      name: fixture.id.netSales,
    });
    expect(JSON.stringify(present)).toBe(JSON.stringify(missing));
  },
);

async function textSurfaces(principal: ReturnType<typeof caller>) {
  const catalog = service();
  const search = createSearchService({
    pool: { ...fixture.pool, query: api.query.bind(api) },
    catalog: fixture.datasetCatalog,
    reports: reportsFor(),
    authorizer: cerbos,
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api, { limit: 10000, windowSeconds: 86400 }),
    embedder: null,
  });
  return {
    metric: await catalog.getMetric(principal, { name: fixture.id.netSales }),
    dataset: await catalog.getDataset(principal, { name: fixture.sales }),
    tree: await catalog.catalogTree(principal),
    lineage: await catalog.traceLineage(principal, {
      node: fixture.id.netSales,
      direction: "up",
      level: "table",
      depth: 3,
    }),
    search: await search.search(principal, { query: "tokenmarker" }),
  };
}

it.each([
  "measure",
  "model",
  "raw column",
  "function",
  "string",
  "bare field",
  "missing qualifier",
  "dataset",
  "metric id",
  "wiki",
  "template",
  "template dataset form",
  "keyword",
  "option",
  "bare model",
  "replacement",
])(
  "tokenises %s without an existence oracle across catalog surfaces",
  async (form) => {
    const model = fixture.id.salesModel.replace(/^model:/, "");
    const raw = fixture.id.net.replace(/^raw_column:/, "");
    const cases: Record<
      string,
      { key: string; aql: string; prose: string; expected: string }
    > = {
      measure: {
        key: "orders",
        aql: `${model}.orders`,
        prose: `${model}.orders`,
        expected: `${model}.orders`,
      },
      model: {
        key: model,
        aql: `${model}.channel`,
        prose: `${model}.channel`,
        expected: `${model}.channel`,
      },
      "raw column": { key: "orders", aql: raw, prose: raw, expected: raw },
      function: {
        key: "sum",
        aql: `sum(${model}.orders)`,
        prose: `${model}.orders`,
        expected: `sum(${model}.orders)`,
      },
      string: {
        key: "web",
        aql: `${model}.channel == 'web'`,
        prose: `${model}.channel`,
        expected: `${model}.channel == 'web'`,
      },
      "bare field": {
        key: "channel",
        aql: "where(channel == 'web')",
        prose: `${model}.channel`,
        expected: "where(channel == 'web')",
      },
      "missing qualifier": {
        key: "orders",
        aql: "no_such_model.orders",
        prose: "no_such_model.orders",
        expected: "another metric",
      },
      dataset: {
        key: "orders",
        aql: `${fixture.finance}.orders`,
        prose: `${fixture.finance}.orders`,
        expected: "another metric",
      },
      "metric id": {
        key: "orders",
        aql: `/metric:${fixture.finance}.orders`,
        prose: `/metric:${fixture.finance}.orders`,
        expected: "another metric",
      },
      wiki: {
        key: "orders",
        aql: "[[orders]]",
        prose: "[[orders]]",
        expected: "another metric",
      },
      template: {
        key: "revenue",
        aql: fixture.id.template,
        prose: fixture.id.template,
        expected: fixture.id.template,
      },
      "template dataset form": {
        key: "revenue",
        aql: fixture.id.template.replace("/metric:", "/dataset:"),
        prose: fixture.id.template.replace("/metric:", "/dataset:"),
        expected: fixture.id.template.replace("/metric:", "/dataset:"),
      },
      keyword: {
        key: "true",
        aql: "channel == true",
        prose: `${model}.channel`,
        expected: "channel == true",
      },
      option: {
        key: "keep_filters",
        aql: `${model}.orders | of_all(${model}.channel, keep_filters: true)`,
        prose: `${model}.channel`,
        expected: `${model}.orders | of_all(${model}.channel, keep_filters: true)`,
      },
      "bare model": {
        key: model,
        aql: `${model} | sum(${model}.orders)`,
        prose: `${model}.channel`,
        expected: `${model} | sum(${model}.orders)`,
      },
      replacement: {
        key: "metric",
        aql: "[[nosuch]]",
        prose: "[[nosuch]]",
        expected: "another metric",
      },
    };
    const item = cases[form];
    if (!item) throw new Error("Missing token case");
    const hidden = `metric:${fixture.finance}.${item.key}`;
    await fixture.db.query(
      "update catalog_node set description = $2, search_text = 'tokenmarker', attrs = attrs || jsonb_build_object('aql', $3::text, 'summary', $2::text, 'definition_text', $2::text, 'question', $2::text, 'use_instead', $2::text, 'formula', $2::text, 'aliases', jsonb_build_array($2::text)) where id = any($1::text[])",
      [Object.values(fixture.id), item.prose, item.aql],
    );
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', $2, $3, array[$3])",
      [hidden, item.key, fixture.finance],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'uses'), ($2, $1, 'column', 'mentions')",
      [hidden, fixture.id.netSales],
    );
    const principal = caller(["sales_viewer"]);
    const present = await textSurfaces(principal);
    // Any hidden token withholds the AQL and the formula together.
    const withheld = item.expected !== item.aql;
    expect(present.metric).toMatchObject(
      withheld
        ? { aql: null, formula: null, definition_hidden: true }
        : { aql: item.aql },
    );
    if (!withheld)
      expect(present.metric).not.toHaveProperty("definition_hidden");
    expect(present.metric.definition).toBe(
      [
        "function",
        "string",
        "bare field",
        "keyword",
        "option",
        "bare model",
      ].includes(form)
        ? item.prose
        : item.expected,
    );
    expect(present.metric.question).toBe(present.metric.definition);
    await fixture.db.query("delete from catalog_node where id = $1", [hidden]);
    expect(JSON.stringify(await textSurfaces(principal))).toBe(
      JSON.stringify(present),
    );
  },
);

it("keeps scoped fields, visible ids, boundaries and literal wiki keys distinct", async () => {
  const hidden = `metric:${fixture.finance}.hostile`;
  const publicModel = `template:${fixture.prefix}_shop@1/model:private_model`;
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'model', 'semantic', 'private_model', '{}'), ($2, 'dimension', 'semantic', 'revenue', '{}')",
    [publicModel, publicModel.replace("/model:", "/dimension:") + ".revenue"],
  );
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'hostile', $2, array[$2]), ($3, 'metric', 'semantic', 'a+b', $4, array[$4])",
    [hidden, fixture.finance, `metric:${fixture.sales}.a+b`, fixture.sales],
  );
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'model', 'semantic', 'private_model', array[$2]), ($3, 'dimension', 'semantic', 'revenue', array[$4])",
    [
      "model:private_model",
      fixture.sales,
      "dimension:private_model.revenue",
      fixture.finance,
    ],
  );
  const visibleKey = fixture.id.netSales.slice(
    fixture.id.netSales.lastIndexOf(".") + 1,
  );
  const body = `[[a+b]] [[aaab]] ${fixture.finance}.${visibleKey} private_model.revenue 1hostile xhostile hostilex hostile HOSTILE Hostile`;
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('definition_text', $2::text) where id = $1",
    [fixture.id.netSales, body],
  );
  const answer = await service().getMetric(caller(["sales_viewer"]), {
    name: fixture.id.netSales,
  });
  expect(answer.definition).toBe(
    `[[a+b]] another metric another metric another metric 1hostile xhostile hostilex another metric another metric another metric`,
  );
});

it("keeps every real template AQL identical for each single-dataset sales_viewer", async () => {
  const root = resolve("../..");
  const graph = z
    .object({
      nodes: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          layer: z.string(),
          label: z.string().nullable(),
          description: z.string().nullable(),
          template: z.string().nullable(),
          name: z.string(),
          attrs: z.record(z.string(), z.unknown()),
          dataset: z.string().nullable(),
          datasets: z.array(z.string()),
        }),
      ),
      edges: z.array(z.unknown()),
    })
    .parse(
      JSON.parse(
        execFileSync(
          "uv",
          [
            "run",
            "python",
            "-c",
            "import json; from pathlib import Path; from dataclasses import asdict; from metrics_book_runner.catalog.semantic import read_semantic; from metrics_book_runner.catalog.graph import downstream_datasets; g=downstream_datasets(read_semantic(Path('examples/ecommerce'))); print(json.dumps({'nodes':[asdict(n) for n in g.nodes.values()], 'edges':[asdict(e) for e in g.edges]}, default=list))",
          ],
          { cwd: root, encoding: "utf8" },
        ),
      ),
    );
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, label, description, attrs, dataset, datasets, template) select id, kind, layer, name, label, description, attrs, dataset, datasets, template from jsonb_to_recordset($1::jsonb) as n(id text, kind text, layer text, name text, label text, description text, attrs jsonb, dataset text, datasets text[], template text)",
    [JSON.stringify(graph.nodes)],
  );
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) select child_id, parent_id, level, edge_type from jsonb_to_recordset($1::jsonb) as e(child_id text, parent_id text, level text, edge_type text)",
    [JSON.stringify(graph.edges)],
  );
  const datasets = graph.nodes
    .filter((node) => node.kind === "dataset")
    .map((node) => node.name);
  expect(datasets).toHaveLength(9);
  expect(datasets).toContain("ecommerce_exchange_rates");
  const metrics = graph.nodes.filter((node) => node.kind === "metric");
  expect(metrics).toHaveLength(117);
  expect(metrics.map((node) => node.id)).toContain(
    "metric:ecommerce_operations.late_delivery_rate",
  );
  let compared = 0;
  for (const dataset of datasets) {
    writeProjectCatalog(
      fixture.project,
      {
        datasets: datasets.map((name) => ({
          name,
          tags: name === dataset ? ["domain:sales"] : ["domain:finance"],
          template: "ecommerce@1",
        })),
      },
      ["finance"],
    );
    const catalog = loadDatasetCatalog(fixture.project);
    const principal = caller(["sales_viewer"]);
    const allowed = await visibleDatasets(cerbos, catalog, principal);
    expect(allowed).toEqual([dataset]);
    const reports = createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      reports: new Map(),
      catalog,
      authorizer: cerbos,
      audit: createAuditLog(auditPool, api),
      projectRoot: fixture.project,
    });
    const service = createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      reports,
      catalog,
      pool: fixture.pool,
      authorizer: cerbos,
      audit: createAuditLog(auditPool, api),
    });
    const nodes = graph.nodes.filter(
      (node) =>
        typeof node.attrs.aql === "string" &&
        (node.kind === "metric"
          ? node.dataset === dataset
          : node.datasets.includes(dataset)),
    );
    const present = await metricText(fixture.db, [allowed, []]);
    const aql = nodes.map((node) =>
      present(String(node.attrs.aql), node.id, "aql"),
    );
    const named =
      dataset === "ecommerce_customers"
        ? await service.getMetric(principal, {
            name: "share_of_orders_with_identified_customer",
          })
        : null;
    if (named)
      expect(named.aql).toContain("fct_orders_base__orders.number_of_orders");
    await fixture.db.query("savepoint template_hidden_metrics");
    try {
      await fixture.db.query(
        "delete from catalog_node where kind = 'metric' and dataset <> all($1::text[]) and id not like 'template:%'",
        [allowed],
      );
      const absent = await metricText(fixture.db, [allowed, []]);
      for (const [index, node] of nodes.entries())
        expect(
          absent(String(node.attrs.aql), node.id, "aql"),
          `${dataset}: ${node.id}`,
        ).toBe(aql[index]);
      if (named)
        expect(
          (await service.getMetric(principal, { name: named.id })).aql,
        ).toBe(named.aql);
      compared += nodes.length;
    } finally {
      await fixture.db.query("rollback to savepoint template_hidden_metrics");
    }
  }
  console.info({
    single_dataset_viewers: datasets.length,
    template_aql_compared: compared,
  });
}, 240_000);

async function plantHiddenKey(key: string) {
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', $2, $3, array[$3])",
    [`metric:${fixture.finance}.${key}`, key, fixture.finance],
  );
}

it.each(["[", "[[a "])(
  "bounds unmatched wiki tokens %j to linear work",
  async (token) => {
    // Fail a quadratic implementation before reaching the million-character case.
    for (const size of [token === "[" ? 100_000 : 300_000, 1_048_576]) {
      const source = token
        .repeat(Math.ceil(size / token.length))
        .slice(0, size);
      await fixture.db.query(
        "update catalog_node set attrs = attrs || jsonb_build_object('definition_text', $2::text, 'aql', $2::text) where id = $1",
        [fixture.id.netSales, source],
      );
      const redact = await metricText(fixture.db, [[fixture.sales], []]);
      const small = source.slice(0, size / 4);
      for (const mode of ["prose", "aql"] as const)
        expectLinearCost(
          () => redact(small, fixture.id.netSales, mode),
          () => redact(source, fixture.id.netSales, mode),
          source.length / small.length,
        );
      const answer = await service().getMetric(caller(["sales_viewer"]), {
        name: fixture.id.netSales,
      });
      expect(answer.definition).toBe(source);
      expect(answer.aql).toBe(source);
    }
  },
);

it.each([
  [
    "// the plan's target\nsafe_divide(MODEL.channel, margin)",
    "// the plan's target\nsafe_divide(MODEL.channel, another metric)",
  ],
  [
    "// the plan's target\nMODEL.channel | where(MODEL.channel == 'margin')",
    "// the plan's target\nMODEL.channel | where(MODEL.channel == 'margin')",
  ],
  ["'http://x' + margin", "'http://x' + another metric"],
  ["// it's margin\nmargin", "// it's another metric\nanother metric"],
])(
  "redacts AQL comments without changing literals: %s",
  async (input, expected) => {
    await plantHiddenKey("margin");
    const model = fixture.id.salesModel.slice("model:".length);
    const redact = await metricText(fixture.db, [[fixture.sales], []]);
    expect(
      redact(input.replaceAll("MODEL", model), fixture.id.netSales, "aql"),
    ).toBe(expected.replaceAll("MODEL", model));
  },
);

it.each([
  "dataset:margin",
  "model:margin",
  "dimension:margin",
  "dbt_model:margin",
  "dbt_column:margin",
  "raw_table:margin",
  "raw_column:margin",
  "/model:margin",
  "/dataset:margin",
  "MODEL:MARGIN",
  "TEMPLATE/margin",
  "TEMPLATE/model:margin",
  "TEMPLATE/dataset:margin",
  "TEMPLATE/dimension:margin",
])("redacts a hidden local key in %s", async (form) => {
  await plantHiddenKey("margin");
  const input = form.replace(
    "TEMPLATE",
    fixture.id.template.slice(0, fixture.id.template.indexOf("/")),
  );
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  for (const mode of ["prose", "aql"] as const)
    expect(redact(input, fixture.id.netSales, mode)).toBe("another metric");
});

it("preserves visible models and known datasets with a hidden metric's local key", async () => {
  const model = fixture.id.salesModel.slice("model:".length);
  await plantHiddenKey(model);
  await plantHiddenKey(fixture.sales);
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  const source = `model:${model} /model:${model} dataset:${fixture.sales}`;
  for (const mode of ["prose", "aql"] as const)
    expect(redact(source, fixture.id.netSales, mode)).toBe(source);
});

it("redacts prose after apostrophes and backslashes in either mode", async () => {
  await plantHiddenKey("margin");
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  expect(redact("it's margin", fixture.id.netSales)).toBe(
    "it's another metric",
  );
  for (const mode of ["prose", "aql"] as const)
    expect(
      redact(String.raw`\margin C:\margin`, fixture.id.netSales, mode),
    ).toBe(String.raw`\another metric C:\another metric`);
});

it("does not authorize a project key through a public template namespace", async () => {
  await plantHiddenKey("revenue");
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  expect(redact("revenue [[revenue]]", fixture.id.netSales)).toBe(
    "another metric another metric",
  );
  expect(redact("revenue [[revenue]]", fixture.id.template)).toBe(
    "revenue [[revenue]]",
  );
});

it("redacts 5000 hidden and 5000 visible metrics and a megabyte with linear work", async () => {
  const seed = (first: number, last: number) =>
    fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs) select 'metric:' || dataset || '.' || key, 'metric', 'semantic', key, dataset, array[dataset], jsonb_build_object('summary', key || ' hidden_4999') from (select $1::text as dataset, 'visible_' || n::text as key from generate_series($3::int, $4::int) n union all select $2::text, 'hidden_' || n::text from generate_series($3::int, $4::int) n) n",
      [fixture.sales, fixture.finance, first, last],
    );
  const treeBlocks = async () => {
    // Keep the explain query literal and verify it is the production statement.
    const explain = `explain (analyze, buffers, format json) with diagrams as materialized (
       select membership.parent_id as model_id, array_agg(diagram.id order by diagram.id) as ids
         from catalog_node diagram
         join catalog_edge membership on membership.child_id = diagram.id and membership.edge_type = 'contains'
        where diagram.kind = 'dataset' and diagram.id like 'dataset:%'
        group by membership.parent_id
     ), listed as materialized (
       select id, kind, name, label, dataset, attrs,
              case when kind = 'dimension' then
                (select parent_id from catalog_edge where child_id = catalog_node.id and edge_type = 'contains' limit 1)
              end as model_id
         from catalog_node
        where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
          and not (kind = 'report' and id <> all($2::text[]))
          and id not like 'template:%'
          and (kind in ('metric', 'dataset', 'term') or (kind = 'dimension' and attrs @> '{"term": true}'::jsonb))
          and not (attrs @> '{"hidden": true}'::jsonb)
        order by case kind when 'metric' then 0 when 'dataset' then 1 else 2 end, name collate "C", id
        limit $3
     )
     select listed.*, coalesce(diagrams.ids, '{}'::text[]) as diagram_ids,
            coalesce((
              select array_agg(distinct metric.dataset || '.' || metric.name order by metric.dataset || '.' || metric.name)
                from catalog_edge link
                join listed metric on metric.id = case when listed.kind = 'term' then link.parent_id else link.child_id end
               where metric.kind = 'metric'
                 and ((listed.kind = 'term' and link.child_id = listed.id and link.edge_type = 'related')
                   or (listed.kind = 'dimension' and link.parent_id = listed.id and link.edge_type = 'uses'))
            ), '{}'::text[]) as related_metrics
       from listed left join diagrams on diagrams.model_id = listed.model_id
      order by case kind when 'metric' then 0 when 'dataset' then 1 else 2 end, name collate "C", id`;
    expect(
      explain.slice("explain (analyze, buffers, format json) ".length),
    ).toBe(TREE_STATEMENT);
    await fixture.db.query("analyze catalog_node, catalog_edge");
    const result = await fixture.db.query<{ "QUERY PLAN": unknown }>(explain, [
      [fixture.sales],
      [],
      TREE_LIMIT + 1,
    ]);
    const plan = z
      .array(
        z.object({
          Plan: z.object({
            "Shared Hit Blocks": z.number(),
            "Shared Read Blocks": z.number(),
          }),
        }),
      )
      .parse(result.rows[0]?.["QUERY PLAN"])[0]?.Plan;
    if (plan === undefined) throw new Error("EXPLAIN returned no tree plan");
    return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
  };
  await seed(0, 1249);
  const smallBlocks = await treeBlocks();
  const smallBuild = await bestAsyncCpuCost(() =>
    metricText(fixture.db, [[fixture.sales], []]),
  );
  await seed(1250, 4999);
  const largeBlocks = await treeBlocks();
  expect(smallBlocks).toBeGreaterThan(0);
  expect(largeBlocks / smallBlocks).toBeLessThan(8);
  const largeBuild = await bestAsyncCpuCost(() =>
    metricText(fixture.db, [[fixture.sales], []]),
  );
  expect(largeBuild / Math.max(1, smallBuild)).toBeLessThan(8);
  const redact = await metricText(fixture.db, [[fixture.sales], []]);
  const source = "hidden_4999 visible_4999 [[missing]] "
    .repeat(30_000)
    .slice(0, 1_048_576);
  const small = source.slice(0, source.length / 4);
  expectLinearCost(
    () => redact(small, fixture.id.netSales),
    () => redact(source, fixture.id.netSales),
    source.length / small.length,
  );
  const result = redact(source, fixture.id.netSales);
  expect(result).not.toContain("hidden_4999");
  expect(result).toContain("visible_4999");
  const answer = await service().catalogTree(caller(["sales_viewer"]));
  const metrics = answer.domains.flatMap((domain) => domain.metrics);
  expect(metrics).toHaveLength(TREE_LIMIT);
  expect(
    metrics.filter((metric) => metric.name.startsWith("visible_")).length,
  ).toBeGreaterThan(4900);
  expect(answer.truncated).toBe(true);
  expect(JSON.stringify(answer)).not.toContain("hidden_4999");
  const rows = (
    await fixture.db.query<TreeRow>(TREE_STATEMENT, [
      [fixture.sales],
      [],
      TREE_LIMIT + 1,
    ])
  ).rows;
  expect(rows).toHaveLength(TREE_LIMIT + 1);
  const smallRows = rows.slice(0, 1250);
  expectLinearCost(
    () => catalogTreeAnswer(smallRows, answer.catalog, redact),
    () => catalogTreeAnswer(rows, answer.catalog, redact),
    TREE_LIMIT / smallRows.length,
  );
}, 240_000);

it("uses the same prose redactor on real anfra dataset descriptions", async () => {
  const hidden = `metric:${fixture.finance}.basket`;
  await migrator.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'basket', $2, array[$2])",
    [hidden, fixture.finance],
  );
  try {
    writeProjectCatalog(fixture.project, {
      datasets: [
        {
          name: "ecommerce_sales",
          tags: ["domain:sales"],
          template: "ecommerce@1",
        },
      ],
    });
    const catalog = loadDatasetCatalog(fixture.project);
    const queries = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      engine: anfra.engine,
      authorizer: cerbos,
      catalog,
      audit: createAuditLog(auditPool, api),
      limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
      publicBaseUrl: new URL(BASE),
    });
    const answer = await queries.describeDataset(
      caller(["sales_viewer"]),
      "ecommerce_sales",
    );
    const descriptions = [
      answer.description,
      ...(answer.metrics ?? []).map((metric) => metric.description),
    ];
    expect(descriptions.join(" ")).toContain("another metric");
    expect(descriptions.join(" ")).not.toMatch(/\bbasket\b/i);
  } finally {
    await migrator.query("delete from catalog_node where id = $1", [hidden]);
  }
}, 240_000);

it("withholds a described metric's Formula section and AQL whole when either names a hidden metric", async () => {
  // Average order value's Formula is a visible metric divided by this one.
  const hidden = `metric:${fixture.finance}.number_of_orders`;
  const visible =
    "metric:ecommerce_sales.total_net_sales_before_refunds_excl_vat";
  await migrator.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'number_of_orders', $2, array[$2]), ($3, 'metric', 'semantic', 'total_net_sales_before_refunds_excl_vat', 'ecommerce_sales', array['ecommerce_sales'])",
    [hidden, fixture.finance, visible],
  );
  try {
    writeProjectCatalog(fixture.project, {
      datasets: [
        {
          name: "ecommerce_sales",
          tags: ["domain:sales"],
          template: "ecommerce@1",
        },
      ],
    });
    const queries = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      engine: anfra.engine,
      authorizer: cerbos,
      catalog: loadDatasetCatalog(fixture.project),
      audit: createAuditLog(auditPool, api),
      limiter: createRateLimiter(api, { limit: 1000, windowSeconds: 86400 }),
      publicBaseUrl: new URL(BASE),
    });
    const answer = await queries.describeDataset(
      caller(["sales_viewer"]),
      "ecommerce_sales",
    );
    const metric = answer.metrics?.find(
      (item) => item.name === "average_order_value_excl_vat",
    );
    expect(metric?.description).toContain(
      "**Definition:** What customers spend on items in one order, on average, before refunds.",
    );
    expect(metric?.description).not.toContain("**Formula:**");
    expect(metric?.description).not.toContain(
      "total_net_sales_before_refunds_excl_vat]] divided by",
    );
    expect(metric).toBeDefined();
    expect(metric?.definition).toBeUndefined();
  } finally {
    await migrator.query("delete from catalog_node where id = any($1)", [
      [hidden, visible],
    ]);
  }
}, 240_000);

it("keeps generated reading references identical when their hidden target is missing", async () => {
  const name = fixture.id.netSales.split(".").at(-1);
  const hidden = fixture.id.margin.split(".").at(-1);
  const visible = fixture.id.projectRevenue.split(".").at(-1);
  if (name === undefined || hidden === undefined || visible === undefined)
    throw new Error("Missing seeded metric key");
  writeProjectCatalog(fixture.project, {
    datasets: [fixture.sales, fixture.eu, fixture.finance].map((dataset) => ({
      name: dataset,
      tags: [dataset === fixture.finance ? "domain:finance" : "domain:sales"],
      template: "ecommerce@1",
    })),
    metrics: {
      [name]: {
        dataset: fixture.sales,
        who_may_see: "People with the sales_viewer role",
        documentation: {
          Decision: `Read [[${hidden}]] alongside it.`,
          "Use instead": `- [[${hidden}]]: what is left of sales`,
          "When it moves": `Check [[${hidden}]] first.\n- [[${hidden}]]: same way, it is made of sales`,
        },
        use_instead: [
          {
            metric: hidden,
            dataset: fixture.finance,
            label: "Margin",
            reason: "what is left of sales",
          },
          {
            metric: visible,
            dataset: fixture.sales,
            label: "Project revenue",
            reason: `made of sales, before [[${hidden}]]`,
          },
          {
            metric: visible,
            dataset: fixture.sales,
            label: "Project revenue",
            reason: "it stays",
          },
        ],
        where_it_sits: {
          parent: hidden,
          siblings: [hidden],
          children: [{ metric: hidden, sign: -1 }],
        },
        moves_with: [
          {
            metric: hidden,
            dataset: fixture.finance,
            label: "Margin",
            importance: "critical",
            direction: "same way",
            reason: `Read [[${hidden}]].`,
          },
          // One about a visible metric whose reason names the hidden one.
          {
            metric: visible,
            dataset: fixture.sales,
            label: "Project revenue",
            importance: "critical",
            direction: "same way",
            reason: `Both are made of sales, like [[${hidden}]].`,
          },
        ],
      },
    },
  });
  const catalog = service({ catalog: loadDatasetCatalog(fixture.project) });
  const principal = caller(["sales_viewer"]);
  const before = await catalog.getMetric(principal, {
    name: fixture.ask.netSales,
  });
  expect(before.who_may_see).toBe("People with the sales_viewer role");
  expect(before.documentation).toEqual({
    Decision: "Read another metric alongside it.",
  });
  expect(before.where_it_sits).toEqual({
    parent: null,
    siblings: [],
    children: [],
    incomplete: true,
  });
  expect(before.moves_with).toEqual([]);
  // Nothing tells that a line was there: no section, no entry, no reason.
  expect(before.use_instead?.map(({ reason }) => reason)).toEqual(["it stays"]);
  expect(JSON.stringify(before)).not.toContain(hidden);
  expect(JSON.stringify(before)).not.toMatch(/left of sales|made of sales/u);
  await fixture.db.query("delete from catalog_node where id = $1", [
    fixture.id.margin,
  ]);
  const after = await catalog.getMetric(principal, {
    name: fixture.ask.netSales,
  });
  expect(after).toEqual(before);
});

it("hides a dataset from viewer in the catalog once its domain is restricted, and never for a label", async () => {
  const write = (labels: string[], restricted: string[] = []) => {
    writeProjectCatalog(
      fixture.project,
      {
        datasets: [fixture.sales, fixture.finance].map((dataset) => ({
          name: dataset,
          tags: ["domain:sales", ...(dataset === fixture.sales ? labels : [])],
          template: "ecommerce@1",
        })),
      },
      restricted,
    );
  };
  const viewer = caller(["viewer"]);
  const metric = { name: fixture.ask.netSales };
  // A label changes nothing, whatever its word: viewer reads the dataset, and
  // the metric the catalog serves from it.
  for (const label of ["label:marketing", "label:restricted"]) {
    write([label]);
    expect(
      await visibleDatasets(
        cerbos,
        loadDatasetCatalog(fixture.project),
        viewer,
      ),
      label,
    ).toContain(fixture.sales);
    const open = service({ catalog: loadDatasetCatalog(fixture.project) });
    expect((await open.getMetric(viewer, metric)).name, label).toBeDefined();
  }
  // The project declares the sales domain restricted: the dataset, and the
  // metric the catalog serves from it, drop out for viewer.
  write(["label:open"], ["sales"]);
  const catalog = loadDatasetCatalog(fixture.project);
  expect(await visibleDatasets(cerbos, catalog, viewer)).not.toContain(
    fixture.sales,
  );
  const outcome = await settle(service({ catalog }).getMetric(viewer, metric));
  expect(outcome.refusal).toBeDefined();
  // Another domain's viewer is closed out too; the domain's own viewer is not.
  expect(
    await visibleDatasets(cerbos, catalog, caller(["finance_viewer"])),
  ).not.toContain(fixture.sales);
  expect(
    await visibleDatasets(cerbos, catalog, caller(["sales_viewer"])),
  ).toContain(fixture.sales);
});

describe("what a drawing is told of its metrics", () => {
  const ids = () => ({
    sales: fixture.id.netSales.slice("metric:".length),
    finance: fixture.id.margin.slice("metric:".length),
  });
  const FIELDS = ["format", "label", "short_name", "tags", "text"];
  const REQUIRED = ["format", "label", "tags", "text"];

  it("holds only the metrics the caller may query and the block names, never a definition, with exactly the fields a drawing may read", async () => {
    const { sales, finance } = ids();
    const asked = [sales, finance];
    const seen = await service().drawnMetrics(caller(["sales_viewer"]), asked);
    expect(Object.keys(seen)).toEqual([sales]);
    const other = await service().drawnMetrics(
      caller(["finance_viewer"]),
      asked,
    );
    expect(Object.keys(other)).toEqual([finance]);
    // A name that is no metric names nothing; one not asked for is not there.
    const guessed = await service().drawnMetrics(caller(["sales_viewer"]), [
      `${fixture.sales}.not_a_metric`,
    ]);
    expect(guessed).toEqual({});
    for (const answer of [seen, other])
      for (const item of Object.values(answer)) {
        const keys = Object.keys(item);
        for (const key of REQUIRED) expect(keys).toContain(key);
        for (const key of keys) expect(FIELDS).toContain(key);
        // Only the tags that say what kind of number it is.
        for (const tag of item.tags)
          expect(tag).toMatch(/^(?:direction|unit|rollup):/u);
      }
    const text = JSON.stringify([seen, other]);
    for (const withheld of ["aql", "formula", "policy_tags", "owner:"])
      expect(text).not.toContain(withheld);
  });

  it("leaves out a metric that a policy tag masks, and tells a reader who may unmask it", async () => {
    const { sales } = ids();
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array('pii')) where id = $1",
      [fixture.id.netSales],
    );
    try {
      expect(
        await service().drawnMetrics(caller(["sales_viewer"]), [sales]),
      ).toEqual({});
      expect(
        Object.keys(
          await service().drawnMetrics(caller(["sales_viewer", "pii_reader"]), [
            sales,
          ]),
        ),
      ).toEqual([sales]);
    } finally {
      await fixture.db.query(
        "update catalog_node set attrs = attrs - 'policy_tags' where id = $1",
        [fixture.id.netSales],
      );
    }
  });

  it("still describes a metric whose column the catalog locks by lineage, as the catalog does", async () => {
    // Only a column node carries a lineage lock; its numbers stay refused by
    // the query service. A name and a first sentence are no number.
    const { sales } = ids();
    const reader = caller(["sales_viewer"]);
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('policy_tags_lineage_untagged', jsonb_build_object('tag', 'pii')) where id = $1",
      [fixture.id.netSales],
    );
    try {
      expect(
        Object.keys(await service().drawnMetrics(reader, [sales])),
      ).toEqual([sales]);
    } finally {
      await fixture.db.query(
        "update catalog_node set attrs = attrs - 'policy_tags_lineage_untagged' where id = $1",
        [fixture.id.netSales],
      );
    }
  });

  it("describes nothing of a dataset with row rules, whoever may query it", async () => {
    const { sales } = ids();
    const eu = fixture.id.euSales.slice("metric:".length);
    const reader = caller(["sales_viewer"]);
    // The reader may query both; only the ordinary one is described.
    expect(
      Object.keys(await service().drawnMetrics(reader, [sales, eu])).sort(),
    ).toEqual([eu, sales].sort());
    await fixture.db.query(
      "update catalog_node set attrs = attrs || '{\"row_scoped\":true}'::jsonb where id = $1",
      [fixture.id.euDataset],
    );
    try {
      expect(
        Object.keys(await service().drawnMetrics(reader, [sales, eu])),
      ).toEqual([sales]);
      // Not even an administrator is told of it: the rules decide the rows.
      expect(
        Object.keys(await service().drawnMetrics(caller(["admin"]), [eu])),
      ).toEqual([]);
    } finally {
      await fixture.db.query(
        "update catalog_node set attrs = attrs - 'row_scoped' where id = $1",
        [fixture.id.euDataset],
      );
    }
  });

  it("leaves out a metric that also reads a dataset the caller may not query", async () => {
    const { sales } = ids();
    await fixture.db.query(
      "update catalog_node set datasets = array[$2::text, $3::text] where id = $1",
      [fixture.id.netSales, fixture.sales, fixture.finance],
    );
    try {
      expect(
        await service().drawnMetrics(caller(["sales_viewer"]), [sales]),
      ).toEqual({});
      expect(
        Object.keys(
          await service().drawnMetrics(
            caller(["sales_viewer", "finance_viewer"]),
            [sales],
          ),
        ),
      ).toEqual([sales]);
    } finally {
      await fixture.db.query(
        "update catalog_node set datasets = array[$2::text] where id = $1",
        [fixture.id.netSales, fixture.sales],
      );
    }
  });

  it("answers nothing for no names", async () => {
    expect(await service().drawnMetrics(caller(["sales_viewer"]), [])).toEqual(
      {},
    );
  });
});
