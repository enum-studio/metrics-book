import { cerbosUrl } from "./database.js";
import { createAuthorizer } from "../src/access/authorize.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { roleUrl } from "./database.js";
import type { Authorizer } from "../src/access/authorize.js";
import { loadDatasetCatalog } from "../src/access/catalog.js";
import type { Principal } from "../src/access/principal.js";
import type { ReadPool } from "../src/services/catalog.js";
import type { DatasetCatalog } from "../src/services/query.js";
import { writeProjectCatalog } from "./project-catalog.js";

/*
 * Three datasets over one shared raw table:
 *
 *   sales   (domain:sales)                    open
 *   eu      (domain:sales)                    open
 *   finance (domain:finance)                  hidden from a viewer: the
 *                                             project declares finance restricted
 *
 * raw.net feeds all three, raw.cost feeds finance only, and raw.unused feeds
 * nothing, so a walk down from raw.net reaches finance's metric and a walk
 * from a sales node must never say so. Every id holds a random prefix so test
 * files that run together share the database without touching each other's rows.
 *
 * The semantic layer holds relationships too. sales declares two: customer_key
 * to cust_id (both fields sales sees) and channel to restricted_key (a field of
 * the shared cust_m that only finance sees). finance declares one, and carries
 * sales among its datasets, as a leak the visibility rule has to stop.
 */

export type Fixture = {
  prefix: string;
  /** Temporary project files used to build its dataset catalog. */
  project: string;
  /** Dataset names. */
  sales: string;
  eu: string;
  finance: string;
  /** Node ids by short name. */
  id: ReturnType<typeof ids>;
  /** The names tests ask for; every one holds the prefix, so parallel fixtures never share a name or alias. */
  ask: {
    netSales: string;
    euSales: string;
    margin: string;
    revenue: string;
    turnover: string;
    cohort: string;
    channel: string;
  };
  datasetCatalog: DatasetCatalog;
  gitSha: string;
  /** The seeding session, in a transaction that remove() rolls back. */
  db: pg.PoolClient;
  /** What the service reads through: the same session, so it sees the seed. */
  pool: ReadPool;
  remove(): Promise<void>;
};

/** Committed, isolated layers for browser comparison and many-node rendering. */
export async function seedLineageGraph(
  dataset: string,
  layers = 13,
  width = 1,
) {
  const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
  const prefix = `dbt_model:comparison_${randomUUID().replaceAll("-", "")}_`;
  try {
    await pool.query(
      `with inserted as (
        insert into catalog_node (id, kind, layer, name, datasets)
        select $1 || step::text, 'dbt_model', 'staging', 'comparison_model_' || step::text, array[$2::text]
          from generate_series(0, $3::int * $4::int - 1) step returning id
      )
      insert into catalog_edge (child_id, parent_id, level, edge_type)
      select $1 || (step * $4 + child)::text, $1 || ((step + 1) * $4 + parent)::text, 'table', 'depends_on'
        from generate_series(0, $3::int - 2) step
        cross join generate_series(0, $4::int - 1) child
        cross join generate_series(0, $4::int - 1) parent
       where exists (select 1 from inserted)`,
      [prefix, dataset, layers, width],
    );
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    node: `${prefix}0`,
    compare: `${prefix}${String(layers * width - 1)}`,
    middle: `${prefix}${String(Math.floor(layers / 2) * width)}`,
    async remove() {
      try {
        await pool.query(
          "delete from catalog_node where id = any($1::text[])",
          [
            Array.from(
              { length: layers * width },
              (_, index) => `${prefix}${String(index)}`,
            ),
          ],
        );
      } finally {
        await pool.end();
      }
    },
  };
}

export async function seedMetricLinks(fixture: Fixture) {
  const pairs = [
    [fixture.id.netSales, fixture.id.margin],
    [fixture.id.margin, fixture.id.netSales],
  ] as const;
  for (const [own, other] of pairs) {
    const key = other.slice(other.lastIndexOf(".") + 1);
    const text = `See [[${key}]].`;
    await fixture.db.query(
      "update catalog_node set description = $2, search_text = 'linkvisibility', attrs = attrs || $3::jsonb, label = $4 where id = $1",
      [
        own,
        `**Definition:** ${text}`,
        JSON.stringify({
          summary: text,
          definition_text: text,
          when_to_use: text,
          formula: text,
        }),
        own === fixture.id.margin
          ? "Restricted finance metric"
          : "Sales overview",
      ],
    );
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) select $1, $2, 'column', kind from unnest(array['built_from','mentions']) kind",
      [own, other],
    );
  }
}

/** What the catalog job writes into a relationship node's attrs. */
const relationship = (
  from: [model: string, field: string],
  to: [model: string, field: string],
  rest: {
    cardinality?: string;
    active?: boolean;
    direction?: string;
  } = {},
) => ({
  from: { model: from[0], field: from[1] },
  to: { model: to[0], field: to[1] },
  cardinality: rest.cardinality ?? "many_to_one",
  active: rest.active ?? true,
  direction: rest.direction ?? "two_way",
});

type NodeSpec = [
  id: string,
  layer: string,
  datasets: string[],
  extra?: {
    dataset?: string;
    attrs?: Record<string, unknown>;
    description?: string;
    label?: string;
    template?: string;
  },
];
type EdgeSpec = [child: string, parent: string, type: string, level?: string];

const TAGS: Record<string, string[]> = {
  sales: ["domain:sales"],
  eu: ["domain:sales"],
  finance: ["domain:finance"],
};

/** The domains this fixture's project declares restricted in access/domains.yml. */
export const RESTRICTED_DOMAINS = ["finance"];

export function ids(
  prefix: string,
  shop: string,
  { sales, eu, finance }: Record<"sales" | "eu" | "finance", string>,
) {
  return {
    source: `source:${shop}`,
    resource: `resource:${shop}.orders`,
    table: `raw_table:${shop}.orders`,
    net: `raw_column:${shop}.orders.net`,
    cost: `raw_column:${shop}.orders.cost`,
    unused: `raw_column:${shop}.orders.unused`,
    stg: `dbt_model:${prefix}_stg_orders`,
    stgNet: `dbt_column:${prefix}_stg_orders.net`,
    stgCost: `dbt_column:${prefix}_stg_orders.cost`,
    martSales: `dbt_model:${prefix}_fct_sales`,
    martSalesNet: `dbt_column:${prefix}_fct_sales.net`,
    martFinance: `dbt_model:${prefix}_fct_finance`,
    martFinanceNet: `dbt_column:${prefix}_fct_finance.net`,
    // Visible to everyone but read from a finance column: a walk that
    // goes through hidden nodes would reach it.
    beyond: `dbt_column:${prefix}_beyond.col`,
    martFinanceCost: `dbt_column:${prefix}_fct_finance.cost`,
    salesModel: `model:${prefix}_sales_m`,
    channel: `dimension:${prefix}_sales_m.channel`,
    euModel: `model:${prefix}_eu_m`,
    financeModel: `model:${prefix}_fin_m`,
    financeDimension: `dimension:${prefix}_fin_m.margin`,
    restrictedTerm: `dimension:${prefix}_fin_m.private_term`,
    custModel: `model:${prefix}_cust_m`,
    customerKey: `dimension:${prefix}_sales_m.customer_key`,
    custId: `dimension:${prefix}_cust_m.cust_id`,
    restrictedKey: `dimension:${prefix}_cust_m.restricted_key`,
    finKey: `dimension:${prefix}_fin_m.fin_key`,
    relSales: `relationship:${sales}/${prefix}_sales_m.customer_key>${prefix}_cust_m.cust_id`,
    relRestricted: `relationship:${sales}/${prefix}_sales_m.channel>${prefix}_cust_m.restricted_key`,
    relFinance: `relationship:${finance}/${prefix}_fin_m.margin>${prefix}_fin_m.fin_key`,
    netSales: `metric:${sales}.${prefix}_net_sales`,
    projectRevenue: `metric:${sales}.${prefix}_revenue`,
    euSales: `metric:${eu}.${prefix}_eu_sales`,
    margin: `metric:${finance}.${prefix}_margin`,
    salesDataset: `dataset:${sales}`,
    euDataset: `dataset:${eu}`,
    financeDataset: `dataset:${finance}`,
    term: `term:${prefix}_cohort`,
    template: `template:${prefix}_shop@1/metric:${prefix}_lib.revenue`,
    salesReport: `report:${prefix}/sales.html`,
    financeReport: `report:${prefix}/finance.html`,
  };
}

/**
 * The seed is never committed, because other test files read whole catalog
 * tables and expect nothing else in them. So the service reads through the
 * seeding session, and its own transaction becomes a savepoint inside it.
 */
function sessionPool(session: pg.PoolClient): ReadPool {
  return {
    connect: () =>
      Promise.resolve({
        query: <R extends pg.QueryResultRow>(
          text: string,
          values?: unknown[],
        ) =>
          text.startsWith("begin")
            ? session.query<R>("savepoint read")
            : text === "rollback"
              ? session.query<R>("rollback to savepoint read")
              : session.query<R>(text, values),
        release: () => undefined,
      }),
  };
}

export async function seedCatalog(migrator: pg.Pool): Promise<Fixture> {
  const db = await migrator.connect();
  await db.query("begin");
  const prefix = `c${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const [sales, eu, finance] = ["sales", "eu", "finance"].map(
    (name) => `${prefix}_${name}`,
  ) as [string, string, string];
  const everyone = [sales, eu, finance];
  const shop = `${prefix}_shop`;
  const id = ids(prefix, shop, { sales, eu, finance });
  const alias = (...aliases: string[]) => ({ attrs: { aliases } });
  const nodes: NodeSpec[] = [
    [id.source, "source", everyone],
    [id.resource, "source", everyone],
    [id.table, "raw", everyone],
    [id.net, "raw", everyone],
    [id.cost, "raw", [finance]],
    // No dataset reaches it: hidden from everyone, admins included.
    [id.unused, "raw", []],
    [id.stg, "staging", everyone],
    [id.stgNet, "staging", everyone],
    [id.stgCost, "staging", [finance]],
    [id.martSales, "mart", [sales, eu]],
    [id.martSalesNet, "mart", [sales, eu]],
    [id.martFinance, "mart", [finance]],
    [id.martFinanceNet, "mart", [finance]],
    [id.beyond, "mart", everyone],
    [id.martFinanceCost, "mart", [finance]],
    [id.salesModel, "semantic", [sales], { dataset: sales }],
    [
      id.channel,
      "semantic",
      [sales],
      {
        dataset: sales,
        label: "Channel",
        attrs: {
          term: true,
          type: "string",
          aliases: [`${prefix} sales channel`],
        },
        description: "Where the order was placed.",
      },
    ],
    [id.euModel, "semantic", [eu], { dataset: eu }],
    [id.financeModel, "semantic", [finance], { dataset: finance }],
    [id.financeDimension, "semantic", [finance], { dataset: finance }],
    [
      id.restrictedTerm,
      "semantic",
      [finance],
      {
        dataset: finance,
        label: "Private finance term",
        description: "A restricted dimension term.",
        attrs: { term: true },
      },
    ],
    [
      id.netSales,
      "semantic",
      [sales],
      {
        dataset: sales,
        description:
          "**Definition:** Net sales of the shop. Also called revenue.\n**When to use:** Track sales. For checkout totals, use Total order value incl VAT.\n**Formula:** Sum order net amounts, VAT excluded.",
        attrs: {
          summary: "Net sales of the shop. Also called revenue.",
          definition_text: "Net sales of the shop. Also called revenue.",
          when_to_use:
            "Track sales. For checkout totals, use Total order value incl VAT.",
          formula: "Sum order net amounts, VAT excluded.",
          aliases: [`${prefix} revenue`, `${prefix} Turnover`],
          aql: "sum(orders.net)",
          format: "currency",
          tags: ["domain:sales"],
        },
      },
    ],
    [
      id.projectRevenue,
      "semantic",
      [sales],
      {
        dataset: sales,
        description: "Project revenue metric.",
        attrs: { summary: "Project revenue.", aliases: ["revenue"] },
      },
    ],
    [
      id.euSales,
      "semantic",
      [eu],
      { dataset: eu, ...alias(`${prefix} revenue`) },
    ],
    [
      id.margin,
      "semantic",
      [finance],
      { dataset: finance, ...alias(`${prefix} revenue`) },
    ],
    [id.custModel, "semantic", [sales], { dataset: sales }],
    [
      id.customerKey,
      "semantic",
      [sales],
      { dataset: sales, label: "Customer key", attrs: { type: "number" } },
    ],
    [
      id.custId,
      "semantic",
      [sales],
      {
        dataset: sales,
        label: "Customer id",
        // A join key is often hidden in AML: a display flag, not an access rule.
        attrs: { type: "number", hidden: true },
      },
    ],
    // A field of a model sales shares, which only finance may see.
    [
      id.restrictedKey,
      "semantic",
      [finance],
      { dataset: finance, attrs: { type: "string" } },
    ],
    [id.finKey, "semantic", [finance], { dataset: finance }],
    [
      id.relSales,
      "semantic",
      [sales],
      {
        dataset: sales,
        attrs: relationship(
          [`${prefix}_sales_m`, "customer_key"],
          [`${prefix}_cust_m`, "cust_id"],
        ),
      },
    ],
    [
      id.relRestricted,
      "semantic",
      [sales],
      {
        dataset: sales,
        attrs: relationship(
          [`${prefix}_sales_m`, "channel"],
          [`${prefix}_cust_m`, "restricted_key"],
          { cardinality: "one_to_one", active: false, direction: "one_way" },
        ),
      },
    ],
    [
      id.relFinance,
      "semantic",
      [finance, sales],
      {
        dataset: finance,
        attrs: relationship(
          [`${prefix}_fin_m`, "margin"],
          [`${prefix}_fin_m`, "fin_key"],
        ),
      },
    ],
    [
      id.salesDataset,
      "semantic",
      [sales],
      {
        dataset: sales,
        attrs: { row_scoped: false, tags: TAGS.sales },
        template: "ecommerce@1",
      },
    ],
    [
      id.euDataset,
      "semantic",
      [eu],
      {
        dataset: eu,
        attrs: { row_scoped: false, tags: TAGS.eu },
        template: "ecommerce@1",
      },
    ],
    [
      id.financeDataset,
      "semantic",
      [finance],
      {
        dataset: finance,
        attrs: { row_scoped: false, tags: TAGS.finance },
        template: "ecommerce@1",
      },
    ],
    // A term file and a template library item are visible to everyone signed in.
    [
      id.term,
      "semantic",
      [],
      {
        description: "Customers by first order month.",
        attrs: {
          aliases: [`${prefix} cohort`],
          domain: "customers.retention",
        },
      },
    ],
    [id.template, "semantic", [], { template: "ecommerce@1" }],
    [id.salesReport, "report", [sales], { dataset: sales }],
    [id.financeReport, "report", [finance], { dataset: finance }],
  ];
  const edges: EdgeSpec[] = [
    [id.resource, id.source, "contains", "table"],
    [id.table, id.resource, "loads", "table"],
    [id.net, id.table, "contains"],
    [id.cost, id.table, "contains"],
    [id.stg, id.table, "depends_on", "table"],
    [id.martSales, id.stg, "depends_on", "table"],
    [id.martFinance, id.stg, "depends_on", "table"],
    [id.stgNet, id.stg, "contains"],
    [id.stgNet, id.net, "pass_through"],
    [id.stgCost, id.cost, "rename"],
    [id.martSalesNet, id.martSales, "contains"],
    [id.martSalesNet, id.stgNet, "pass_through"],
    [id.martFinanceNet, id.martFinance, "contains"],
    [id.martFinanceNet, id.stgNet, "pass_through"],
    [id.beyond, id.martFinanceNet, "pass_through"],
    [id.martFinanceCost, id.stgCost, "pass_through"],
    [id.salesModel, id.martSales, "reads", "table"],
    [id.euModel, id.martSales, "reads", "table"],
    [id.financeModel, id.martFinance, "reads", "table"],
    [id.channel, id.salesModel, "contains"],
    [id.channel, id.martSalesNet, "reads"],
    [id.financeDimension, id.martFinanceNet, "reads"],
    [id.financeDimension, id.martFinanceCost, "reads"],
    [id.customerKey, id.salesModel, "contains"],
    [id.custId, id.custModel, "contains"],
    [id.restrictedKey, id.custModel, "contains"],
    [id.finKey, id.financeModel, "contains"],
    [id.financeDimension, id.financeModel, "contains"],
    [id.relSales, id.customerKey, "joins"],
    [id.relSales, id.custId, "joins"],
    [id.relRestricted, id.channel, "joins"],
    [id.relRestricted, id.restrictedKey, "joins"],
    [id.relFinance, id.financeDimension, "joins"],
    [id.relFinance, id.finKey, "joins"],
    [id.netSales, id.channel, "uses"],
    [id.netSales, id.salesModel, "uses", "table"],
    [id.euSales, id.euModel, "uses", "table"],
    [id.margin, id.financeDimension, "uses"],
    [id.margin, id.financeModel, "uses", "table"],
    [id.term, id.netSales, "related"],
    [id.salesReport, id.netSales, "uses"],
    [id.financeReport, id.margin, "uses"],
  ];
  const kindOf = (nodeId: string) =>
    (nodeId.startsWith("template:")
      ? nodeId.slice(nodeId.indexOf("/") + 1)
      : nodeId
    ).split(":")[0] as string;

  // Two statements, so the seed holds its locks for as little time as it can:
  // other test files wait for the tables while it does.
  await db.query(
    `insert into catalog_node (id, kind, layer, name, label, description, attrs, dataset, datasets, template)
     select id, kind, layer, name, label, description, attrs, dataset, datasets, template
       from jsonb_to_recordset($1::jsonb) as seeded(
         id text, kind text, layer text, name text, label text, description text,
         attrs jsonb, dataset text, datasets text[], template text)`,
    [
      JSON.stringify(
        nodes.map(([nodeId, layer, datasets, extra = {}]) => ({
          id: nodeId,
          kind: kindOf(nodeId),
          layer,
          name:
            kindOf(nodeId) === "report"
              ? nodeId.replace(/^.*\//, "")
              : nodeId.replace(/^.*[:/.]/, ""),
          label: extra.label ?? null,
          description: extra.description ?? null,
          attrs: extra.attrs ?? {},
          dataset: extra.dataset ?? null,
          datasets,
          template: extra.template ?? null,
        })),
      ),
    ],
  );
  await db.query(
    `insert into catalog_edge (child_id, parent_id, level, edge_type)
     select child_id, parent_id, level, edge_type
       from jsonb_to_recordset($1::jsonb) as seeded(
         child_id text, parent_id text, level text, edge_type text)`,
    [
      JSON.stringify(
        edges.map(([child_id, parent_id, edge_type, level = "column"]) => ({
          child_id,
          parent_id,
          level,
          edge_type,
        })),
      ),
    ],
  );
  const gitSha = createHash("sha1").update(prefix).digest("hex");
  let ended = false;
  await db.query(
    "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
    [gitSha],
  );

  const project = mkdtempSync(join(tmpdir(), "mb-catalog-"));
  writeProjectCatalog(
    project,
    {
      datasets: [sales, eu, finance].map((name, index) => ({
        name,
        tags: TAGS[["sales", "eu", "finance"][index] as string] ?? [],
        template: "ecommerce@1",
      })),
    },
    RESTRICTED_DOMAINS,
  );
  return {
    prefix,
    project,
    sales,
    eu,
    finance,
    id,
    ask: {
      netSales: `${sales}.${prefix}_net_sales`,
      euSales: `${eu}.${prefix}_eu_sales`,
      margin: `${finance}.${prefix}_margin`,
      revenue: `${prefix} revenue`,
      turnover: `${prefix} turnover`,
      cohort: `${prefix} cohort`,
      channel: `${prefix} sales channel`,
    },
    datasetCatalog: loadDatasetCatalog(project),
    gitSha,
    db,
    pool: sessionPool(db),
    // Safe to call twice: a test may end its seed early, and afterEach ends it again.
    async remove() {
      if (ended) return;
      ended = true;
      try {
        await db.query("rollback");
      } finally {
        db.release();
        rmSync(project, { recursive: true, force: true });
      }
    },
  };
}

export function person(roles: string[], prefix = "catalog-test-"): Principal {
  return {
    kind: "person",
    id: `${prefix}${randomUUID()}`,
    roles,
    attributes: {},
    via: "mcp",
    client_id: "mb-mcp",
  };
}

/** An authorizer that lets a principal describe exactly these datasets, and nothing else. */
export function allowing(...datasets: string[]): Authorizer {
  return {
    hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
    authorize: (_principal, _action, resources) =>
      Promise.resolve(
        resources.map((resource) => datasets.includes(resource.id)),
      ),
  };
}
