import { DEFAULT_UI } from "./ui.js";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Report } from "../access/report-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";
import { TREE_LIMIT, TREE_STATEMENT } from "./catalog-tree.js";
import { createReportService } from "./reports.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const cerbos = createAuthorizer(cerbosUrl());
const principals: string[] = [];
let fixture: Fixture;

// semantic_rules gives every metric exactly one domain: and one tier: tag.
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  const { db, id } = fixture;
  for (const [metric, domain] of [
    [id.netSales, "sales"],
    [id.projectRevenue, "sales"],
    [id.euSales, "sales"],
    [id.margin, "finance"],
  ] as const)
    await db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('tags', array['domain:' || $2, 'tier:driver']) where id = $1",
      [metric, domain],
    );
});
afterEach(() => fixture.remove());
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end()]);
});

const tree = (roles: string[], authorizer = cerbos) => {
  const principal = person(roles, "catalog-tree-security-");
  principals.push(principal.id);
  const reports = createReportService({
    ui: DEFAULT_UI,
    pool: fixture.pool,
    reports: new Map<string, Report>(),
    catalog: fixture.datasetCatalog,
    authorizer,
    audit: createAuditLog(auditPool, accessPool),
    projectRoot: process.cwd(),
  });
  const service = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, accessPool),
    reports,
  });
  return { principal, answer: service.catalogTree(principal) };
};

/** The fixture's own nodes in a tree: other test files' standalone terms are visible to everyone. */
const own = async (roles: string[]) => {
  const answer = await tree(roles).answer;
  const mine = <T extends { id: string }>(nodes: T[]) =>
    nodes.filter((node) => node.id.includes(fixture.prefix));
  return {
    domains: answer.domains.map(({ name, metrics }) => ({
      name,
      metrics: metrics.map((metric) => metric.name),
    })),
    datasets: mine(answer.datasets).map((dataset) => dataset.name),
    terms: mine(answer.terms).map((term) => term.name),
    text: JSON.stringify(answer),
  };
};

it("omits a whole equation with a hidden child and never names hidden roots", async () => {
  const parent = `${fixture.prefix}_net_sales`;
  const child = `${fixture.prefix}_margin`;
  const edge = {
    operator: "sum",
    children: [
      { metric: `${fixture.prefix}_revenue`, sign: 1 },
      { metric: child, sign: -1 },
    ],
  };
  await fixture.db.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
    [fixture.id.netSales, JSON.stringify({ tree_root: 0, tree: [edge] })],
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"tree_root\":1}'::jsonb where id = $1",
    [fixture.id.margin],
  );
  const sales = await tree(["sales_viewer"]).answer;
  expect(sales).toMatchObject({ bridge: null });
  expect(JSON.stringify(sales)).not.toContain(child);
  const admin = await tree(["admin"]).answer;
  expect(admin).toMatchObject({
    bridge: { roots: [parent, child], edges: [{ parent, ...edge }] },
  });
  const finance = await tree(["finance_viewer"]).answer;
  expect(finance).toMatchObject({ bridge: null });
  expect(JSON.stringify(finance)).not.toContain(parent);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\":true}'::jsonb where id = $1",
    [fixture.id.margin],
  );
  const hidden = await tree(["admin"]).answer;
  expect(hidden).toMatchObject({ bridge: null });
  expect(JSON.stringify(hidden)).not.toContain(child);
});

it("gives a caller who may see one domain only that domain's nodes", async () => {
  const p = fixture.prefix;
  const sales = await own(["sales_viewer"]);
  expect(sales.domains).toEqual([
    {
      name: "sales",
      metrics: [`${p}_eu_sales`, `${p}_net_sales`, `${p}_revenue`],
    },
  ]);
  expect(sales.datasets).toEqual([fixture.eu, fixture.sales]);
  expect(sales.terms).toEqual([`${p}_cohort`, "channel"]);
  for (const hidden of [fixture.finance, "margin", "private_term", "lib"])
    expect(sales.text).not.toContain(hidden);
  const finance = await own(["finance_viewer"]);
  expect(finance.domains).toEqual([
    { name: "finance", metrics: [`${p}_margin`] },
  ]);
  expect(finance.datasets).toEqual([fixture.finance]);
  for (const hidden of [fixture.sales, fixture.eu, "net_sales", "channel"])
    expect(finance.text).not.toContain(hidden);
  expect((await own([])).domains).toEqual([]);
});

it("leaves out a metric whose own dataset is hidden, however many datasets reach it", async () => {
  await fixture.db.query(
    "update catalog_node set datasets = datasets || $2::text[] where id = $1",
    [fixture.id.margin, [fixture.sales, fixture.eu]],
  );
  expect((await own(["sales_viewer"])).text).not.toContain("margin");
});

it("lists a visible metric with malformed tags under no domain, never failing or hiding it", async () => {
  const p = fixture.prefix;
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('tags', $2::jsonb) where id = $1",
    [fixture.id.netSales, "[]"],
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('tags', $2::jsonb) where id = $1",
    [fixture.id.euSales, '["domain:sales", "domain:eu", "tier:gold"]'],
  );
  const { principal, answer } = tree(["sales_viewer"]);
  const metrics = (await answer).domains.map(({ name, metrics }) => ({
    name,
    metrics: metrics.map(({ name, tier }) => ({ name, tier })),
  }));
  expect(metrics).toEqual([
    { name: "sales", metrics: [{ name: `${p}_revenue`, tier: "driver" }] },
    {
      name: null,
      metrics: [
        { name: `${p}_eu_sales`, tier: "gold" },
        { name: `${p}_net_sales`, tier: null },
      ],
    },
  ]);
  const { rows } = await migrator.query(
    "select decision, resource_id from audit_event where principal_id = $1",
    [principal.id],
  );
  expect(rows).toEqual([{ decision: "allow", resource_id: "tree" }]);
});

it("gives an admin, unlike the viewers above, every domain", async () => {
  const admin = await own(["admin"]);
  expect(admin.domains.map((domain) => domain.name)).toEqual([
    "finance",
    "sales",
  ]);
});

it("includes term list and rail facts in the tree's one audited read", async () => {
  const { db, id, prefix } = fixture;
  const path = `terms/templates/ecommerce/${prefix}_cohort.md`;
  await db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('path', $2::text) where id = $1",
    [id.term, path],
  );
  await db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'contains')",
    [id.salesDataset, id.salesModel],
  );
  await db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('summary', description) where id = any($1::text[])",
    [[id.term, id.channel]],
  );
  const { principal, answer } = tree(["sales_viewer"]);
  const result = await answer;
  expect(result.terms.find((term) => term.id === id.channel)).toMatchObject({
    kind: "dimension",
    aliases: [`${prefix} sales channel`],
    type: "string",
    summary: "Where the order was placed.",
    defined_in: `${prefix}_sales_m.channel`,
    model: { id: id.salesModel, name: `${prefix}_sales_m` },
    diagrams: [{ id: id.salesDataset, name: fixture.sales }],
  });
  expect(result.terms.find((term) => term.id === id.term)).toMatchObject({
    kind: "term",
    defined_in: path,
    model: null,
    diagrams: [],
  });
  const { rows } = await migrator.query(
    "select decision, resource_id from audit_event where principal_id = $1",
    [principal.id],
  );
  expect(rows).toEqual([{ decision: "allow", resource_id: "tree" }]);
});

it("never exposes a hidden term's metadata or hidden diagrams and redacts hidden metric keys", async () => {
  const { db, id } = fixture;
  const marker = `${fixture.prefix}_private_metadata`;
  await db.query(
    "update catalog_node set description = $2, attrs = attrs || $3::jsonb where id = $1",
    [
      id.customerKey,
      marker,
      JSON.stringify({
        term: true,
        hidden: true,
        aliases: [marker],
        type: marker,
        path: marker,
      }),
    ],
  );
  await db.query(
    "update catalog_node set description = $2, attrs = attrs || $3::jsonb where id = $1",
    [
      id.restrictedTerm,
      marker,
      JSON.stringify({ aliases: [marker], type: marker, path: marker }),
    ],
  );
  await db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'contains')",
    [id.financeDataset, id.salesModel],
  );
  await db.query(
    "update catalog_node set description = $2, attrs = attrs || jsonb_build_object('summary', $2::text) where id = $1",
    [
      id.term,
      `Visible [[${fixture.prefix}_net_sales]], hidden [[${fixture.prefix}_margin]].`,
    ],
  );
  const answer = await tree(["sales_viewer"]).answer;
  expect(answer.terms.find((term) => term.id === id.term)?.summary).toBe(
    `Visible [[${fixture.prefix}_net_sales]], hidden another metric.`,
  );
  expect(JSON.stringify(answer)).not.toContain(marker);
  expect(answer.terms.find((term) => term.id === id.channel)?.diagrams).toEqual(
    [],
  );
});

it("lists a long term without resolving it through the detail route", async () => {
  const name = `${fixture.prefix}_${"x".repeat(227)}`;
  await fixture.db.query(
    "insert into catalog_node (id, kind, layer, name, description, attrs, datasets) values ($1, 'term', 'semantic', $2, 'A long term.', $3::jsonb, '{}')",
    [
      `term:${name}`,
      name,
      JSON.stringify({ path: "terms/long_term.md", summary: "A long term." }),
    ],
  );
  const answer = await tree(["sales_viewer"]).answer;
  expect(answer.terms.find((term) => term.name === name)).toMatchObject({
    summary: "A long term.",
    defined_in: "terms/long_term.md",
  });
  expect(answer.terms.some((term) => term.id === fixture.id.term)).toBe(true);
});

it("redacts hidden metric keys in tree term aliases", async () => {
  const hidden = `${fixture.prefix}_margin`;
  const visible = `${fixture.prefix}_net_sales`;
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('aliases', $2::jsonb) where id = any($1::text[])",
    [
      [fixture.id.term, fixture.id.channel],
      JSON.stringify([`Hidden ${hidden}`, `Visible ${visible}`]),
    ],
  );
  const answer = await tree(["sales_viewer"]).answer;
  for (const id of [fixture.id.term, fixture.id.channel])
    expect(answer.terms.find((term) => term.id === id)?.aliases).toEqual([
      "Hidden another metric",
      `Visible ${visible}`,
    ]);
});

it("bounds the count and length of tree term aliases after redaction", async () => {
  const aliases = Array.from(
    { length: 30 },
    (_, index) =>
      `${String(index)} ${"x".repeat(115)} ${fixture.prefix}_margin`,
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('aliases', $2::jsonb) where id = $1",
    [fixture.id.term, JSON.stringify(aliases)],
  );
  const answer = await tree(["sales_viewer"]).answer;
  expect(
    answer.terms.find((term) => term.id === fixture.id.term)?.aliases,
  ).toEqual(
    aliases
      .slice(0, 16)
      .map((alias) =>
        alias
          .replace(`${fixture.prefix}_margin`, "another metric")
          .slice(0, 120),
      ),
  );
});

it("writes one audit row per request, and refuses with 503 and a deny row when Cerbos is down", async () => {
  const allowed = tree(["sales_viewer"]);
  await allowed.answer;
  const down = tree(["admin"], createAuthorizer(new URL("http://127.0.0.1:9")));
  await expect(down.answer).rejects.toMatchObject({ status: 503 });
  const { rows } = await migrator.query<{ principal_id: string }>(
    "select principal_id, decision, resource_id, action from audit_event where principal_id = any($1::text[]) order by id",
    [[allowed.principal.id, down.principal.id]],
  );
  expect(rows).toEqual([
    {
      principal_id: allowed.principal.id,
      decision: "allow",
      resource_id: "tree",
      action: "describe",
    },
    {
      principal_id: down.principal.id,
      decision: "deny",
      resource_id: "tree",
      action: "describe",
    },
  ]);
});

it("collects only dataset siblings as diagram candidates", async () => {
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'contains')",
    [fixture.id.salesDataset, fixture.id.salesModel],
  );
  const { rows } = await fixture.db.query<{
    id: string;
    diagram_ids: string[];
  }>(TREE_STATEMENT, [[fixture.sales, fixture.eu], [], TREE_LIMIT + 1]);
  expect(
    rows.find((row) => row.id === fixture.id.channel)?.diagram_ids,
  ).toEqual([fixture.id.salesDataset]);
});

it("serves 4900 term fields within the statement deadline with bounded summaries", async () => {
  const model = fixture.id.salesModel.replace(/^model:/, "");
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs, datasets)
    select 'dimension:' || $1 || '.field_' || n, 'dimension', 'semantic', 'field_' || n, $4,
           jsonb_build_object('term', true, 'summary', $5::text), array[$2::text]
    from generate_series(1, $3::int) n`,
    [
      model,
      fixture.sales,
      4900,
      "Full description. " + "x".repeat(2400),
      "Brief summary.",
    ],
  );
  await fixture.db.query(
    `insert into catalog_edge (child_id, parent_id, level, edge_type)
    select 'dimension:' || $1 || '.field_' || n, $2, 'column', 'contains'
    from generate_series(1, $3::int) n`,
    [model, fixture.id.salesModel, 4900],
  );
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'contains')",
    [fixture.id.salesDataset, fixture.id.salesModel],
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('summary', $2::text) where id = $1",
    [fixture.id.channel, "z".repeat(3000)],
  );
  await fixture.db.query("set local statement_timeout = 5000");
  const answer = await tree(["sales_viewer"]).answer;
  const fields = answer.terms.filter((term) => term.name.startsWith("field_"));
  expect(fields).toHaveLength(4900);
  expect(
    answer.terms.find((term) => term.id === fixture.id.channel)?.summary,
  ).toBe("z".repeat(240));
  expect(fields.every((term) => term.summary === "Brief summary.")).toBe(true);
  expect(JSON.stringify(answer).length).toBeLessThan(4_000_000);
  expect(JSON.stringify(answer)).not.toContain("Full description.");
});

it(`lists the first ${String(TREE_LIMIT)} nodes and says it cut the rest, never an error`, async () => {
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
     select 'metric:' || $1 || '.m' || n, 'metric', 'semantic', $2 || n,
            '{"tags": ["domain:sales", "tier:diagnostic"]}', $1, array[$1]
       from generate_series(1, $3::int) n`,
    [fixture.sales, `${fixture.prefix}_bulk_`, TREE_LIMIT],
  );
  const answer = await tree(["sales_viewer"]).answer;
  const count =
    answer.domains.flatMap((domain) => domain.metrics).length +
    answer.datasets.length +
    answer.terms.length;
  expect({ count, truncated: answer.truncated }).toEqual({
    count: TREE_LIMIT,
    truncated: true,
  });
});

const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => accessPool.end());

it("carries reading metadata and redacts hidden metric references in aliases and summaries", async () => {
  const hidden = `${fixture.prefix}_margin`;
  await fixture.db.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
    [
      fixture.id.netSales,
      JSON.stringify({
        tags: [
          "domain:sales",
          "tier:north_star",
          "importance:critical",
          "owner:commercial",
        ],
        aliases: [`Turnover ${hidden}`],
        summary: `Sales compared with ${hidden}.`,
      }),
    ],
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
    [fixture.id.term, JSON.stringify({ group: "customers" })],
  );
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $3, 'column', 'related'), ($3, $2, 'column', 'uses')",
    [fixture.id.term, fixture.id.channel, fixture.id.margin],
  );
  const answer = await tree(["sales_viewer"]).answer;
  for (const id of [fixture.id.term, fixture.id.channel])
    expect(
      answer.terms.find((term) => term.id === id)?.related_metrics,
    ).toEqual([`${fixture.sales}.${fixture.prefix}_net_sales`]);
  const metric = answer.domains
    .flatMap((domain) => domain.metrics)
    .find((metric) => metric.name === `${fixture.prefix}_net_sales`);
  expect(metric).toMatchObject({
    tags: [
      "domain:sales",
      "tier:north_star",
      "importance:critical",
      "owner:commercial",
    ],
    aliases: ["Turnover another metric"],
    summary: "Sales compared with another metric.",
  });
  expect(
    answer.terms.find((term) => term.id === fixture.id.term),
  ).toHaveProperty("group", "customers");
  expect(JSON.stringify(answer)).not.toContain(hidden);
});

it("gives a catalog folder to terms alone, never a dimension's own section", async () => {
  await fixture.db.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = any($1::text[])",
    [
      [fixture.id.term, fixture.id.channel],
      JSON.stringify({ group: "Cut at 12 percent." }),
    ],
  );
  const { terms } = await tree(["sales_viewer"]).answer;
  const groupOf = (id: string) => terms.find((term) => term.id === id)?.group;
  expect(groupOf(fixture.id.term)).toBe("Cut at 12 percent.");
  expect(groupOf(fixture.id.channel)).toBeNull();
});

it("qualifies related metric names from different visible datasets", async () => {
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'related')",
    [fixture.id.term, fixture.id.euSales],
  );
  const answer = await tree(["sales_viewer"]).answer;
  expect(
    answer.terms.find((term) => term.id === fixture.id.term)?.related_metrics,
  ).toEqual([
    `${fixture.eu}.${fixture.prefix}_eu_sales`,
    `${fixture.sales}.${fixture.prefix}_net_sales`,
  ]);
});
