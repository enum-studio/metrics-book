import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  buildLargeCatalog,
  seedLargeCatalog,
  type LargeCatalog,
} from "../../test/large-catalog.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { build, from, signIn } from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createAuthorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { forgetCatalogGraph, keepCatalogGraphWarm } from "./catalog-graph.js";
import { createCatalogService } from "./catalog.js";
import { createPageService } from "./pages.js";

// Diagnostic: the first request after a catalog change, with and without
// the graph keeper, on two pages' definitions and a dataset definition, at
// the larger project's catalog size.
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const prefix = `k${String(Date.now() % 1e9)}`;
const sha = "7".repeat(40);
let built: LargeCatalog;
let project: string;

beforeAll(async () => {
  built = buildLargeCatalog(prefix);
  project = mkdtempSync(join(tmpdir(), "mb-keeper-"));
  const db = await migrator.connect();
  try {
    await db.query("begin");
    await seedLargeCatalog(db, built, { embeddings: false });
    await db.query(
      "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
      [sha],
    );
    await db.query("commit");
    await db.query("analyze catalog_node; analyze catalog_edge");
  } finally {
    db.release();
  }
  writeProjectCatalog(project, {
    datasets: built.datasets.map((name, index) => ({
      name,
      tags: [`domain:area${String(index % 5)}`],
      template: null,
    })),
  });
}, 600_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where strpos(id, $1) > 0", [
    prefix,
  ]);
  await migrator.query("delete from catalog_sync where git_sha = $1", [sha]);
  rmSync(project, { recursive: true, force: true });
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

function pages(): PageCatalog {
  const metrics = built.nodes.filter((node) => node.kind === "metric");
  const ref = (at: number) => {
    const node = metrics[at % metrics.length];
    return { dataset: node?.dataset ?? "", metric: node?.name ?? "" };
  };
  const page = (
    path: string,
    sections: unknown[],
  ): PageCatalog["pages"][number] => ({
    path,
    title: path,
    subtitle: "",
    parent: null,
    subpages: [],
    tab: path,
    kind: "dashboard",
    parameter: null,
    dimension: null,
    filters: ["period"],
    exports: ["present", "pdf"],
    csv: true,
    audience: "everyone",
    sections: sections as PageCatalog["pages"][number]["sections"],
  });
  return {
    shell: {
      groups: [{ name: "Sales", pages: ["overview", "profit"] }],
      filters: [{ name: "period", kind: "period", default: "last_30_days" }],
      exports: ["present", "pdf"],
      csv: true,
    },
    pages: [
      page("overview", [
        { blocks: [{ kpi_tiles: { metrics: [ref(0), ref(1), ref(2), ref(3)] } }] },
        { blocks: [{ trend: { metrics: [ref(0)], draw: "step_chart" } }] },
        { blocks: [{ table: { columns: ["day", ref(0), ref(4), ref(1), ref(5)] } }] },
      ]),
      page("profit", [
        { blocks: [{ kpi_tiles: { metrics: [ref(40), ref(41), ref(42)] } }] },
        { blocks: [{ trend: { metrics: [ref(43), ref(44)] } }] },
        { blocks: [{ notice: { metric: ref(45), text: "{value}" } }] },
      ]),
    ],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
  };
}

const median = (list: number[]) =>
  [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;

it("times the first request after a catalog change, with and without the keeper", async () => {
  const authorizer = createAuthorizer(cerbosUrl());
  const catalog = loadDatasetCatalog(project);
  const audit = createAuditLog(auditPool, api);
  const catalogService = createCatalogService({
    commit: "0".repeat(40),
    pool: api,
    authorizer,
    catalog,
    reports: { visibleReportIds: () => Promise.resolve([]) },
    audit,
  });
  const account = build([]);
  const app = createApp({
    pool: api,
    auth: account.auth,
    logger,
    gitSha: "keeper-effect",
    catalog: catalogService,
    // The catalog routes mount beside search; this probe asks no search.
    search: {} as never,
    pageService: createPageService({
      pages: pages(),
      pool: api,
      authorizer,
      catalog,
      catalogService,
      audit,
    }),
  });
  const cookie = await signIn(account, ["viewer"]);
  const reads = [
    ["overview definition", "/api/v1/pages/overview"],
    ["profit definition", "/api/v1/pages/profit"],
    ["dataset definition", `/api/v1/datasets/${built.datasets[1] ?? ""}`],
  ] as const;
  const ask = async (path: string) => {
    const started = performance.now();
    const response = await from(app, path, { headers: { cookie } });
    const text = await response.text();
    expect(response.status, text.slice(0, 200)).toBe(200);
    return performance.now() - started;
  };
  // Warm Cerbos, the pools and the code paths first.
  for (const [, path] of reads) await ask(path);
  let change = 0;
  const changeCatalog = () =>
    migrator.query(
      "update catalog_node set label = $2 where id = (select id from catalog_node where strpos(id, $1) > 0 and kind = 'metric' order by id limit 1)",
      [prefix, `label ${String(change++)}`],
    );
  for (const arm of ["without keeper", "with keeper", "without keeper", "with keeper"]) {
    const keeper =
      arm === "with keeper"
        ? keepCatalogGraphWarm(api, (error) => {
            throw error;
          }, 50)
        : undefined;
    await keeper?.ready;
    const after: Record<string, number[]> = {};
    const warm: Record<string, number[]> = {};
    for (let round = 0; round < 5; round++)
      for (const [label, path] of reads) {
        await changeCatalog();
        // A catalog sync lands; the next person asks 300 ms later.
        await new Promise((resolve) => setTimeout(resolve, 300));
        (after[label] ??= []).push(await ask(path));
        (warm[label] ??= []).push(await ask(path));
      }
    await keeper?.stop();
    forgetCatalogGraph();
    for (const [label] of reads)
      console.log(
        `${arm}: ${label}: first after a change ${median(after[label] ?? []).toFixed(1)} ms (${(after[label] ?? []).map((ms) => ms.toFixed(0)).join(" ")}), warm ${median(warm[label] ?? []).toFixed(1)} ms`,
      );
  }
}, 600_000);
