import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { allowing, person } from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import {
  buildLargeCatalog,
  seedLargeCatalog,
  type LargeCatalog,
} from "../../test/large-catalog.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  DATA_FRESHNESS_STATEMENT,
  freshnessRows,
} from "./catalog-data-freshness.js";
import {
  catalogGraph,
  forgetCatalogGraph,
  GRAPH_STATEMENT,
} from "./catalog-graph.js";
import {
  createCatalogService,
  KEPT_STATEMENTS,
  type ReadPool,
} from "./catalog.js";
import {
  METRIC_TEXT_PARTS,
  metricText,
  metricTextParts,
} from "./metric-text.js";

// A catalog of the larger project's shape (test/large-catalog.ts), committed
// so the kept graph is what a request is served, and removed after.
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const prefix = `s${String(Date.now() % 1e9)}`;
const sha = "5".repeat(40);
let built: LargeCatalog;
let project: string;

beforeAll(async () => {
  built = buildLargeCatalog(prefix);
  project = mkdtempSync(join(tmpdir(), "mb-scale-"));
  const db = await migrator.connect();
  try {
    await db.query("begin");
    await seedLargeCatalog(db, built, {
      embeddings: process.env.MB_SCALE_EMBEDDINGS === "1",
    });
    await db.query(
      "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
      [sha],
    );
    await db.query("commit");
    await db.query("analyze catalog_node; analyze catalog_edge");
  } finally {
    db.release();
  }
}, 600_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where strpos(id, $1) > 0", [
    prefix,
  ]);
  await migrator.query("delete from catalog_sync where git_sha = $1", [sha]);
  await migrator.query(
    "delete from audit_event where principal_id like 'catalog-scale-%'",
  );
  rmSync(project, { recursive: true, force: true });
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

/** One read-only request snapshot, as the catalog reads. */
async function snapshot<T>(work: (db: pg.PoolClient) => Promise<T>) {
  const client = await api.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    return await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}
const ms = (started: number) => (performance.now() - started).toFixed(1);
const mine = (rows: readonly object[]) =>
  rows.filter((row) =>
    Object.values(row).some(
      (value) => typeof value === "string" && value.includes(prefix),
    ),
  );
const sorted = (rows: readonly object[]) =>
  rows.map((row) => JSON.stringify(Object.entries(row).sort())).sort();

it("answers as the statements do at the larger project's scale", async () => {
  const all = built.datasets;
  const visibilities: [string[], string[]][] = [
    [all, []],
    [all.slice(0, 5), []],
    [[all[3] ?? ""], []],
  ];
  const roots = built.nodes
    .filter((node) => node.kind === "metric")
    .slice(0, 13)
    .map((node) => node.id);
  let answered = 0;
  await snapshot(async (db) => {
    const graph = await catalogGraph(db);
    for (const allowed of visibilities) {
      for (const unrestricted of [allowed[0], allowed[0].slice(1)]) {
        const { rows } = await db.query<{ parents: string[] }>(
          DATA_FRESHNESS_STATEMENT,
          [...allowed, roots, unrestricted, 3_001, built.publication],
        );
        const walked = freshnessRows(
          graph,
          allowed,
          roots,
          unrestricted,
          3_001,
          built.publication,
        );
        const asSets = (each: { parents: string[] }[]) =>
          each.map((row) => ({ ...row, parents: [...row.parents].sort() }));
        const label = `${String(allowed[0].length)} datasets, ${String(unrestricted.length)} unrestricted`;
        expect(sorted(asSets(walked)), label).toEqual(sorted(asSets(rows)));
        answered += rows.length;
      }
      const parts = metricTextParts(graph, allowed);
      for (const [name, statement] of Object.entries(METRIC_TEXT_PARTS)) {
        const { rows } = await db.query<Record<string, unknown>>(
          statement,
          name === "all" || name === "edges" ? [] : allowed,
        );
        expect(sorted(mine(parts[name as keyof typeof parts])), name).toEqual(
          sorted(mine(rows)),
        );
      }
    }
  });
  // The comparison covers walks that answer, not only empty ones.
  expect(answered).toBeGreaterThan(100);
}, 300_000);

it("reads the graph once, and walks it in memory after", async () => {
  const allowed: [string[], string[]] = [built.datasets, []];
  const roots = built.nodes
    .filter((node) => node.kind === "metric")
    .slice(0, 13)
    .map((node) => node.id);
  const statement: number[] = [];
  const cold: number[] = [];
  const warm: number[] = [];
  for (let run = 0; run < 5; run++) {
    await snapshot(async (db) => {
      let started = performance.now();
      await db.query(DATA_FRESHNESS_STATEMENT, [
        ...allowed,
        roots,
        built.datasets,
        3_001,
        built.publication,
      ]);
      statement.push(performance.now() - started);
      forgetCatalogGraph();
      started = performance.now();
      freshnessRows(
        await catalogGraph(db),
        allowed,
        roots,
        built.datasets,
        3_001,
        built.publication,
      );
      cold.push(performance.now() - started);
    });
    await snapshot(async (db) => {
      const started = performance.now();
      freshnessRows(
        await catalogGraph(db),
        allowed,
        roots,
        built.datasets,
        3_001,
        built.publication,
      );
      warm.push(performance.now() - started);
    });
  }
  const median = (list: number[]) =>
    [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;
  console.log(
    `data freshness for 13 metrics: statement ${median(statement).toFixed(1)} ms, graph cold ${median(cold).toFixed(1)} ms, graph warm ${median(warm).toFixed(1)} ms`,
  );

  // What the kept answers weigh: each visibility's metric text and freshness
  // graph, for ten different visibilities on one kept graph.
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  forgetCatalogGraph();
  await snapshot(async (db) => {
    gc();
    const before = process.memoryUsage().heapUsed;
    const graph = await catalogGraph(db);
    const loaded = process.memoryUsage().heapUsed;
    for (let index = 0; index < 10; index++) {
      const visibility: [string[], string[]] = [
        built.datasets.filter((_, at) => at !== index),
        [],
      ];
      await metricText(db, visibility);
      freshnessRows(
        graph,
        visibility,
        roots,
        visibility[0],
        3_001,
        built.publication,
      );
    }
    gc();
    const after = process.memoryUsage().heapUsed;
    console.log(
      `heap: graph ${((loaded - before) / 2 ** 20).toFixed(1)} MiB (with its load's garbage), ten visibilities' answers ${((after - loaded) / 2 ** 20).toFixed(1)} MiB`,
    );
  });

  // A plan's catalog calls, through the service, cold and warm.
  writeProjectCatalog(project, {
    datasets: built.datasets.map((name, index) => ({
      name,
      tags: [`domain:area${String(index % 5)}`],
      template: null,
    })),
  });
  const statements: string[] = [];
  const spent: { text: string; ms: number }[] = [];
  const pool: ReadPool = {
    connect: async () => {
      const client = await api.connect();
      return {
        query: <R extends pg.QueryResultRow>(
          text: string,
          values?: unknown[],
        ) => {
          statements.push(text);
          const started = performance.now();
          return client.query<R>(text, values).finally(() => {
            spent.push({ text, ms: performance.now() - started });
          });
        },
        release: (error?: Error) => {
          client.release(error);
        },
      };
    },
  };
  const service = createCatalogService({
    commit: "0".repeat(40),
    pool,
    authorizer: allowing(...built.datasets),
    catalog: loadDatasetCatalog(project),
    reports: { visibleReportIds: () => Promise.resolve([]) },
    audit: createAuditLog(auditPool, api),
  });
  const principal = person(["viewer"], "catalog-scale-");
  const scoped = service.forPrincipal(principal);
  const names = roots.map((id) => id.slice("metric:".length));
  const plan = () =>
    Promise.all([
      scoped.catalogTree(principal, { value_dates: true }),
      scoped.pageMetricDescriptors(principal, names),
      scoped.tableSchema(principal, { name: built.datasets[0] ?? "" }),
      scoped.getDataset(principal, { name: built.datasets[1] ?? "" }),
    ]);
  forgetCatalogGraph();
  for (const label of ["cold", "warm", "warm"]) {
    statements.length = 0;
    spent.length = 0;
    const started = performance.now();
    await plan();
    const loads = statements.filter((text) => text === GRAPH_STATEMENT).length;
    console.log(
      `plan's catalog calls ${label}: ${ms(started)} ms, ${String(statements.length)} statements, ${String(loads)} graph reads`,
    );
    // Where the time goes: each statement's time, summed by its first words.
    const byText = new Map<string, { count: number; ms: number }>();
    for (const { text, ms: took } of spent) {
      const key = text.replace(/\s+/gu, " ").trim().slice(0, 90);
      const entry = byText.get(key) ?? { count: 0, ms: 0 };
      byText.set(key, { count: entry.count + 1, ms: entry.ms + took });
    }
    for (const [key, entry] of [...byText].sort((a, b) => b[1].ms - a[1].ms))
      console.log(
        `  ${label} ${entry.ms.toFixed(1)} ms x${String(entry.count)}: ${key}`,
      );
    const keptReads = statements.filter((text) =>
      KEPT_STATEMENTS.has(text),
    ).length;
    console.log(
      `  ${label}: ${String(keptReads)} kept catalog statements reached Postgres`,
    );
    if (label === "warm") {
      expect(loads).toBe(0);
      expect(keptReads).toBe(0);
    }
  }
}, 300_000);

it("reads the embedding column only in search, so a read never pulls it from TOAST", () => {
  const folder = fileURLToPath(new URL(".", import.meta.url));
  const offenders = readdirSync(folder)
    .filter((file) => file.endsWith(".ts") && !/[._]test\.ts$/u.test(file))
    .flatMap((file) => {
      const text = readFileSync(join(folder, file), "utf8");
      return [
        ...(/select\s+\*\s+from\s+catalog_node\b/iu.test(text)
          ? [`${file}: select * from catalog_node`]
          : []),
        ...(file !== "search.ts" && /(?<!')\bembedding\b(?![_'])/u.test(text)
          ? [`${file}: names the embedding column`]
          : []),
      ];
    });
  expect(offenders).toEqual([]);
});
