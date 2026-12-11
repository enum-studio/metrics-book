import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { person } from "../../test/catalog-fixture.js";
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
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { forgetCatalogGraph } from "./catalog-graph.js";
import { createCatalogService, type ReadPool } from "./catalog.js";
import { createPageService } from "./pages.js";

// Diagnostic: where GET /api/v1/pages/<path> spends its time at the larger
// project's scale, on real Postgres and Cerbos (no anfra, no warehouse).
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const prefix = `d${String(Date.now() % 1e9)}`;
const sha = "6".repeat(40);
let built: LargeCatalog;
let project: string;

beforeAll(async () => {
  built = buildLargeCatalog(prefix);
  project = mkdtempSync(join(tmpdir(), "mb-definition-"));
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
  await migrator.query(
    "delete from audit_event where principal_id like 'definition-scale-%'",
  );
  rmSync(project, { recursive: true, force: true });
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

type Step = { what: string; start: number; end: number };
let origin = 0;
const steps: Step[] = [];
async function timed<T>(what: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now() - origin;
  try {
    return await work();
  } finally {
    steps.push({ what, start, end: performance.now() - origin });
  }
}

function timedAuthorizer(real: Authorizer): Authorizer {
  return new Proxy(real, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const resources = args[2];
        const action = args[1];
        const label = `cerbos ${String(key)} ${typeof action === "string" ? action : JSON.stringify(action)} x${String(Array.isArray(resources) ? resources.length : "?")}`;
        return timed(
          label,
          () =>
            (value as (...a: unknown[]) => Promise<unknown>).apply(
              target,
              args,
            ) as Promise<unknown>,
        );
      };
    },
  });
}

function timedPool(): ReadPool & pg.Pool {
  return new Proxy(api, {
    get(target, key, receiver) {
      if (key === "query")
        return (text: string, values?: unknown[]) =>
          timed(
            `pg ${text.replace(/\s+/gu, " ").trim().slice(0, 70)}`,
            (): Promise<pg.QueryResult> => target.query(text, values),
          );
      if (key === "connect")
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, name, innerReceiver) {
              if (name === "query")
                return (text: string, values?: unknown[]) =>
                  timed(
                    `pg ${text.replace(/\s+/gu, " ").trim().slice(0, 70)}`,
                    (): Promise<pg.QueryResult> => inner.query(text, values),
                  );
              const own: unknown = Reflect.get(inner, name, innerReceiver);
              return typeof own === "function" ? own.bind(inner) : own;
            },
          });
        };
      const own: unknown = Reflect.get(target, key, receiver);
      return typeof own === "function" ? own.bind(target) : own;
    },
  });
}

function overviewLike(): PageCatalog {
  const metrics = built.nodes.filter((node) => node.kind === "metric");
  const ref = (at: number) => {
    const node = metrics[at] ?? metrics[0];
    return { dataset: node?.dataset ?? "", metric: node?.name ?? "" };
  };
  const page: PageCatalog["pages"][number] = {
    path: "overview",
    title: "Overview",
    subtitle: "",
    parent: null,
    subpages: [],
    tab: "Overview",
    kind: "dashboard",
    parameter: null,
    dimension: null,
    filters: ["period"],
    exports: ["present", "pdf"],
    csv: true,
    audience: "everyone",
    sections: [
      {
        blocks: [{ kpi_tiles: { metrics: [ref(0), ref(1), ref(2), ref(3)] } }],
      },
      { blocks: [{ trend: { metrics: [ref(0)], draw: "step_chart" } }] },
      {
        blocks: [
          { table: { columns: ["day", ref(0), ref(4), ref(1), ref(5)] } },
        ],
      },
      {
        blocks: [{ trend: { metrics: [ref(6), ref(7), ref(8), ref(9)] } }],
      },
    ],
  };
  return {
    shell: {
      groups: [{ name: "Sales", pages: ["overview"] }],
      filters: [{ name: "period", kind: "period", default: "last_30_days" }],
      exports: ["present", "pdf"],
      csv: true,
    },
    pages: [page],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
  };
}

function services(pagesOf: () => PageCatalog = overviewLike) {
  const authorizer = timedAuthorizer(createAuthorizer(cerbosUrl()));
  const pool = timedPool();
  const catalog = loadDatasetCatalog(project);
  const audit = createAuditLog(auditPool, api);
  const catalogService = createCatalogService({
    commit: "0".repeat(40),
    pool,
    authorizer,
    catalog,
    reports: { visibleReportIds: () => Promise.resolve([]) },
    audit,
  });
  const wrapped = new Proxy(catalogService, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result: unknown = (value as (...a: unknown[]) => unknown).apply(
          target,
          args,
        );
        return result instanceof Promise
          ? timed(`catalog.${String(key)}`, () => result)
          : result;
      };
    },
  });
  const pages = createPageService({
    pages: pagesOf(),
    pool,
    authorizer,
    catalog,
    catalogService: wrapped,
    audit,
  });
  return { pages, catalog, authorizer, pool, catalogService: wrapped, audit };
}

function report(label: string, total: number) {
  console.log(
    `${label}: ${total.toFixed(1)} ms, ${String(steps.length)} steps`,
  );
  for (const step of [...steps].sort((a, b) => a.start - b.start))
    console.log(
      `  ${label} ${step.start.toFixed(1).padStart(7)} -> ${step.end.toFixed(1).padStart(7)} (${(step.end - step.start).toFixed(1).padStart(6)} ms) ${step.what}`,
    );
}

it("times the page definition in the service, cold and warm", async () => {
  const principal = person(["viewer"], "definition-scale-");
  const visible = services();
  console.log(
    `datasets ${String(built.datasets.length)}, nodes ${String(built.nodes.length)}`,
  );
  forgetCatalogGraph();
  for (const label of ["cold", "warm1", "warm2", "warm3"]) {
    const { pages } = label === "cold" ? visible : services();
    steps.length = 0;
    origin = performance.now();
    const answer = await pages.getPage(principal, "overview");
    report(`service ${label}`, performance.now() - origin);
    if (label === "cold")
      console.log(
        `  answer bytes ${String(JSON.stringify(answer).length)}, descriptors ${String(Object.keys(answer.metric_descriptors?.items ?? {}).length)}, freshness ${String(JSON.stringify(answer.data_freshness ?? null).length)} bytes`,
      );
  }
}, 300_000);

it("times the page definition through the route, cold and warm", async () => {
  const account = build([]);
  const parts = services();
  const app = createApp({
    pool: api,
    auth: account.auth,
    logger,
    gitSha: "definition-scale",
    pageService: parts.pages,
  });
  const cookie = await signIn(account, ["viewer"]);
  forgetCatalogGraph();
  for (const label of ["cold", "warm1", "warm2", "warm3", "warm4"]) {
    steps.length = 0;
    origin = performance.now();
    const response = await from(app, "/api/v1/pages/overview", {
      headers: { cookie },
    });
    const text = await response.text();
    expect(response.status, text.slice(0, 300)).toBe(200);
    report(`route ${label}`, performance.now() - origin);
    console.log(
      `  route ${label} server-timing: ${response.headers.get("server-timing") ?? "none"}`,
    );
  }
}, 300_000);

function variant(name: string): PageCatalog {
  const base = overviewLike();
  const page = base.pages[0];
  if (page === undefined) throw new Error("no page");
  const metrics = built.nodes.filter((node) => node.kind === "metric");
  const dims = built.nodes.filter((node) => node.kind === "dimension");
  const many = (count: number) =>
    metrics
      .slice(0, count)
      .map((node) => ({ dataset: node.dataset ?? "", metric: node.name }));
  if (name.includes("areas"))
    page.sections.push({ blocks: [{ areas: {} } as never] });
  if (name.includes("records")) {
    const fields = [{ name: "text", type: "text" as const, max: 200 }];
    base.record_types = dims.slice(0, 8).map((dim, at) => ({
      name: `note_${String(at)}`,
      entity: dim.name,
      key: dim.name,
      fields,
      edit: "own" as const,
    }));
    base.actions = dims.slice(0, 8).map((dim, at) => ({
      name: `add_${String(at)}`,
      label: "Add",
      entity: dim.name,
      fields,
      target: { records: `note_${String(at)}` },
      roles: ["viewer"],
      confirm: true,
    })) as never;
  }
  if (name.includes("64 metrics"))
    page.sections.push({ blocks: [{ table: { columns: ["day", ...many(64)] } }] });
  return base;
}

it("times the definition's costly branches, warm", async () => {
  const principal = person(["viewer"], "definition-branches-");
  for (const name of [
    "base",
    "areas",
    "records",
    "64 metrics",
    "areas records 64 metrics",
  ]) {
    const { pages } = services(() => variant(name));
    await pages.getPage(principal, "overview");
    const times: number[] = [];
    let byStep = new Map<string, number>();
    for (let run = 0; run < 5; run++) {
      steps.length = 0;
      origin = performance.now();
      await pages.getPage(principal, "overview");
      times.push(performance.now() - origin);
      byStep = new Map();
      for (const step of steps) {
        const key = step.what.slice(0, 60);
        byStep.set(key, (byStep.get(key) ?? 0) + step.end - step.start);
      }
    }
    times.sort((a, b) => a - b);
    console.log(
      `branch ${name}: median ${(times[2] ?? 0).toFixed(1)} ms (${times.map((time) => time.toFixed(0)).join(" ")})`,
    );
    for (const [key, total] of [...byStep].sort((a, b) => b[1] - a[1]).slice(0, 6))
      console.log(`  branch ${name}: ${total.toFixed(1).padStart(7)} ms ${key}`);
  }
}, 300_000);
