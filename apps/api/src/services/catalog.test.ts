import { DEFAULT_UI } from "./ui.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Report } from "../access/report-catalog.js";
import { createReportService } from "./reports.js";
import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allowing,
  type Fixture,
  person,
  seedCatalog,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import { datasetAnswer, metricAnswer, termAnswer } from "./catalog-shapes.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { createCatalogService, type ReadPool } from "./catalog.js";
import { servedRun } from "./freshness.js";
import { ServiceError } from "./query.js";
import type { ShowDataset } from "../semantic/types.js";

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
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end()]);
});

const serviceFor = (...datasets: string[]) =>
  createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    reports: reportsFor(),
    pool: fixture.pool,
    authorizer: allowing(...datasets),
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, accessPool),
  });
const caller = () => {
  const principal = person(["viewer"], "catalog-test-");
  principals.push(principal.id);
  return principal;
};
const refusalOf = async (call: Promise<unknown>) => {
  const error: unknown = await call.then(
    () => {
      throw new Error("answered, not refused");
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ServiceError);
  return error as ServiceError;
};
const auditRows = async (id: string) =>
  (
    await migrator.query(
      "select action, resource_kind, resource_id, decision, reason, status, rows, dataset from audit_event where principal_id = $1 order by id",
      [id],
    )
  ).rows as Record<string, unknown>[];

describe("pageMetricDescriptors", () => {
  it("says what a row's menu may lead to only when asked, and not of a definition the reader may not see", async () => {
    const [dataset = "", metric = ""] = fixture.id.netSales
      .slice("metric:".length)
      .split(".");
    const name = `${dataset}.${metric}`;
    let late = false;
    const service = createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      reports: reportsFor(),
      pool: fixture.pool,
      authorizer: allowing(fixture.sales),
      catalog: fixture.datasetCatalog,
      audit: createAuditLog(auditPool, accessPool),
      definitionOf: (asked) =>
        late
          ? Promise.reject(new Error("too late"))
          : Promise.resolve({
              kind: "dataset",
              name: asked,
              models: [{ name: "orders", fields: [] }],
              metrics: [{ name: metric, definition: "sum(orders.net)" }],
            } as unknown as ShowDataset),
    });
    const row = async (options?: { row: string[] }) =>
      (await service.pageMetricDescriptors(caller(), [name], options))[name];
    // The fixture's AQL names a model nobody sees.
    const hidden = await row({ row: [name] });
    expect(hidden).toBeDefined();
    expect(hidden).not.toHaveProperty("row");
    expect(hidden).not.toHaveProperty("row_unread");
    await fixture.db.query(
      "update catalog_node set attrs = attrs - 'aql' - 'formula' where id = $1",
      [fixture.id.netSales],
    );
    expect(await row({ row: [name] })).toMatchObject({
      row: { own: true, listed: true },
    });
    expect(await row()).not.toHaveProperty("row");
    // One that does not come in time says so, and nothing of the metric.
    late = true;
    const unread = await row({ row: [name] });
    expect(unread).toMatchObject({ row_unread: true });
    expect(unread).not.toHaveProperty("row");
  });
});

describe("getMetric", () => {
  it("resolves every metric its documentation names in one statement, however many", async () => {
    const key = (id: string) => id.split(".").at(-1) ?? "";
    const [own, revenue, margin] = [
      key(fixture.id.netSales),
      key(fixture.id.projectRevenue),
      key(fixture.id.margin),
    ];
    const read = async (named: boolean) => {
      writeProjectCatalog(fixture.project, {
        datasets: [fixture.sales, fixture.eu, fixture.finance].map(
          (dataset) => ({
            name: dataset,
            tags: [
              dataset === fixture.finance ? "domain:finance" : "domain:sales",
            ],
            template: "ecommerce@1",
          }),
        ),
        metrics: {
          [own]: {
            dataset: fixture.sales,
            who_may_see: "People with the sales_viewer role",
            documentation: {},
            where_it_sits: named
              ? {
                  parent: revenue,
                  siblings: [revenue, margin],
                  children: [{ metric: revenue, sign: 1 }],
                }
              : null,
            moves_with: (named ? [revenue, margin] : []).map((metric) => ({
              metric,
              dataset: metric === margin ? fixture.finance : fixture.sales,
              label: metric,
              importance: "critical",
              direction: "same way",
              reason: "They move together.",
            })),
          },
        },
      });
      const statements: string[] = [];
      const pool: ReadPool = {
        async connect() {
          const client = await fixture.pool.connect();
          return {
            query: (text: string, values?: unknown[]) => {
              statements.push(text);
              return client.query(text, values);
            },
            release: (error?: Error) => {
              client.release(error);
            },
          };
        },
      };
      const answer = await createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        reports: reportsFor(),
        pool,
        authorizer: allowing(fixture.sales),
        catalog: loadDatasetCatalog(fixture.project),
        audit: createAuditLog(auditPool, accessPool),
      }).getMetric(caller(), { name: fixture.ask.netSales });
      return { answer, statements };
    };
    const plain = await read(false);
    const named = await read(true);
    // Six names, of which the finance margin is hidden from this reader.
    expect(named.answer.where_it_sits).toEqual({
      parent: revenue,
      siblings: [revenue],
      children: [{ metric: revenue, sign: 1 }],
    });
    expect((named.answer.moves_with ?? []).map(({ metric }) => metric)).toEqual(
      [revenue],
    );
    // One statement more for all six, where each name was one of its own.
    expect(named.statements.length).toBe(plain.statements.length + 1);
  });

  it("marks each relation list truncated only after visible neighbours exceed 50", async () => {
    await fixture.db.query(
      `with made as (
      insert into catalog_node (id, kind, layer, name, dataset, datasets)
      select 'metric:' || $1 || '.neighbour_' || n, 'metric', 'semantic', 'neighbour_' || n, $1, array[$1]
      from generate_series(1, 51) n returning id)
      insert into catalog_edge (child_id, parent_id, level, edge_type)
      select case when reverse then made.id else $2 end,
             case when reverse then $2 else made.id end, 'column', kind
      from made cross join unnest(array['built_from','mentions']) kind
      cross join unnest(array[true,false]) reverse`,
      [fixture.sales, fixture.id.netSales],
    );
    const answer = await serviceFor(fixture.sales).getMetric(caller(), {
      name: fixture.ask.netSales,
    });
    for (const list of [
      answer.built_from,
      answer.used_by,
      answer.mentions,
      answer.mentioned_by,
    ]) {
      expect(list.anchors).toHaveLength(50);
      expect(list.truncated).toBe(true);
    }
  });

  it("returns all four metric relations and keeps documentation links out of model lineage", async () => {
    const service = serviceFor(fixture.sales);
    const principal = caller();
    const request = {
      node: fixture.id.salesModel,
      direction: "both",
      level: "table",
      depth: 8,
    } as const;
    const before = await service.traceLineage(principal, request);
    const metricRequest = {
      ...request,
      node: fixture.id.netSales,
      level: "column",
    } as const;
    const metricBefore = await service.traceLineage(principal, metricRequest);
    await fixture.db.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'built_from'), ($1, $2, 'column', 'mentions'), ($2, $1, 'column', 'mentions'), ($1, $3, 'column', 'mentions')",
      [fixture.id.netSales, fixture.id.projectRevenue, fixture.id.margin],
    );
    const formula =
      `[[${fixture.prefix}_revenue]]\n- **VAT** excluded; ` + "`net` amounts.";
    // The fixture's AQL names a model nobody sees, which would withhold the
    // formula with it; this test is about the formula's own visible link.
    await fixture.db.query(
      "update catalog_node set attrs = jsonb_set(attrs, '{formula}', to_jsonb($1::text)) - 'aql' where id = $2",
      [formula, fixture.id.netSales],
    );
    const answer = await service.getMetric(principal, {
      name: fixture.ask.netSales,
    });
    expect(answer.formula).toBe(formula);
    expect(answer.built_from.anchors).toMatchObject([
      {
        id: fixture.id.projectRevenue,
        name: `${fixture.prefix}_revenue`,
        label: null,
      },
    ]);
    expect(answer.used_by.anchors).toEqual([]);
    expect(answer.mentions.anchors).toMatchObject([
      { id: fixture.id.projectRevenue },
    ]);
    expect(answer.mentioned_by.anchors).toMatchObject([
      { id: fixture.id.projectRevenue },
    ]);
    const parent = await service.getMetric(principal, {
      name: fixture.id.projectRevenue,
    });
    expect(parent.used_by.anchors).toMatchObject([{ id: fixture.id.netSales }]);
    expect(await service.traceLineage(principal, request)).toEqual(before);
    expect(await service.traceLineage(principal, metricRequest)).toEqual(
      metricBefore,
    );
  });

  it("returns the recorded AML source of a metric's dataset", async () => {
    await fixture.db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('path', $1::text) where id = $2",
      ["semantic/datasets/custom_sales.aml", `dataset:${fixture.sales}`],
    );
    const answer = await serviceFor(fixture.sales).getMetric(caller(), {
      name: fixture.ask.netSales,
    });
    expect(answer).toHaveProperty(
      "defined_in",
      "semantic/datasets/custom_sales.aml",
    );
  });

  it("answers a dataset-qualified name with every field of the spec's table", async () => {
    const { id } = fixture;
    const answer = await serviceFor(fixture.sales).getMetric(caller(), {
      name: fixture.ask.netSales,
    });
    expect(metricAnswer.parse(answer)).toEqual(answer);
    expect(answer).toMatchObject({
      id: id.netSales,
      dataset: fixture.sales,
      definition: "Net sales of the shop. Also called revenue.",
      question:
        "Track sales. For checkout totals, use Total order value incl VAT.",
      // orders.net names no model this reader sees, so the whole definition
      // is withheld rather than shown with one name replaced.
      formula: null,
      aql: null,
      definition_hidden: true,
      format: "currency",
      tags: ["domain:sales"],
      owner: null,
      from_template: false,
      freshness: await servedRun(fixture.db),
    });
    expect(Object.keys(answer).sort()).toEqual(
      [
        "id",
        "name",
        "label",
        "summary",
        "definition",
        "defined_in",
        "question",
        "use_instead",
        "formula",
        "aql",
        "definition_hidden",
        "dataset",
        "format",
        "owner",
        "tags",
        "labels",
        "values",
        "tree_edges",
        "budget_owner",
        "related_terms",
        "reports",
        "lineage_summary",
        "freshness",
        "documentation",
        "moves_with",
        "where_it_sits",
        "who_may_see",
        "from_template",
        "catalog",
        "built_from",
        "used_by",
        "mentions",
        "mentioned_by",
      ].sort(),
    );
    // Parallel test files each seed a passed sync; the newest is whichever ran last.
    expect(answer.catalog.git_sha).not.toBe("");
    expect(Date.parse(answer.catalog.synced_at)).not.toBeNaN();
    expect(answer.lineage_summary).toMatchObject({
      marts: [{ id: id.martSales }],
      root_columns: [{ id: id.net }],
      truncated: false,
    });
    expect(answer.related_terms.map((anchor) => anchor.id).sort()).toEqual(
      [id.channel, id.term].sort(),
    );
    expect(answer.reports.map((anchor) => anchor.id)).toEqual([id.salesReport]);
  });

  it("answers an alias that one visible metric has, in any case, and a bare name", async () => {
    const service = serviceFor(fixture.sales);
    for (const name of [
      fixture.ask.turnover,
      fixture.ask.turnover.toUpperCase(),
      `${fixture.prefix}_net_sales`,
    ])
      expect((await service.getMetric(caller(), { name })).id).toBe(
        fixture.id.netSales,
      );
  });

  it("refuses an alias two visible metrics share and lists only visible candidates", async () => {
    const error = await refusalOf(
      serviceFor(fixture.sales, fixture.eu).getMetric(caller(), {
        name: fixture.ask.revenue,
      }),
    );
    expect(error).toMatchObject({
      status: 409,
      code: "ambiguous_name",
      field: "name",
    });
    expect(error.suggestion).toContain(fixture.id.netSales);
    expect(error.suggestion).toContain(fixture.id.euSales);
    // finance also has a metric called revenue; this caller may not see it.
    expect(JSON.stringify(error)).not.toContain("margin");
    expect(error.message).not.toContain("margin");
  });

  it("answers the one visible metric when the other alias match is hidden", async () => {
    const answer = await serviceFor(fixture.finance).getMetric(caller(), {
      name: fixture.ask.revenue,
    });
    expect(answer.id).toBe(fixture.id.margin);
  });

  it("answers a template library item and marks it", async () => {
    const answer = await serviceFor().getMetric(caller(), {
      name: fixture.id.template,
    });
    expect(answer).toMatchObject({
      id: fixture.id.template,
      from_template: true,
    });
  });

  it.each(["", "x".repeat(201), "bad\u0000name", "bad\nname"])(
    "refuses the invalid name %j as a missing metric",
    async (name) => {
      const error = await refusalOf(
        serviceFor(fixture.sales).getMetric(caller(), { name }),
      );
      expect(error).toMatchObject({ status: 404, code: "metric_not_found" });
    },
  );
});

describe("getDataset", () => {
  it("keeps glossary Values text usable in datasets, terms and the catalog tree", async () => {
    await fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
      [fixture.id.channel, { term: true, values: "web: Webshop. app: App." }],
    );
    const service = serviceFor(fixture.sales);
    const principal = caller();
    const dataset = await service.getDataset(principal, {
      name: fixture.sales,
    });
    expect(dataset.dimensions.map((field) => field.id)).toContain(
      fixture.id.channel,
    );
    expect(
      dataset.models
        .flatMap((model) => model.fields)
        .map((field) => field.name),
    ).toContain("channel");
    const tree = await service.catalogTree(principal);
    expect(tree.terms.map((term) => term.id)).toContain(fixture.id.channel);
    expect(
      (await service.getTerm(principal, { name: fixture.id.channel })).id,
    ).toBe(fixture.id.channel);
  });

  it("lists the models, dimensions and metrics as anchors, and the marts with their freshness", async () => {
    const answer = await serviceFor(fixture.sales).getDataset(caller(), {
      name: fixture.sales,
    });
    expect(datasetAnswer.parse(answer)).toEqual(answer);
    expect(answer.models.map((model) => model.id)).toEqual([
      fixture.id.custModel,
      fixture.id.salesModel,
    ]);
    // restricted_key is finance's field of a model sales shares, and cust_id
    // is hidden in AML, which keeps it out of the list of dimensions.
    expect(answer.dimensions.map((anchor) => anchor.id)).toEqual([
      fixture.id.channel,
      fixture.id.customerKey,
    ]);
    expect(answer.metrics.map((anchor) => anchor.id)).toEqual([
      fixture.id.netSales,
      fixture.id.projectRevenue,
    ]);
    expect(answer.marts).toEqual([
      {
        id: fixture.id.martSales,
        name: `${fixture.prefix}_fct_sales`,
        freshness: await servedRun(fixture.db),
      },
    ]);
  });

  it("gives a field's value descriptions only where no row rule narrows the dataset", async () => {
    const plain = await serviceFor(fixture.sales).getDataset(caller(), {
      name: fixture.sales,
    });
    const pages = {
      value_names: plain.models.flatMap((model) =>
        model.fields.map((field) => ({
          field: `${model.name}.${field.name}`,
          datasets: [fixture.sales],
          descriptions: { A: "What A means." },
        })),
      ),
    } as never;
    const serviceWith = (rules: unknown[]) =>
      createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        reports: reportsFor(),
        pool: fixture.pool,
        authorizer: allowing(fixture.sales),
        catalog: { ...fixture.datasetCatalog, rowRules: () => rules } as never,
        audit: createAuditLog(auditPool, accessPool),
        pages,
      });
    const described = (answer: typeof plain) =>
      answer.models
        .flatMap((model) => model.fields)
        .filter((field) => field.value_descriptions !== undefined);

    expect(described(plain)).toEqual([]);
    const open = await serviceWith([]).getDataset(caller(), {
      name: fixture.sales,
    });
    const untagged = open.models
      .flatMap((model) => model.fields)
      .filter((field) => (field.policy_tags ?? []).length === 0);
    expect(untagged.length).toBeGreaterThan(0);
    expect(described(open).map((field) => field.name)).toEqual(
      untagged.map((field) => field.name),
    );
    const ruled = await serviceWith([{}]).getDataset(caller(), {
      name: fixture.sales,
    });
    expect(described(ruled)).toEqual([]);
  });

  it("summarizes only the date dimensions of visible metrics and fields", async () => {
    const reader = caller();
    const catalog = serviceFor(fixture.sales);
    const read = () => catalog.getDataset(reader, { name: fixture.sales });
    const setDate = (id: string, field: string) =>
      fixture.db.query(
        "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
        [
          id,
          {
            values: {
              date: field,
              periods: [],
              period: "all",
              compare: "none",
              grain: "day",
              breakdown: "none",
              breakdowns: {},
            },
          },
        ],
      );
    const date = fixture.id.channel.slice("dimension:".length);
    const privateField = fixture.id.restrictedKey.slice("dimension:".length);
    await setDate(fixture.id.netSales, date);
    await setDate(fixture.id.projectRevenue, date);
    await setDate(fixture.id.margin, privateField);
    expect((await read()).period_dimensions).toEqual([date]);
    expect(
      (await catalog.getMetric(reader, { name: fixture.id.netSales })).values
        ?.date,
    ).toBe(date);
    await setDate(fixture.id.projectRevenue, privateField);
    expect(await read()).not.toHaveProperty("period_dimensions");
    await fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
      [fixture.id.projectRevenue, { hidden: true }],
    );
    expect((await read()).period_dimensions).toEqual([date]);

    // The date field itself is still visible. Its model is not.
    await fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
      [fixture.id.salesModel, { hidden: true }],
    );
    const hidden = await read();
    expect(hidden.metrics.map((metric) => metric.id)).toContain(
      fixture.id.netSales,
    );
    expect(hidden).not.toHaveProperty("period_dimensions");
  });

  it("leaves a hidden model and its label out of the dataset", async () => {
    await fixture.db.query(
      `update catalog_node set attrs = attrs || '{"hidden": true}'::jsonb, label = $2 where id = $1`,
      [fixture.id.custModel, "Hidden customers label"],
    );
    const answer = await serviceFor(fixture.sales).getDataset(caller(), {
      name: fixture.sales,
    });
    expect(
      answer.models.some((model) => model.id === fixture.id.custModel),
    ).toBe(false);
    expect(JSON.stringify(answer)).not.toContain("Hidden customers label");
  });

  it("answers model labels without listing hidden fields", async () => {
    await fixture.db.query("update catalog_node set label = $2 where id = $1", [
      fixture.id.custModel,
      "Customers",
    ]);
    const answer = await serviceFor(fixture.sales).getDataset(caller(), {
      name: fixture.sales,
    });
    const model = answer.models.find(
      (model) => model.id === fixture.id.custModel,
    );
    expect(model?.label).toBe("Customers");
    expect(model?.fields).toEqual([]);
    expect(
      answer.relationships.some((join) => join.to.field === "cust_id"),
    ).toBe(true);
  });

  it("answers each field's policy tags with the tag's description", async () => {
    const tag = fixture.prefix;
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'Identifies a person.',
         jsonb_build_object('name', $1::text, 'description', 'Identifies a person.',
           'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
           'not_examples', '[]'::jsonb, 'owner', null, 'mask', 'sha256',
           'aggregates', 'allowed'))`,
      [tag],
    );
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('policy_tags', jsonb_build_array($2::text, 'undeclared')) where id = any($1::text[])`,
      [[fixture.id.customerKey, fixture.id.netSales], tag],
    );
    const service = serviceFor(fixture.sales);

    const dataset = datasetAnswer.parse(
      await service.getDataset(caller(), { name: fixture.sales }),
    );
    const metric = metricAnswer.parse(
      await service.getMetric(caller(), { name: fixture.ask.netSales }),
    );

    const notes = [
      {
        name: tag,
        description: "Identifies a person.",
        masked: true,
        mask: "sha256",
      },
      { name: "undeclared", description: null, masked: true, mask: "deny" },
    ];
    const fields = dataset.models.flatMap((model) => model.fields);
    expect(
      fields.find((field) => field.name === "customer_key")?.policy_tags,
    ).toEqual(notes);
    expect(
      fields.filter((field) => field.policy_tags !== undefined),
    ).toHaveLength(1);
    expect(metric.policy_tags).toEqual(notes);
  });

  it("answers the fallback, unfit masks and measure tags beside the tags", async () => {
    const tag = fixture.prefix;
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ('policy_tag:' || $1, 'policy_tag', 'semantic', $1, 'A rounded amount.',
         jsonb_build_object('name', $1::text, 'description', 'A rounded amount.',
           'applies_when', 'At the source.', 'examples', '["salary"]'::jsonb,
           'mask', 'round', 'round_step', 100, 'aggregates', 'allowed'))`,
      [tag],
    );
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object(
         'policy_tags', jsonb_build_array($2::text), 'policy_tags_fallback', true,
         'policy_tags_unfit', jsonb_build_array($2::text)) where id = any($1::text[])`,
      [[fixture.id.customerKey, fixture.id.netSales], tag],
    );
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object(
         'measure_policy_tags', jsonb_build_object('total', jsonb_build_array($2::text)),
         'measure_policy_tags_unfit', jsonb_build_object('total', jsonb_build_array($2::text)))
       where id = $1`,
      [fixture.id.salesModel, tag],
    );
    const service = serviceFor(fixture.sales);

    const dataset = datasetAnswer.parse(
      await service.getDataset(caller(), { name: fixture.sales }),
    );
    const metric = metricAnswer.parse(
      await service.getMetric(caller(), { name: fixture.ask.netSales }),
    );

    const model = dataset.models.find(
      (each) => each.id === fixture.id.salesModel,
    );
    const field = model?.fields.find((each) => each.name === "customer_key");
    expect(field?.policy_tags_fallback).toBe(true);
    expect(field?.policy_tags_unfit).toEqual([tag]);
    expect(model?.measure_policy_tags).toEqual({
      total: [
        {
          name: tag,
          description: "A rounded amount.",
          masked: true,
          mask: "deny",
        },
      ],
    });
    expect(model?.measure_policy_tags_unfit).toEqual({ total: [tag] });
    const other = dataset.models.find(
      (each) => each.id !== fixture.id.salesModel,
    );
    expect(other?.measure_policy_tags).toBeUndefined();
    expect(metric.policy_tags_fallback).toBe(true);
    expect(metric.policy_tags_unfit).toEqual([tag]);
  });

  it("keeps declared primary keys distinct from join keys", async () => {
    await fixture.db.query(
      `update catalog_node set attrs = attrs || '{"primary_key": true}'::jsonb where id = $1`,
      [fixture.id.customerKey],
    );
    const answer = await serviceFor(fixture.sales).getDataset(caller(), {
      name: fixture.sales,
    });
    expect(
      answer.models
        .flatMap((model) => model.fields)
        .filter((field) => field.primary_key)
        .map((field) => field.name),
    ).toEqual(["customer_key"]);
    expect(
      answer.models
        .flatMap((model) => model.fields)
        .find((field) => field.name === "cust_id"),
    ).toBeUndefined();
  });

  it("tells look-alikes apart and gives a dimension's text after its summary", async () => {
    const describe = (id: string, description: string, attrs: object) =>
      fixture.db.query(
        "update catalog_node set description = $2, attrs = attrs || $3::jsonb where id = $1",
        [id, description, JSON.stringify(attrs)],
      );
    const long = `${"a".repeat(239)} bc. Then more.`;
    const other = fixture.id.projectRevenue.split(".").at(-1) ?? "";
    await describe(fixture.id.netSales, "", {
      use_instead: `- [[${other}]]: sales with\n  refunds left in`,
    });
    await describe(fixture.id.projectRevenue, "", { use_instead: "" });
    await describe(fixture.id.channel, "Where it was sold. Null in a shop.", {
      summary: "Where it was sold.",
      defined_in_dataset: false,
    });
    const read = async () =>
      serviceFor(fixture.sales).getDataset(caller(), { name: fixture.sales });
    await describe(fixture.id.customerKey, "The customer.", {
      summary: "The customer.",
      defined_in_dataset: false,
    });
    const answer = await read();
    expect(
      answer.metrics.map((metric) => [metric.id, metric.use_instead]),
    ).toEqual([
      [fixture.id.netSales, `- [[${other}]]: sales with refunds left in`],
      [fixture.id.projectRevenue, undefined],
    ]);
    expect(
      answer.dimensions.map((field) => [field.summary, field.details]),
    ).toEqual([
      ["Where it was sold.", "Null in a shop."],
      ["The customer.", undefined],
    ]);
    // A first sentence past the summary's 240 characters is still given whole.
    await describe(fixture.id.channel, long, {
      summary: `${"a".repeat(239)} bc.`,
    });
    const [field] = (await read()).dimensions;
    expect(`${field?.summary ?? ""}${field?.details ?? ""}`).toBe(long);
  });

  it("answers each model with its fields and each relationship in the documented shape", async () => {
    const { prefix } = fixture;
    const answer = await serviceFor(fixture.sales).getDataset(caller(), {
      name: fixture.sales,
    });
    expect(answer.models.map((model) => [model.name, model.fields])).toEqual([
      [`${prefix}_cust_m`, []],
      [
        `${prefix}_sales_m`,
        [
          {
            name: "channel",
            type: "string",
            label: "Channel",
            hidden: false,
            primary_key: false,
          },
          {
            name: "customer_key",
            type: "number",
            label: "Customer key",
            hidden: false,
            primary_key: false,
          },
        ],
      ],
    ]);
    expect(answer.relationships).toEqual([
      {
        from: { model: `${prefix}_sales_m`, field: "customer_key" },
        to: { model: `${prefix}_cust_m`, field: "cust_id" },
        cardinality: "many_to_one",
        active: true,
        direction: "two_way",
      },
    ]);
  });

  it("answers the relationship that joins a field only another dataset sees to a caller of both", async () => {
    const { prefix } = fixture;
    const answer = await serviceFor(fixture.sales, fixture.finance).getDataset(
      caller(),
      { name: fixture.sales },
    );
    expect(answer.relationships).toEqual([
      {
        from: { model: `${prefix}_sales_m`, field: "channel" },
        to: { model: `${prefix}_cust_m`, field: "restricted_key" },
        cardinality: "one_to_one",
        active: false,
        direction: "one_way",
      },
      {
        from: { model: `${prefix}_sales_m`, field: "customer_key" },
        to: { model: `${prefix}_cust_m`, field: "cust_id" },
        cardinality: "many_to_one",
        active: true,
        direction: "two_way",
      },
    ]);
  });

  it("tells a list's plan the models of a join the reader is not shown, where it is active", async () => {
    const { sales, finance, id, prefix } = fixture;
    const pair = [`${prefix}_sales_m`, `${prefix}_cust_m`];
    const read = async (...datasets: string[]) => {
      const { relationships, unsure_joins } = await serviceFor(
        ...datasets,
      ).rowSchema(caller(), { name: sales });
      return [relationships.length, unsure_joins];
    };
    const patch = (node: string, attrs: object) =>
      fixture.db.query(
        "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
        [node, JSON.stringify(attrs)],
      );
    // A catalog that does not say which joins it leaves out.
    expect(await read(sales)).toEqual([1, null]);
    await patch(id.salesDataset, { uncatalogued_joins: [] });
    expect(await read(sales)).toEqual([1, []]);
    // An older runner's catalog does not say which of them are interval joins.
    const [a, b] = [...pair].sort();
    await patch(id.salesDataset, { uncatalogued_joins: [[a, b]] });
    expect(await read(sales)).toEqual([1, [[a, b]]]);
    for (const [active, intervals] of [
      [true, [[a, b]]],
      [false, []],
    ] as const) {
      await patch(id.salesDataset, { interval_joins: [[a, b, active]] });
      expect(
        await serviceFor(sales).rowSchema(caller(), { name: sales }),
      ).toMatchObject({ unsure_joins: [], interval_joins: intervals });
    }
    await patch(id.salesDataset, {
      uncatalogued_joins: [],
      interval_joins: [],
    });
    await patch(id.relRestricted, { active: true });
    expect(await read(sales)).toEqual([1, [pair]]);
    expect(await read(sales, finance)).toEqual([2, []]);
    const answer = await serviceFor(sales).getDataset(caller(), {
      name: sales,
    });
    expect(JSON.stringify(answer)).not.toContain("restricted_key");
    expect(answer).not.toHaveProperty("unsure_joins");
  });

  it("tells a list's plan what a field's definition names, and not for a metric", async () => {
    const { sales, id, prefix, db } = fixture;
    const { rows } = await db.query<{ id: string; name: string }>(
      `select n.id, n.name from catalog_edge e join catalog_node n on n.id = e.child_id
        where e.parent_id = $1 and e.edge_type = 'contains' and n.kind = 'dimension'
        order by n.id`,
      [id.salesModel],
    );
    const [field, other] = rows;
    if (field === undefined || other === undefined)
      throw new Error("two fields");
    const {
      rows: [metric],
    } = await db.query<{ name: string }>(
      "select name from catalog_node where kind = 'metric' and dataset = $1 order by id",
      [sales],
    );
    const patch = (node: string, attrs: object) =>
      db.query(
        "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
        [node, JSON.stringify(attrs)],
      );
    const model = `${prefix}_sales_m`;
    // Measures may share a name with a metric and with the model itself.
    const measures = ["total", metric?.name ?? "", model];
    await patch(id.salesModel, {
      measure_reads: Object.fromEntries(
        measures.map((each) => [each, [other.name]]),
      ),
    });
    const plain = "{{ #SOURCE.amount }}";
    await patch(field.id, { format: "#,##0.0" });
    for (const [attrs, reads] of [
      [{ reads: [`${model}.${other.name}`] }, [`${model}.${other.name}`]],
      [{ reads: [other.name.toUpperCase()] }, [`${model}.${other.name}`]],
      [
        { reads: ["total", "customer_key"] },
        [`${model}.total`, `${model}.customer_key`],
      ],
      [{ reads: [`${model}.total`] }, [`${model}.total`]],
      [{ reads: [] }, []],
      // A metric, a model named whole, a word nothing has, and not certain.
      [{ reads: [metric?.name ?? "", other.name] }, null],
      [{ reads: [model] }, null],
      [{ reads: ["elsewhere.name"] }, null],
      [{ reads: ["unheard_of"] }, null],
      [{ reads: null, aql: plain }, null],
      // An older runner's catalog says what a plain column is and no more.
      [{ aql: plain }, []],
      [{ aql: `upper({{ ${other.name} }})` }, null],
    ] as const) {
      await db.query(
        "update catalog_node set attrs = attrs - 'reads' where id = $1",
        [field.id],
      );
      await patch(field.id, attrs);
      const { models } = await serviceFor(sales).rowSchema(caller(), {
        name: sales,
      });
      const found = models.find(({ name }) => name === model);
      expect(
        found?.fields.find(({ name }) => name === field.name)?.reads,
        JSON.stringify(attrs),
      ).toEqual(reads);
      expect(
        found?.fields.find(({ name }) => name === field.name)?.format,
      ).toBe("#,##0.0");
      expect(found?.measures).toEqual(
        Object.fromEntries(
          measures.map((each) => [each, [`${model}.${other.name}`]]),
        ),
      );
    }
  });

  // Most relationships were counted before a hidden end took one out, so a
  // dataset at the limit read as cut.
  describe("the limit on relationships", () => {
    const addRelationships = (count: number) =>
      fixture.db.query(
        `with made as (
           insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
           select 'relationship:' || $1 || '/extra_' || n, 'relationship', 'semantic', 'extra_' || n,
                  (select attrs from catalog_node where id = $2), $1, array[$1]
             from generate_series(1, $3::int) as n
           returning id)
         insert into catalog_edge (child_id, parent_id, level, edge_type)
         select made.id, joined.id, 'column', 'joins'
           from made cross join (values ($4), ($5)) as joined(id)`,
        [
          fixture.sales,
          fixture.id.relSales,
          count,
          fixture.id.customerKey,
          fixture.id.custId,
        ],
      );

    it("counts the relationships a caller sees, not those a hidden field took out", async () => {
      // relSales and 199 more make 200; relRestricted has a hidden end.
      await addRelationships(199);
      const answer = await serviceFor(fixture.sales).getDataset(caller(), {
        name: fixture.sales,
      });
      expect(answer.relationships).toHaveLength(200);
      expect(answer.truncated).toBe(false);
    });

    it("says the list was cut when the caller sees more than the limit", async () => {
      await addRelationships(200);
      const answer = await serviceFor(fixture.sales).getDataset(caller(), {
        name: fixture.sales,
      });
      expect(answer.relationships).toHaveLength(200);
      expect(answer.truncated).toBe(true);
      expect(answer).not.toHaveProperty("period_dimensions");
    });
  });

  it("answers a dataset with no relationship an empty list", async () => {
    const answer = await serviceFor(fixture.eu).getDataset(caller(), {
      name: fixture.eu,
    });
    expect(answer.relationships).toEqual([]);
  });

  it("is answered 503 when a relationship's attrs name a field it does not join", async () => {
    await fixture.db.query(
      `update catalog_node set attrs = jsonb_set(attrs, '{to,field}', '"other"') where id = $1`,
      [fixture.id.relSales],
    );
    const error = await refusalOf(
      serviceFor(fixture.sales).getDataset(caller(), { name: fixture.sales }),
    );
    expect(error).toMatchObject({ status: 503, code: "unavailable" });
  });

  it("is answered 503 when a relationship's cardinality is none the shape knows", async () => {
    await fixture.db.query(
      `update catalog_node set attrs = jsonb_set(attrs, '{cardinality}', '"many_to_many"') where id = $1`,
      [fixture.id.relSales],
    );
    const error = await refusalOf(
      serviceFor(fixture.sales).getDataset(caller(), { name: fixture.sales }),
    );
    expect(error).toMatchObject({ status: 503, code: "unavailable" });
  });
});

describe("getTerm", () => {
  it("finds a term file by alias and lists the metrics it is related to", async () => {
    const answer = await serviceFor(fixture.sales).getTerm(caller(), {
      name: fixture.ask.cohort.toUpperCase(),
    });
    expect(termAnswer.parse(answer)).toEqual(answer);
    expect(answer).toMatchObject({
      id: fixture.id.term,
      kind: "term",
      definition: "Customers by first order month.",
      domain: "customers.retention",
    });
    expect(answer.related_metrics.map((anchor) => anchor.id)).toEqual([
      fixture.id.netSales,
    ]);
  });

  it("finds a dimension that is a term by its alias, with the metrics that use it", async () => {
    const answer = await serviceFor(fixture.sales).getTerm(caller(), {
      name: fixture.ask.channel,
    });
    expect(answer).toMatchObject({ id: fixture.id.channel, kind: "dimension" });
    expect(answer.related_metrics.map((anchor) => anchor.id)).toEqual([
      fixture.id.netSales,
    ]);
  });

  it("answers a term file to a caller who may describe no dataset, without the metrics", async () => {
    const answer = await serviceFor().getTerm(caller(), {
      name: fixture.ask.cohort,
    });
    expect(answer.id).toBe(fixture.id.term);
    expect(answer.related_metrics).toEqual([]);
  });
});

describe("the audit log", () => {
  it("writes one row for an allowed call, naming the node and the rows", async () => {
    const principal = caller();
    await serviceFor(fixture.sales).getMetric(principal, {
      name: fixture.ask.turnover,
    });
    expect(await auditRows(principal.id)).toEqual([
      {
        action: "describe",
        resource_kind: "catalog",
        resource_id: fixture.id.netSales,
        decision: "allow",
        reason: null,
        status: "ok",
        rows: 1,
        dataset: fixture.sales,
      },
    ]);
  });

  it("writes one deny row for a hidden metric, and none that tells it from a missing one", async () => {
    const principal = caller();
    const service = serviceFor(fixture.sales);
    await refusalOf(service.getMetric(principal, { name: fixture.ask.margin }));
    await refusalOf(
      service.getMetric(principal, { name: `${fixture.finance}.nothing` }),
    );
    const rows = await auditRows(principal.id);
    expect(rows.map((row) => [row.decision, row.reason, row.status])).toEqual([
      ["deny", "not_found", "metric_not_found"],
      ["deny", "not_found", "metric_not_found"],
    ]);
    expect(rows.map((row) => row.resource_id)).toEqual([
      `metric:${fixture.ask.margin}`,
      `metric:${fixture.finance}.nothing`,
    ]);
  });

  it("names a name that is not a name by its hash", async () => {
    const principal = caller();
    await refusalOf(
      serviceFor(fixture.sales).getMetric(principal, { name: "bad\u0000name" }),
    );
    const hash = createHash("sha256").update("bad\u0000name").digest("hex");
    expect((await auditRows(principal.id))[0]).toMatchObject({
      resource_id: `(invalid name) ${hash}`,
      reason: "invalid_name",
    });
  });
});

describe("a stored value that breaks an answer's shape", () => {
  it("is answered 503 with exactly one deny row, never a 500 without one", async () => {
    const run = await fixture.db.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, status) values ('chain', 'manual', 'abc', 'passed') returning id",
    );
    // A rollback that names no run it went back to.
    await fixture.db.query(
      "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1, 'rollback', 'rollback', '2999-01-01', 1, 'passed', '{}')",
      [run.rows[0]?.id],
    );
    const principal = caller();
    const error = await refusalOf(
      serviceFor(fixture.sales).getMetric(principal, {
        name: fixture.ask.netSales,
      }),
    );
    expect(error).toMatchObject({ status: 503, code: "unavailable" });
    expect(await auditRows(principal.id)).toMatchObject([
      { decision: "deny", reason: "internal", status: "unavailable" },
    ]);
  });
});

describe("an exact id and many alias matches", () => {
  it("answers the exact id, not ambiguous_name, however many others carry it as an alias", async () => {
    const asked = fixture.ask.netSales;
    const duplicates = Array.from({ length: 13 }, (_, index) => ({
      id: `metric:${fixture.sales}.${fixture.prefix}_dup_${String(index).padStart(2, "0")}`,
      name: `${fixture.prefix}_dup_${String(index)}`,
    }));
    for (const duplicate of duplicates)
      await fixture.db.query(
        "insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets) values ($1, 'metric', 'semantic', $2, $3, $4, $5)",
        [
          duplicate.id,
          duplicate.name,
          JSON.stringify({ aliases: [asked] }),
          fixture.sales,
          [fixture.sales],
        ],
      );
    const answer = await serviceFor(fixture.sales).getMetric(caller(), {
      name: asked,
    });
    expect(answer.id).toBe(fixture.id.netSales);
  });
});

describe("a catalog with nodes and no passed sync", () => {
  it("is answered 503 and recorded, never as a 500 without an audit row", async () => {
    await fixture.db.query("savepoint no_sync");
    try {
      await fixture.db.query("delete from catalog_sync");
      const principal = caller();
      const error = await refusalOf(
        serviceFor(fixture.sales).getMetric(principal, {
          name: fixture.ask.netSales,
        }),
      );
      expect(error).toMatchObject({ status: 503, code: "unavailable" });
      expect(error.cause).toBeInstanceOf(Error);
      expect(await auditRows(principal.id)).toMatchObject([
        { decision: "deny", status: "unavailable" },
      ]);
    } finally {
      await fixture.db.query("rollback to savepoint no_sync");
    }
  });
});

// In this file and not in a *_security_test: it reads the superuser's password
// from the environment, as catalog_schema.test.ts does, and the core-secrets
// test counts every variable the api's non-.test files read.
describe("the grants of api_rw", () => {
  // migrator may not become api_rw, so this one test seeds as the server's
  // superuser, still in a transaction that is rolled back.
  it("lets api_rw read every table and column the service reads", async () => {
    const url = new URL(roleUrl("migrator"));
    url.username = "postgres";
    url.password = process.env.POSTGRES_PASSWORD ?? "postgres_test";
    const superuser = new pg.Pool({ connectionString: url.href });
    const seeded = await seedCatalog(superuser);
    try {
      await seeded.db.query("set local role api_rw");
      const who = await seeded.db.query<{ current_user: string }>(
        "select current_user",
      );
      expect(who.rows[0]?.current_user).toBe("api_rw");
      const principal = caller();
      const catalog = createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        reports: reportsFor(),
        pool: seeded.pool,
        authorizer: allowing(seeded.sales),
        catalog: seeded.datasetCatalog,
        audit: createAuditLog(auditPool, accessPool),
      });
      // The metric reads catalog_node, catalog_edge, catalog_sync and
      // run_step; the dataset and the walk read the rest of what their
      // statements name.
      const metric = await catalog.getMetric(principal, {
        name: seeded.ask.netSales,
      });
      expect(metric.lineage_summary.root_columns).toHaveLength(1);
      expect(
        (await catalog.getDataset(principal, { name: seeded.sales })).marts,
      ).toHaveLength(1);
      const walked = await catalog.traceLineage(principal, {
        node: seeded.id.net,
        direction: "both",
        level: "column",
        depth: 10,
      });
      expect(walked.nodes.length).toBeGreaterThan(1);
    } finally {
      await seeded.remove();
      await superuser.end();
    }
  });
});

describe("servedRun", () => {
  /** Runs in a transaction that is rolled back, with steps dated far ahead so nothing committed is newer. */
  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>) {
    const client = await migrator.connect();
    try {
      await client.query("begin");
      return await work(client);
    } finally {
      await client.query("rollback");
      client.release();
    }
  }
  const step = (
    client: pg.PoolClient,
    runId: string,
    kind: string,
    at: string,
    detail: object = {},
    status = "passed",
  ) =>
    client.query(
      "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1, $2, $2, $3, 1, $4, $5) returning id",
      [runId, kind, at, status, JSON.stringify(detail)],
    );
  const newRun = async (client: pg.PoolClient) =>
    (
      await client.query<{ id: string }>(
        "insert into run (job, trigger, git_sha, status) values ('chain', 'manual', 'abc', 'passed') returning id",
      )
    ).rows[0]?.id as string;

  it("is the run of the newest passed publish, and a rollback names the run it went back to", async () => {
    await inTransaction(async (client) => {
      const first = await newRun(client);
      const second = await newRun(client);
      await step(client, first, "publish", "2999-01-01T00:00:00Z");
      expect(await servedRun(client)).toEqual({
        run_id: first,
        published_at: "2999-01-01T00:00:00.000Z",
      });
      await step(client, second, "publish", "2999-01-02T00:00:00Z");
      expect((await servedRun(client))?.run_id).toBe(second);
      // A failed publish serves nothing.
      await step(
        client,
        first,
        "publish",
        "2999-01-03T00:00:00Z",
        {},
        "failed",
      );
      expect((await servedRun(client))?.run_id).toBe(second);
      await step(client, second, "rollback", "2999-01-04T00:00:00Z", {
        run_id: first,
      });
      expect(await servedRun(client)).toEqual({
        run_id: first,
        published_at: "2999-01-04T00:00:00.000Z",
      });
    });
  });
  it("uses the reconciled marker when the recording run's own publish fails", async () => {
    const client = fixture.db;
    const marker = await newRun(client);
    const writer = await newRun(client);
    await client.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values ($1,'reconcile_publish','publish','2999-02-01',0,'passed',$2)",
      [
        writer,
        JSON.stringify({
          run_id: marker,
          marts: ["fct_orders"],
          empty: false,
          reconciled: true,
        }),
      ],
    );
    await step(client, writer, "publish", "2999-02-02", {}, "failed");
    expect(await servedRun(client)).toEqual({
      run_id: marker,
      published_at: "2999-02-01T00:00:00.000Z",
    });
    await client.query("update run set status='failed' where id=$1", [writer]);
    expect((await servedRun(client))?.run_id).toBe(marker);
    const catalog = serviceFor(fixture.sales);
    expect(
      (await catalog.getMetric(caller(), { name: fixture.ask.netSales }))
        .freshness?.run_id,
    ).toBe(marker);
    expect(
      (await catalog.getDataset(caller(), { name: fixture.sales })).marts[0]
        ?.freshness?.run_id,
    ).toBe(marker);
    await step(client, writer, "rollback", "2999-02-03", { run_id: marker });
    expect((await servedRun(client))?.run_id).toBe(marker);
  });
});

it("keeps a dataset separate from its contained model in lineage", async () => {
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'table', 'contains')",
    [fixture.id.salesDataset, fixture.id.salesModel],
  );
  const answer = await serviceFor(fixture.sales).traceLineage(caller(), {
    node: fixture.id.salesDataset,
    direction: "up",
    level: "table",
    depth: 1,
  });
  expect(
    answer.nodes.find((node) => node.id === fixture.id.salesDataset),
  ).toMatchObject({ table: null });
});

const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => accessPool.end());
