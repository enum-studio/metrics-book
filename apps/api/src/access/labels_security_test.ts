// Labels organize and never open a dataset (docs/decisions/labels.md). These
// tests ask the real Cerbos, with the project's shipped dataset policies, and
// read the catalog on real Postgres: a label: tag never opens a dataset for
// viewer or <domain>_viewer, a label that reads as a sensitivity word closes
// nothing, and the catalog decides the same with labels as without.
import { DEFAULT_UI } from "../services/ui.js";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "../services/catalog.js";
import { createReportService } from "../services/reports.js";
import { type AccessResource, createAuthorizer } from "./authorize.js";
import { loadDatasetCatalog } from "./catalog.js";
import type { PageCatalog } from "./page-catalog.js";
import type { Report } from "./report-catalog.js";
import { ServiceError } from "../services/service-error.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";

const cerbos = createAuthorizer(cerbosUrl());
const PREFIX = "labels-security-";

/** The domains these projects declare restricted in access/domains.yml. */
const RESTRICTED = ["finance"];

/**
 * Whether a principal with roles may query each dataset, asked of Cerbos with
 * the attributes the api sends: the datasets are baked into a project's
 * catalog as mb build writes it, with finance declared restricted, and read
 * back the way the api reads them at start.
 */
async function reads(roles: string[], tags: Record<string, string[]>) {
  const project = mkdtempSync(join(tmpdir(), "mb-labels-"));
  try {
    writeProjectCatalog(
      project,
      {
        datasets: Object.entries(tags).map(([name, each]) => ({
          name,
          tags: each,
          template: null,
        })),
      },
      RESTRICTED,
    );
    const catalog = loadDatasetCatalog(project);
    const resources = await Promise.all(
      Object.keys(tags).map(async (id): Promise<AccessResource> => {
        const attr = await catalog.attributes(id);
        if (attr === null) throw new Error(`${id} is not in the catalog`);
        return { kind: "dataset", id, attr };
      }),
    );
    return await cerbos.authorize(person(roles, PREFIX), "query", resources);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

describe("a label never decides a dataset for viewer or a domain viewer", () => {
  it("keeps a dataset whose only tag is a label closed to viewer, exactly as one with no tags", async () => {
    const tags = {
      untagged: [],
      only_label: ["label:shopify"],
      only_labels: ["label:marketing", "label:viewer", "label:open"],
    };
    expect(await reads(["viewer"], tags)).toEqual([false, false, false]);
    // A domain viewer meets the same closed dataset.
    expect(await reads(["sales_viewer"], tags)).toEqual([false, false, false]);
    expect(await reads(["admin"], tags)).toEqual([true, true, true]);
  });

  it("neither opens nor closes a dataset when a label holds restricted or sensitive: its domain decides", async () => {
    const open = {
      plain: ["domain:sales"],
      restricted: ["domain:sales", "label:restricted"],
      sensitive: ["domain:sales", "label:sensitive_customers"],
      restricted_word: ["domain:sales", "label:customers_restricted_data"],
    };
    // A label is a topic: in the unrestricted sales domain, viewer reads every
    // one of them, exactly as the one without a label.
    expect(await reads(["viewer"], open)).toEqual([true, true, true, true]);
    // A domain viewer reads domain:sales whatever else the tags hold, with or
    // without the label: the label changes nothing it sees.
    expect(await reads(["sales_viewer"], open)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    // A restricted domain still closes it, with or without a label beside it,
    // and a label that reads as open opens nothing.
    const closed = {
      restricted: ["domain:finance"],
      restricted_labelled: ["domain:finance", "label:sales"],
      restricted_open: ["domain:finance", "label:open", "label:viewer"],
    };
    expect(await reads(["viewer"], closed)).toEqual([false, false, false]);
    expect(await reads(["sales_viewer"], closed)).toEqual([
      false,
      false,
      false,
    ]);
    expect(await reads(["finance_viewer"], closed)).toEqual([true, true, true]);
  });

  it("never lets a label stand in for domain:<domain>", async () => {
    const tags = {
      label_sales: ["label:sales"],
      label_domain: ["label:domain_sales"],
      finance_labelled_sales: ["domain:finance", "label:sales"],
    };
    expect(await reads(["sales_viewer"], tags)).toEqual([false, false, false]);
    // The dataset's own domain still decides.
    expect(await reads(["finance_viewer"], tags)).toEqual([false, false, true]);
  });

  it("leaves a malformed label: spelling to the project's rules, which the shipped policies do not read", async () => {
    // Not a label (a capital letter), so Cerbos still sees it in tags, but the
    // reader rules decide on the declared domain alone: open in sales, closed
    // in the restricted finance domain.
    expect(
      await reads(["viewer"], {
        malformed: ["domain:sales", "label:Restricted"],
        malformed_finance: ["domain:finance", "label:Open"],
      }),
    ).toEqual([true, false]);
  });

  it("drops label: tags from the baked dataset catalog the api reads at start", () => {
    const project = mkdtempSync(join(tmpdir(), "mb-labels-"));
    try {
      writeProjectCatalog(project, {
        datasets: [
          {
            name: "labelled",
            tags: ["label:shopify", "domain:sales", "label:restricted"],
            template: null,
          },
        ],
      });
      return expect(
        loadDatasetCatalog(project).attributes("labelled"),
      ).resolves.toEqual({
        tags: ["domain:sales"],
        template: null,
        domain: "sales",
        restricted: false,
        declared: true,
      });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("the catalog decides the same with labels as without", () => {
  const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
  const principals: string[] = [];
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await seedCatalog(migrator);
  });
  afterEach(() => fixture.remove());
  afterAll(async () => {
    await migrator.query(
      "delete from audit_event where principal_id = any($1::text[])",
      [principals],
    );
    await Promise.all([migrator.end(), auditPool.end(), accessPool.end()]);
  });

  const visible = async (roles: string[]) => {
    const principal = person(roles, PREFIX);
    principals.push(principal.id);
    const audit = createAuditLog(auditPool, accessPool);
    const reports = createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      reports: new Map<string, Report>(),
      catalog: fixture.datasetCatalog,
      authorizer: cerbos,
      audit,
      projectRoot: process.cwd(),
    });
    const service = createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool: fixture.pool,
      authorizer: cerbos,
      catalog: fixture.datasetCatalog,
      audit,
      reports,
    });
    const tree = await service.catalogTree(principal);
    const mine = (nodes: { name: string }[]) =>
      nodes
        .map((node) => node.name)
        .filter((name) => name.includes(fixture.prefix))
        .sort();
    return {
      datasets: mine(tree.datasets),
      metrics: mine(tree.domains.flatMap((domain) => domain.metrics)),
    };
  };

  const labelReads = (
    roles: string[],
    extra: Partial<Parameters<typeof createCatalogService>[0]> = {},
  ) => {
    const principal = person(roles, PREFIX);
    principals.push(principal.id);
    const audit = createAuditLog(auditPool, accessPool);
    return {
      principal,
      service: createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        pool: fixture.pool,
        authorizer: cerbos,
        catalog: fixture.datasetCatalog,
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
        ...extra,
      }),
    };
  };

  it("counts and names only the labelled resources the caller may see, and audits the read", async () => {
    const { db, id, prefix } = fixture;
    const label = `l${prefix}`;
    await db.query(
      "insert into catalog_label (name, description, applies_when, color) values ($1, 'Work.', 'Label work.', 'green')",
      [label],
    );
    await db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('labels', jsonb_build_array($2::text))
        where id = any($1::text[])`,
      [[id.netSales, id.margin, id.salesDataset, id.financeDataset], label],
    );
    const counts = async (roles: string[]) => {
      const { service, principal } = labelReads(roles);
      const listed = await service.listLabels(principal);
      const shown = await service.getLabel(principal, { name: label });
      return {
        counts: listed.labels.find((each) => each.name === label)?.counts,
        names: shown.resources.map((each) => each.id).sort(),
        text: JSON.stringify([listed, shown]),
        principal,
      };
    };

    const sales = await counts(["sales_viewer"]);
    expect(sales.counts).toEqual({ dataset: 1, metric: 1 });
    expect(sales.names).toEqual([id.netSales, id.salesDataset].sort());
    expect(sales.text).not.toContain(fixture.finance);
    expect(sales.text).not.toContain("margin");
    const finance = await counts(["finance_viewer"]);
    expect(finance.names).toEqual([id.financeDataset, id.margin].sort());
    expect(finance.text).not.toContain(`${prefix}_net_sales`);
    const nobody = await counts([]);
    expect(nobody.counts).toEqual({});
    expect(nobody.names).toEqual([]);
    expect((await counts(["admin"])).counts).toEqual({ dataset: 2, metric: 2 });

    const { rows } = await migrator.query(
      "select resource_kind, resource_id, decision from audit_event where principal_id = $1 order by resource_id",
      [sales.principal.id],
    );
    expect(rows).toEqual([
      {
        resource_kind: "catalog",
        resource_id: `label:${label}`,
        decision: "allow",
      },
      { resource_kind: "catalog", resource_id: "labels", decision: "allow" },
    ]);
  });

  it("counts and names a sync, an action, a record type and an alert only for a caller who may see it", async () => {
    const { db, prefix } = fixture;
    const label = `x${prefix}`;
    await db.query(
      "insert into catalog_label (name, description, applies_when) values ($1, 'Work.', 'Label work.')",
      [label],
    );
    const sync = (name: string, datasets: string[], example: boolean) => ({
      name,
      model: "model.shop.orders",
      trigger: "manual" as const,
      labels: [label],
      datasets,
      example,
    });
    const pages = {
      shell: { groups: [] },
      pages: [],
      connections: [],
      actions: [
        {
          name: `sales_action`,
          label: "Sales action",
          entity: `${prefix}_sales_m.channel`,
          fields: [],
          target: { records: "note" },
          roles: ["sales_viewer", "finance_viewer"],
          labels: [label],
        },
      ],
      record_types: [
        {
          name: "finance_note",
          entity: `${prefix}_fin_m.margin`,
          key: "margin",
          fields: [],
          edit: "none",
          labels: [label],
        },
        {
          name: "attached_note",
          attach: { metrics: "any", date: "point", narrow_by: [] },
          fields: [],
          edit: "none",
          labels: [label],
        },
      ],
      alert_rules: [
        {
          name: "net_sales_drop",
          metric: { dataset: fixture.sales, metric: `${prefix}_net_sales` },
          when: { below: 1 },
          grain: "day",
          severity: "info",
          notify: ["admin"],
          labels: [label],
        },
      ],
    } as unknown as PageCatalog;
    // The alert rule needs a source: the current catalog's deployed commit, a
    // source digest on its dataset and no row scope.
    await db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('semantic_source_digest', $2::text, 'row_scoped', false)
        where id = $1`,
      [fixture.id.salesDataset, "b".repeat(64)],
    );
    const syncs = [
      sync("sales_example", [fixture.sales], true),
      sync("finance_example", [fixture.finance], true),
      sync("sales_live", [fixture.sales], false),
    ];
    const seen = async (
      roles: string[],
      live?: () => Promise<ReadonlySet<string>>,
    ) => {
      const { service, principal } = labelReads(roles, {
        pages,
        reverseEtl: { syncs },
        commit: createHash("sha1").update(prefix).digest("hex"),
      });
      const listed = await service.listLabels(principal, live);
      const shown = await service.getLabel(principal, { name: label }, live);
      return {
        counts: listed.labels.find((each) => each.name === label)?.counts,
        names: shown.resources.map((each) => each.id).sort(),
        text: JSON.stringify([listed, shown]),
      };
    };

    const sales = await seen(["sales_viewer"]);
    expect(sales.names).toEqual(
      [
        "action:sales_action",
        "alert:net_sales_drop",
        "record_type:attached_note",
        "sync:sales_example",
      ].sort(),
    );
    expect(sales.names).toContain("alert:net_sales_drop");
    expect(sales.counts).toEqual({
      action: 1,
      alert: 1,
      record_type: 1,
      sync: 1,
    });
    expect(sales.text).not.toContain("finance_example");
    expect(sales.text).not.toContain("finance_note");
    const finance = await seen(["finance_viewer"]);
    expect(finance.names).toEqual(
      [
        "record_type:attached_note",
        "record_type:finance_note",
        "sync:finance_example",
      ].sort(),
    );
    expect(finance.text).not.toContain("sales_action");
    expect(finance.text).not.toContain("sales_example");
    expect((await seen([])).names).toEqual([]);
    // A running sync shows only to a caller the ops read lets see it.
    expect(
      (
        await seen(["sales_viewer"], () =>
          Promise.resolve(new Set(["sales_live"])),
        )
      ).names,
    ).toContain("sync:sales_live");
    expect(
      (
        await seen(["sales_viewer"], () =>
          Promise.reject(new ServiceError(403, "forbidden", "No ops read.")),
        )
      ).names,
    ).not.toContain("sync:sales_live");
  });

  it("answers an undeclared label exactly like a missing one", async () => {
    const { service, principal } = labelReads(["admin"]);
    const refusal = (name: string) =>
      service.getLabel(principal, { name }).then(
        () => null,
        (error: unknown) => JSON.stringify(error),
      );
    expect(await refusal("no_such_label")).toEqual(await refusal("Not A Name"));
    expect(await refusal("no_such_label")).toContain("label_not_found");
  });

  it("shows each role the same datasets and metrics after every node and dataset is labelled", async () => {
    const roles = [["viewer"], ["sales_viewer"], ["finance_viewer"], []];
    const before = await Promise.all(roles.map(visible));
    // Each dataset gets a label that would read as open, or as
    // another domain, in the catalog the runner publishes and in the baked
    // file the api decides on.
    await fixture.db.query(
      `update catalog_node set attrs = jsonb_set(attrs, '{tags}',
         coalesce(attrs->'tags', '[]'::jsonb) || '["label:marketing", "label:finance", "label:viewer"]'::jsonb)
       where id like '%' || $1 || '%'`,
      [fixture.prefix],
    );
    writeProjectCatalog(
      fixture.project,
      {
        datasets: [
          { name: fixture.sales, tags: ["domain:sales"] },
          { name: fixture.eu, tags: ["domain:sales"] },
          {
            name: fixture.finance,
            tags: ["domain:finance"],
          },
        ].map((each) => ({
          ...each,
          tags: [
            "label:marketing",
            ...each.tags,
            "label:finance",
            "label:viewer",
          ],
          template: "ecommerce@1",
        })),
      },
      ["finance"],
    );
    fixture.datasetCatalog = loadDatasetCatalog(fixture.project);
    const after = await Promise.all(roles.map(visible));
    expect(after).toEqual(before);
    // The comparison is not empty: viewer and sales_viewer see sales, and
    // nobody without a role sees anything.
    expect(before[1]?.datasets).toContain(fixture.sales);
    expect(before[1]?.datasets).not.toContain(fixture.finance);
    expect(before[2]?.datasets).toContain(fixture.finance);
    expect(before[3]).toEqual({ datasets: [], metrics: [] });
  });
});
