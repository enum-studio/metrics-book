import { DEFAULT_UI } from "./ui.js";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  allowing,
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import type { LineageNode } from "./catalog-shapes.js";
import { createCatalogService } from "./catalog.js";
import { createReportService } from "./reports.js";

vi.setConfig({ testTimeout: 60_000 });

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const principals: string[] = [];
let fixture: Fixture;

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
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

async function manifestSeenBy(datasets: string[]) {
  const principal = person(["viewer"], "lineage-manifest-");
  principals.push(principal.id);
  const answer = await createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      reports: new Map(),
      catalog: fixture.datasetCatalog,
      authorizer: allowing(...datasets),
      audit: createAuditLog(auditPool, api),
      projectRoot: process.cwd(),
    }),
    pool: fixture.pool,
    authorizer: allowing(...datasets),
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, api),
  }).traceLineage(principal, {
    node: fixture.id.stg,
    direction: "up",
    level: "column",
    depth: 1,
  });
  return answer.nodes.find(
    (node): node is LineageNode =>
      node.kind === "node" && node.id === fixture.id.stg,
  )?.manifest;
}

it("hides a metric the reader may not see in a model's grain", async () => {
  const hidden = `${fixture.prefix}_margin`;
  await fixture.db.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
    [
      fixture.id.stg,
      JSON.stringify({
        manifest: {
          access: "public",
          contract_enforced: true,
          version: null,
          deprecation_date: null,
          grain: `One row per order, as ${hidden} counts them.`,
        },
      }),
    ],
  );
  const seen = await manifestSeenBy([fixture.sales, fixture.eu]);
  expect(seen?.grain).toContain("One row per order");
  expect(JSON.stringify(seen)).not.toContain(hidden);
  // A reader who may see the metric reads the grain as written.
  const all = await manifestSeenBy([
    fixture.sales,
    fixture.eu,
    fixture.finance,
  ]);
  expect(all?.grain).toContain(hidden);
});

it("names a model's primary key only when the reader sees every column of it", async () => {
  await fixture.db.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'contains')",
    [fixture.id.stgCost, fixture.id.stg],
  );
  const write = (primary_key: string[]) =>
    fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
      [
        fixture.id.stg,
        JSON.stringify({
          manifest: {
            access: null,
            contract_enforced: false,
            version: null,
            deprecation_date: null,
            grain: null,
            primary_key,
          },
        }),
      ],
    );
  await write(["net", "cost"]);
  // cost is a finance column: the sales reader gets no key, not half of one.
  const sales = await manifestSeenBy([fixture.sales, fixture.eu]);
  expect(sales?.primary_key).toBeNull();
  expect(JSON.stringify(sales)).not.toContain("cost");
  const finance = await manifestSeenBy([fixture.sales, fixture.finance]);
  expect(finance?.primary_key).toEqual(["net", "cost"]);
  await write(["net"]);
  expect(
    (await manifestSeenBy([fixture.sales, fixture.eu]))?.primary_key,
  ).toEqual(["net"]);
});
