import { DEFAULT_UI } from "./ui.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Report } from "../access/report-catalog.js";
import { createReportService } from "./reports.js";
import pg from "pg";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allowing,
  type Fixture,
  person,
  seedCatalog,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  type LineageAnswer,
  type LineageGroup,
  type LineageNode,
  lineageAnswer,
} from "./catalog-shapes.js";
import { createCatalogService } from "./catalog.js";
import { collapse } from "./lineage.js";
import { ServiceError } from "./query.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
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
    audit: createAuditLog(auditPool, accessPool),
    projectRoot: process.cwd(),
  });
}

let fixture: Fixture;

// A seed for each test, rolled back at its end: test files that drop or
// lock the catalog tables then wait for a moment, not for a file.
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  await fixture.db.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end()]);
});

const trace = (
  datasets: string[],
  input: {
    node: string;
    direction?: string;
    level?: string;
    depth?: number;
    expanded?: boolean;
    include_metrics?: boolean;
    compare?: string;
    up_depth?: number;
    down_depth?: number;
  },
) => {
  const principal = person(["viewer"], "lineage-test-");
  principals.push(principal.id);
  return createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    reports: reportsFor(),
    pool: fixture.pool,
    authorizer: allowing(...datasets),
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, accessPool),
  }).traceLineage(principal, {
    direction: "up",
    level: "column",
    ...input,
  });
};
const all = () => [fixture.sales, fixture.eu, fixture.finance];
const refusal = async (call: Promise<unknown>) => {
  const error: unknown = await call.then(
    () => {
      throw new Error("answered, not refused");
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ServiceError);
  return error as ServiceError;
};
const entries = (answer: LineageAnswer) => ({
  groups: answer.nodes.filter(
    (entry): entry is LineageGroup => entry.kind === "group",
  ),
  nodes: answer.nodes.filter(
    (entry): entry is LineageNode => entry.kind === "node",
  ),
});

describe("depth, direction and level", () => {
  it.each([11, 0, -1, 1.5, Number.NaN, Infinity])(
    "refuses a depth of %j as invalid_depth",
    async (depth) => {
      const error = await refusal(
        trace(all(), { node: fixture.id.netSales, depth }),
      );
      expect(error).toMatchObject({
        status: 400,
        code: "invalid_depth",
        field: "depth",
      });
      expect(error.rule).toContain("1 to 10");
      expect(error.suggestion).not.toBeNull();
    },
  );

  it("refuses depth 11 whether or not the node exists", async () => {
    const hidden = await refusal(
      trace([fixture.sales], { node: fixture.id.margin, depth: 11 }),
    );
    const missing = await refusal(
      trace([fixture.sales], { node: "metric:nothing.nothing", depth: 11 }),
    );
    expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing));
  });

  it("walks 10 steps and defaults to 3", async () => {
    const ten = await trace(all(), {
      node: fixture.id.netSales,
      depth: 10,
    });
    expect(ten.depth).toBe(10);
    const shallow = await trace(all(), { node: fixture.id.netSales });
    expect(shallow.depth).toBe(3);
    const reached = entries(shallow).groups.flatMap((group) => group.members);
    const depths = [...entries(shallow).nodes, ...reached].map(
      (node) => node.depth,
    );
    expect(Math.max(...depths)).toBe(3);
  });

  it("refuses a direction and a level it does not know", async () => {
    expect(
      await refusal(
        trace(all(), { node: fixture.id.netSales, direction: "sideways" }),
      ),
    ).toMatchObject({ code: "invalid_direction", field: "direction" });
    expect(
      await refusal(trace(all(), { node: fixture.id.netSales, level: "row" })),
    ).toMatchObject({ code: "invalid_level", field: "level" });
  });
});

describe("trace_lineage", () => {
  it("refuses expanded direction bounds outside zero to ten", async () => {
    for (const field of ["up_depth", "down_depth"])
      for (const value of [-1, 11, 1.5]) {
        const error = await refusal(
          trace(all(), {
            node: fixture.id.stg,
            expanded: true,
            [field]: value,
          }),
        );
        expect(error).toMatchObject({ code: "invalid_depth", field });
      }
  });
  it.each([false, true])(
    "returns the sentence of a real dbt description without its heading, expanded=%s",
    async (expanded) => {
      const source = z
        .object({
          models: z.array(
            z.object({ name: z.string(), description: z.string() }),
          ),
        })
        .parse(
          parse(
            readFileSync(
              new URL(
                "../../../../templates/ecommerce/transform/models/base_packages/orders_base/marts/marts.yml",
                import.meta.url,
              ),
              "utf8",
            ),
          ),
        );
      const model = source.models.find(
        (model) => model.name === "fct_orders_base__order_lines",
      );
      if (model === undefined)
        throw new Error("The dbt example must contain order lines");
      expect(model.description).toContain("### Description");
      await fixture.db.query(
        "update catalog_node set description = $2 where id = $1",
        [fixture.id.stg, model.description],
      );
      const answer = await trace(all(), {
        node: fixture.id.stg,
        level: "table",
        depth: 1,
        expanded,
      });
      const node = answer.nodes.find((node) => node.id === fixture.id.stg);
      expect(node?.kind === "node" ? node.description : undefined).toBe(
        "One row per order line: every item a customer ordered, online and in store, with the amounts the sales and return metrics add up.",
      );
    },
  );

  it("keeps an unrequested direction out of the cap", async () => {
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) select $1 || n::text, 'dbt_model', 'mart', 'down_' || n::text, $2::text[] from generate_series(1, 100) n",
      [`dbt_model:${fixture.prefix}_down_`, all()],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) select id, $2, 'table', 'depends_on' from catalog_node where id like $1",
      [`dbt_model:${fixture.prefix}_down_%`, fixture.id.stg],
    );
    const answer = await trace(all(), {
      node: fixture.id.stg,
      direction: "both",
      level: "table",
      depth: 5,
      up_depth: 1,
      down_depth: 0,
      expanded: true,
    });
    expect(answer.nodes.map((node) => node.id).sort()).toEqual(
      [fixture.id.stg, fixture.id.table].sort(),
    );
    expect(answer.truncated).toBe(false);
  });

  it("bounds one view of 5000 nodes and 20000 edges within the 5 second deadline", async () => {
    const prefix = `dbt_model:${fixture.prefix}_large_`;
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) select $1 || n::text, 'dbt_model', 'staging', 'large_' || n::text, $2::text[] from generate_series(0, 4999) n",
      [prefix, all()],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) select $1 || n::text, $1 || ((n + hop) % 5000)::text, 'table', 'depends_on' from generate_series(0, 4999) n cross join unnest(array[1,5,25,125]) hop",
      [prefix],
    );
    // Statistics from another file's rows put the plan on nested loops, 160 ms
    // to past the deadline, where a catalog in use has its own statistics.
    await fixture.db.query("analyze catalog_node, catalog_edge");
    await fixture.db.query("set local statement_timeout = '5s'");
    const answer = await trace(all(), {
      node: `${prefix}0`,
      direction: "both",
      level: "table",
      depth: 10,
      expanded: true,
    });
    expect((await fixture.db.query("show statement_timeout")).rows).toEqual([
      { statement_timeout: "5s" },
    ]);
    expect(answer.nodes).toHaveLength(80);
    expect(answer.truncated).toBe(true);
  });

  it("answers a root-only walk with the same root and without reading the whole graph", async () => {
    const statements: string[] = [];
    const counting: typeof fixture.pool = {
      connect: async () => {
        const client = await fixture.pool.connect();
        return {
          query: (text, values) => {
            statements.push(text);
            return client.query(text, values);
          },
          release: (error) => {
            client.release(error);
          },
        };
      },
    };
    const principal = person(["viewer"], "lineage-test-");
    principals.push(principal.id);
    const service = (pool: typeof fixture.pool) =>
      createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        reports: reportsFor(),
        pool,
        authorizer: allowing(...all()),
        catalog: fixture.datasetCatalog,
        audit: createAuditLog(auditPool, accessPool),
      });
    const ask = (pool: typeof fixture.pool, up: number, down: number) =>
      service(pool).traceLineage(principal, {
        node: fixture.id.martSales,
        direction: up > 0 && down > 0 ? "both" : up > 0 ? "up" : "down",
        level: "table",
        depth: Math.max(1, up, down),
        up_depth: up,
        down_depth: down,
        expanded: true,
        include_metrics: false,
      });
    const graph = await ask(fixture.pool, 1, 1);
    const root = await ask(counting, 0, 0);
    expect(root.root).toEqual(graph.root);
    expect(root.nodes.map((node) => node.id)).toEqual([fixture.id.martSales]);
    expect(root.edges).toEqual([]);
    expect(
      statements.filter((text) => text.includes("with recursive authorized")),
    ).toEqual([]);
    statements.length = 0;
    await ask(counting, 1, 0);
    expect(
      statements.filter((text) => text.includes("with recursive authorized")),
    ).toHaveLength(1);
  });

  it("returns one expanded subgraph with internal edges and direct metric attachments", async () => {
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'pass_through'), ($3, $4, 'table', 'depends_on')",
      [
        fixture.id.martSalesNet,
        fixture.id.martFinanceNet,
        fixture.id.martSales,
        fixture.id.martFinance,
      ],
    );
    const answer = await trace(all(), {
      node: fixture.id.martSales,
      direction: "both",
      level: "table",
      depth: 3,
      expanded: true,
      include_metrics: true,
    });
    expect(answer.nodes.every((node) => node.kind === "node")).toBe(true);
    expect(
      answer.nodes.filter((node) => node.id === fixture.id.netSales),
    ).toHaveLength(1);
    expect(answer.edges).toContainEqual({
      parent_id: fixture.id.martSales,
      child_id: fixture.id.netSales,
      level: "table",
      edge_type: "uses",
    });
    expect(answer.edges).not.toContainEqual(
      expect.objectContaining({
        parent_id: fixture.id.salesModel,
        child_id: fixture.id.netSales,
      }),
    );
    expect(answer.edges).not.toContainEqual(
      expect.objectContaining({
        parent_id: fixture.id.martFinance,
        child_id: fixture.id.netSales,
      }),
    );
    expect(
      answer.nodes.find((node) => node.id === fixture.id.netSales),
    ).toMatchObject({ dataset: fixture.sales });
    const mart = answer.nodes.find((node) => node.id === fixture.id.martSales);
    expect(
      mart?.kind === "node"
        ? mart.datasets?.map((dataset) => dataset.name)
        : undefined,
    ).toContain(fixture.sales);
  });

  it.each([
    { level: "table", expanded: false },
    { level: "table", expanded: true },
    { level: "column", expanded: true },
  ])(
    "keeps the direct governed metric inputs in $level lineage when expanded=$expanded",
    async (view) => {
      const composite = `metric:${fixture.sales}.${fixture.prefix}_composite`;
      await fixture.db.query(
        "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'composite', $2, $3::text[])",
        [composite, fixture.sales, all()],
      );
      await fixture.db.query(
        "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'uses'), ($1, $3, 'column', 'uses'), ($3, $4, 'column', 'uses')",
        [composite, fixture.id.netSales, fixture.id.margin, fixture.id.euSales],
      );

      const input = { ...view, node: composite, depth: 2 };
      const answer = await trace(all(), input);
      expect(answer.nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: fixture.id.netSales,
            dataset: fixture.sales,
            depth: 1,
          }),
          expect.objectContaining({
            id: fixture.id.margin,
            dataset: fixture.finance,
            depth: 1,
          }),
          expect.objectContaining({
            id: fixture.id.euSales,
            dataset: fixture.eu,
            depth: 2,
          }),
        ]),
      );
      const direct = (edges: typeof answer.edges) =>
        edges.filter((edge) => edge.child_id === composite);
      expect(direct(answer.edges)).toEqual(
        expect.arrayContaining(
          [fixture.id.netSales, fixture.id.margin].map((parent_id) => ({
            parent_id,
            child_id: composite,
            level: view.level,
            edge_type: "uses",
          })),
        ),
      );
      expect(direct(answer.edges)).toHaveLength(2);

      const limited = await trace([fixture.sales, fixture.eu], input);
      expect(direct(limited.edges)).toEqual([
        {
          parent_id: fixture.id.netSales,
          child_id: composite,
          level: view.level,
          edge_type: "uses",
        },
      ]);
      expect(limited.nodes.map((node) => node.id)).not.toContain(
        fixture.id.margin,
      );
      expect(limited.nodes.map((node) => node.id)).not.toContain(
        fixture.id.euSales,
      );
      expect(JSON.stringify(limited)).not.toContain(fixture.finance);
      expect(limited.hidden_count).toBe(1);
    },
  );

  it("starts an expanded model column view at its fields with their real edges", async () => {
    const answer = await trace(all(), {
      node: fixture.id.stg,
      level: "column",
      direction: "both",
      depth: 1,
      expanded: true,
    });
    expect(answer.nodes.map((node) => node.id)).toContain(fixture.id.stgNet);
    expect(answer.edges).toContainEqual(
      expect.objectContaining({
        child_id: fixture.id.stgNet,
        parent_id: fixture.id.net,
      }),
    );
  });

  it("caps a rendered subgraph by nodes and discloses the 10-hop comparison bound", async () => {
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) select $1 || n::text, 'dbt_model', 'staging', 'model_' || n::text, $2::text[] from generate_series(1, 90) n",
      [`dbt_model:${fixture.prefix}_wide_`, all()],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) select id, $2, 'table', 'depends_on' from catalog_node where id like $1",
      [`dbt_model:${fixture.prefix}_wide_%`, fixture.id.stg],
    );
    const wide = await trace(all(), {
      node: fixture.id.stg,
      direction: "both",
      level: "table",
      depth: 1,
      expanded: true,
    });
    expect(wide.nodes).toHaveLength(80);
    expect(wide.truncated).toBe(true);
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) select $1 || n::text, $1 || (n + 1)::text, 'table', 'depends_on' from generate_series(1, 12) n",
      [`dbt_model:${fixture.prefix}_wide_`],
    );
    const bounded = await trace(all(), {
      node: `dbt_model:${fixture.prefix}_wide_1`,
      direction: "up",
      level: "table",
      depth: 1,
      expanded: true,
      compare: "missing",
    });
    expect(bounded.depth).toBe(10);
    expect(bounded).toHaveProperty("depth_limited", true);
  });

  it("returns a model's description, materialization and contained columns", async () => {
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'contains')",
      [fixture.id.stgCost, fixture.id.stg],
    );
    await fixture.db.query(
      "update catalog_node set description = $2, attrs = attrs || $3::jsonb where id = $1",
      [
        fixture.id.stg,
        "Orders prepared for reporting.",
        JSON.stringify({ materialization: "view" }),
      ],
    );
    const answer = await trace(all(), {
      node: fixture.id.stg,
      level: "table",
      direction: "both",
      depth: 1,
    });
    expect(
      entries(answer).nodes.find((node) => node.id === fixture.id.stg),
    ).toMatchObject({
      description: "Orders prepared for reporting.",
      materialization: "view",
      columns: [
        { id: fixture.id.stgCost, name: "cost", kind: "dbt_column" },
        { id: fixture.id.stgNet, name: "net", kind: "dbt_column" },
      ],
      columns_truncated: false,
    });
  });

  it("returns each column's policy tags with the tag's description", async () => {
    const tag = fixture.prefix;
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'A person''s pay.',
         jsonb_build_object('name', $1::text, 'description', 'A person''s pay.',
           'applies_when', 'Pay columns.', 'examples', '["salary"]'::jsonb,
           'mask', 'null', 'aggregates', 'count_only'))`,
      [tag],
    );
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text)) where id = $1",
      [fixture.id.stgNet, tag],
    );

    const answer = await trace(all(), {
      node: fixture.id.stg,
      level: "table",
      direction: "both",
      depth: 1,
    });

    const stg = entries(answer).nodes.find(
      (node) => node.id === fixture.id.stg,
    );
    expect(stg && "columns" in stg ? stg.columns : undefined).toEqual([
      {
        id: fixture.id.stgNet,
        name: "net",
        kind: "dbt_column",
        description: null,
        data_type: null,
        policy_tags: [
          {
            name: tag,
            description: "A person's pay.",
            masked: true,
            mask: "null",
          },
        ],
        masked: true,
      },
    ]);
  });

  it("returns a column's fallback and unfit masks beside its tags", async () => {
    const tag = fixture.prefix;
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text), 'policy_tags_fallback', true, 'policy_tags_unfit', jsonb_build_array($2::text)) where id = $1",
      [fixture.id.stgNet, tag],
    );

    const answer = await trace(all(), {
      node: fixture.id.stg,
      level: "table",
      direction: "both",
      depth: 1,
    });

    const stg = entries(answer).nodes.find(
      (node) => node.id === fixture.id.stg,
    );
    const columns = stg && "columns" in stg ? stg.columns : undefined;
    expect(columns?.[0]?.policy_tags_fallback).toBe(true);
    expect(columns?.[0]?.policy_tags_unfit).toEqual([tag]);
  });

  it("gives a dbt model's manifest facts and leaves them out for a catalog built without them", async () => {
    const manifest = {
      access: "public",
      contract_enforced: true,
      version: "2",
      deprecation_date: "2027-01-31",
      grain: "One row per order line.",
      primary_key: ["net"],
    };
    const root = async () => {
      const answer = await trace(all(), {
        node: fixture.id.stg,
        level: "column",
        depth: 1,
      });
      return entries(answer).nodes.find((node) => node.id === fixture.id.stg);
    };
    expect(await root()).not.toHaveProperty("manifest");
    await fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
      [fixture.id.stg, JSON.stringify({ manifest })],
    );
    expect(await root()).toHaveProperty("manifest", manifest);
  });

  it("bounds a model's column listing and reports its cut", async () => {
    await fixture.db.query(
      "insert into catalog_node (id, kind, layer, name, datasets) select $1 || n::text, 'dbt_column', 'staging', 'field_' || n::text, $2::text[] from generate_series(1, 501) n",
      [`dbt_column:${fixture.prefix}_extra_`, all()],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) select id, $2, 'column', 'contains' from catalog_node where id like $1",
      [`dbt_column:${fixture.prefix}_extra_%`, fixture.id.stg],
    );
    const answer = await trace(all(), {
      node: fixture.id.stg,
      level: "column",
      depth: 1,
    });
    const root = entries(answer).nodes.find(
      (node) => node.id === fixture.id.stg,
    );
    expect(root).toHaveProperty("columns_truncated", true);
    expect(root).toHaveProperty("columns");
    expect(root?.columns).toHaveLength(500);
  });

  // The catalog's own tests compare one answer with the next, so the order
  // must not follow where Postgres happens to keep each row.
  it("orders a metric's table walk by depth, then id, wherever the rows sit", async () => {
    const order = (answer: LineageAnswer) =>
      answer.nodes.map((entry) =>
        entry.kind === "group"
          ? [Math.min(...entry.members.map((m) => m.depth)), entry.first]
          : [entry.depth, entry.id],
      );
    const walk = { node: fixture.id.netSales, level: "table", depth: 10 };
    const before = await trace(all(), walk);
    // An update writes a new row version, so the rows move to the heap's
    // end deepest first, against the order the answer keeps.
    const ids = before.nodes
      .flatMap((entry) =>
        entry.kind === "group" ? entry.members.map((m) => m.id) : [entry.id],
      )
      .reverse();
    for (const id of ids)
      await fixture.db.query(
        "update catalog_node set description = description where id = $1",
        [id],
      );
    const after = await trace(all(), walk);
    expect(order(after)).toEqual(
      order(after).toSorted(
        (a, b) =>
          Number(a[0]) - Number(b[0]) ||
          (String(a[1]) < String(b[1])
            ? -1
            : String(a[1]) > String(b[1])
              ? 1
              : 0),
      ),
    );
    expect(order(after)).toEqual(order(before));
    expect(order(after).length).toBeGreaterThan(2);
  });

  it("collapses a chain into a group, upstream end first, and names each column's table", async () => {
    const answer = await trace(all(), {
      node: fixture.id.netSales,
      depth: 10,
    });
    expect(lineageAnswer.parse(answer)).toEqual(answer);
    const { groups, nodes } = entries(answer);
    expect(nodes.map((node) => node.id)).toEqual([
      fixture.id.netSales,
      fixture.id.net,
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      first: fixture.id.stgNet,
      last: fixture.id.channel,
      members: [
        { id: fixture.id.stgNet, table: { id: fixture.id.stg } },
        { id: fixture.id.martSalesNet, table: { id: fixture.id.martSales } },
        { id: fixture.id.channel, table: { id: fixture.id.salesModel } },
      ],
    });
    const group = groups[0] as LineageGroup;
    expect(answer.edges).toEqual(
      expect.arrayContaining([
        {
          child_id: fixture.id.netSales,
          parent_id: group.id,
          level: "column",
          edge_type: "uses",
        },
        {
          child_id: group.id,
          parent_id: fixture.id.net,
          level: "column",
          edge_type: "pass_through",
        },
      ]),
    );
    expect(answer.edges).toHaveLength(2);
    expect(answer.hidden_count).toBe(0);
  });

  it("walks down from a raw column, with a branch that is not a chain", async () => {
    const answer = await trace(all(), {
      node: fixture.id.net,
      direction: "down",
      depth: 10,
    });
    const { groups, nodes } = entries(answer);
    expect(nodes.map((node) => node.id).sort()).toEqual(
      [
        fixture.id.net,
        fixture.id.stgNet,
        fixture.id.martFinanceNet,
        fixture.id.beyond,
        fixture.id.salesReport,
        fixture.id.financeReport,
      ].sort(),
    );
    expect(groups.map((group) => [group.first, group.last]).sort()).toEqual(
      [
        [fixture.id.martSalesNet, fixture.id.netSales],
        [fixture.id.financeDimension, fixture.id.margin],
      ].sort(),
    );
  });

  it("walks both ways from a node in the middle, which never joins a group", async () => {
    const answer = await trace(all(), {
      node: fixture.id.stgNet,
      direction: "both",
      depth: 10,
    });
    const ids = entries(answer).nodes.map((node) => node.id);
    expect(ids).toContain(fixture.id.stgNet);
    expect(ids).toContain(fixture.id.net);
    expect(ids).toContain(fixture.id.salesReport);
  });

  it("walks table-level edges at the table level", async () => {
    const answer = await trace(all(), {
      node: fixture.id.martSales,
      level: "table",
      direction: "down",
      depth: 10,
    });
    expect(
      entries(answer)
        .nodes.map((node) => node.id)
        .sort(),
    ).toEqual(
      [
        fixture.id.martSales,
        fixture.id.salesModel,
        fixture.id.euModel,
        fixture.id.netSales,
        fixture.id.euSales,
      ].sort(),
    );
  });

  // A relationship points at the two fields it joins, which is how the ERD
  // finds them and not where either field comes from.
  it("never walks to a relationship, and does not start at one", async () => {
    const relationships = [
      fixture.id.relSales,
      fixture.id.relRestricted,
      fixture.id.relFinance,
    ];
    const fields = [
      fixture.id.customerKey,
      fixture.id.custId,
      fixture.id.channel,
      fixture.id.restrictedKey,
      fixture.id.financeDimension,
      fixture.id.finKey,
    ];
    for (const node of relationships)
      expect(await refusal(trace(all(), { node }))).toMatchObject({
        status: 404,
        code: "node_not_found",
      });
    for (const node of fields)
      for (const direction of ["up", "down", "both"]) {
        const answer = await trace(all(), { node, direction, depth: 10 });
        const text = JSON.stringify(answer);
        for (const relationship of relationships)
          expect(text, `${node} ${direction}`).not.toContain(relationship);
        expect(
          answer.edges.filter((edge) => edge.edge_type === "joins"),
        ).toEqual([]);
        expect(answer.hidden_count, `${node} ${direction}`).toBe(0);
      }
  });

  it("counts no relationship among the neighbours a caller may not see", async () => {
    // restricted_key is finance's, and the relationship that joins it is
    // sales': hidden from this caller, but not a neighbour in lineage.
    for (const direction of ["up", "down", "both"]) {
      const answer = await trace([fixture.finance], {
        node: fixture.id.restrictedKey,
        direction,
        depth: 10,
      });
      expect(answer.hidden_count, direction).toBe(0);
      expect(JSON.stringify(answer), direction).not.toContain("relationship");
    }
  });

  it("counts, and does not name, what the caller may not see", async () => {
    const answer = await trace([fixture.sales, fixture.eu], {
      node: fixture.id.net,
      direction: "down",
      depth: 10,
    });
    expect(answer.hidden_count).toBe(1);
    expect(JSON.stringify(answer)).not.toMatch(/finance|margin|fct_finance/);
  });

  it("refuses a node that is not visible exactly as a node that does not exist", async () => {
    const hidden = await refusal(
      trace([fixture.sales], { node: fixture.id.margin }),
    );
    const missing = await refusal(
      trace([fixture.sales], { node: `metric:${fixture.finance}.nothing` }),
    );
    expect(hidden).toMatchObject({ status: 404, code: "node_not_found" });
    expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing));
  });

  it("stops at a cycle", async () => {
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'pass_through')",
      [fixture.id.net, fixture.id.stgNet],
    );
    const answer = await trace(all(), {
      node: fixture.id.net,
      direction: "both",
      depth: 10,
    });
    expect(answer.nodes.length).toBeGreaterThan(0);
  });
});

describe("collapse", () => {
  const node = (id: string): LineageNode => ({
    kind: "node",
    id,
    node_kind: "dbt_column",
    layer: "staging",
    name: id,
    label: null,
    depth: 0,
    from_template: false,
    table: null,
  });
  const edge = (child_id: string, parent_id: string) => ({
    child_id,
    parent_id,
    level: "column" as const,
    edge_type: "pass_through",
  });

  it("keeps distinct edge kinds between the same pair", () => {
    const edges = [edge("a", "b"), { ...edge("a", "b"), edge_type: "rename" }];
    expect(collapse([node("a"), node("b")], edges, "a").edges).toEqual(edges);
  });

  it("leaves a cycle of chain nodes alone", () => {
    const { nodes } = collapse(
      [node("start"), node("a"), node("b"), node("c")],
      [edge("a", "b"), edge("b", "c"), edge("c", "a")],
      "start",
    );
    expect(nodes.map((entry) => entry.kind)).toEqual([
      "node",
      "node",
      "node",
      "node",
    ]);
  });

  it("does not group a single node on its own", () => {
    const { nodes } = collapse(
      [node("a"), node("b"), node("c")],
      [edge("a", "b"), edge("b", "c")],
      "a",
    );
    expect(nodes.every((entry) => entry.kind === "node")).toBe(true);
  });

  it("counts parents and children among the nodes given and no others", () => {
    const { nodes } = collapse(
      [node("a"), node("b"), node("c"), node("d"), node("e")],
      [edge("a", "b"), edge("b", "c"), edge("c", "d"), edge("d", "e")],
      "a",
    );
    expect(nodes).toHaveLength(3);
    expect(nodes[1]).toMatchObject({
      kind: "group",
      first: "d",
      last: "b",
    });
  });
});

it("hides denied report starts, traversals and edges before the walk limit", async () => {
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, accessPool),
    reports: reportsFor(),
  });
  const principal = person(["sales_viewer"], "lineage-test-");
  principals.push(principal.id);
  const input = {
    node: fixture.id.salesReport,
    direction: "up",
    level: "column",
    depth: 10,
  };
  const hidden = await refusal(catalog.traceLineage(principal, input));
  expect(JSON.stringify(hidden)).toBe(
    JSON.stringify(
      await refusal(
        catalog.traceLineage(principal, {
          ...input,
          node: "report:missing.html",
        }),
      ),
    ),
  );
  const walk = { ...input, node: fixture.id.netSales, direction: "down" };
  const present = await catalog.traceLineage(principal, walk);
  expect(JSON.stringify(present)).not.toContain(fixture.id.salesReport);
  await fixture.db.query("savepoint denied_report");
  await fixture.db.query("delete from catalog_node where id = $1", [
    fixture.id.salesReport,
  ]);
  try {
    const absent = await catalog.traceLineage(principal, walk);
    expect({ ...present, hidden_count: 0 }).toEqual({
      ...absent,
      hidden_count: 0,
    });
    expect(present.hidden_count).toBe(absent.hidden_count + 1);
  } finally {
    await fixture.db.query("rollback to savepoint denied_report");
  }
  const viewer = person(["viewer"], "lineage-test-");
  principals.push(viewer.id);
  expect(JSON.stringify(await catalog.traceLineage(viewer, input))).toContain(
    fixture.id.salesReport,
  );
});

it("fails closed when only the report decision is unavailable", async () => {
  const principal = person(["viewer"], "lineage-test-");
  principals.push(principal.id);
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, accessPool),
    reports: reportsFor(createAuthorizer(new URL("http://127.0.0.1:1"))),
  });
  await expect(
    catalog.traceLineage(principal, {
      node: fixture.id.netSales,
      direction: "down",
      level: "column",
    }),
  ).rejects.toMatchObject({ status: 503, code: "unavailable" });
});

const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => accessPool.end());
