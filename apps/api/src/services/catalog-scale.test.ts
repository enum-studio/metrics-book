import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { allowing, person } from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import {
  buildLargeCatalog,
  seedLargeCatalog,
} from "../../test/large-catalog.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { DATA_FRESHNESS_STATEMENT } from "./catalog-data-freshness.js";
import { createCatalogService, type ReadPool } from "./catalog.js";
import { METRIC_TEXT_STATEMENT } from "./metric-text.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() =>
  Promise.all([migrator.end(), auditPool.end(), accessPool.end()]),
);

// A profile, not a proof: it prints where a page plan's catalog time goes on
// a catalog of the larger project's shape.
it("profiles the catalog reads a page plan makes at scale", async () => {
  const prefix = `s${String(Date.now() % 1e9)}`;
  const built = buildLargeCatalog(prefix);
  const db = await migrator.connect();
  const project = mkdtempSync(join(tmpdir(), "mb-scale-"));
  try {
    await db.query("begin");
    const seeded = performance.now();
    await seedLargeCatalog(db, built, {
      embeddings: process.env.MB_SCALE_EMBEDDINGS === "1",
    });
    await db.query(
      "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
      ["5".repeat(40)],
    );
    await db.query("analyze catalog_node; analyze catalog_edge");
    console.log(`seeded in ${(performance.now() - seeded).toFixed(0)} ms`);
    const size = await db.query<{ heap: string; total: string }>(
      "select pg_size_pretty(pg_relation_size('catalog_node')) as heap, pg_size_pretty(pg_total_relation_size('catalog_node')) as total",
    );
    console.log("catalog_node", JSON.stringify(size.rows[0]));

    const allowed = built.datasets;
    const metrics = built.nodes
      .filter((node) => node.kind === "metric")
      .slice(0, 13)
      .map((node) => node.id);
    const time = async (label: string, text: string, values: unknown[]) => {
      const runs: number[] = [];
      let rows = 0;
      for (let run = 0; run < 4; run++) {
        const started = performance.now();
        rows = (await db.query(text, values)).rowCount ?? 0;
        runs.push(performance.now() - started);
      }
      const plan = await db.query<{ "QUERY PLAN": string }>(
        `explain (analyze, buffers, timing off, summary on) ${text}`,
        values,
      );
      console.log(
        `${label}: ${runs.map((ms) => ms.toFixed(1)).join(" / ")} ms, ${String(rows)} rows`,
      );
      console.log(
        plan.rows
          .map((row) => row["QUERY PLAN"])
          .filter((line) =>
            /CTE|Recursive|Execution|Planning|Hash Join|Seq Scan|Sort|Aggregate/.test(
              line,
            ),
          )
          .slice(0, 40)
          .join("\n"),
      );
    };
    await time("data freshness, 13 metrics", DATA_FRESHNESS_STATEMENT, [
      allowed,
      [],
      metrics,
      allowed,
      3_001,
      built.publication,
    ]);
    await time("data freshness, one dataset", DATA_FRESHNESS_STATEMENT, [
      allowed,
      [],
      [`dataset:${allowed[0] ?? ""}`],
      allowed,
      3_001,
      built.publication,
    ]);
    await time("metric text", METRIC_TEXT_STATEMENT, [allowed, []]);

    // The service calls a plan makes, each statement timed.
    writeProjectCatalog(project, {
      datasets: allowed.map((name, index) => ({
        name,
        tags: [`domain:area${String(index % 5)}`],
        template: null,
      })),
    });
    const statements: { text: string; ms: number }[] = [];
    const pool: ReadPool = {
      connect: () =>
        Promise.resolve({
          query: async <R extends pg.QueryResultRow>(
            text: string,
            values?: unknown[],
          ) => {
            const started = performance.now();
            try {
              return text.startsWith("begin")
                ? await db.query<R>("savepoint read")
                : text === "rollback"
                  ? await db.query<R>("rollback to savepoint read")
                  : await db.query<R>(text, values);
            } finally {
              statements.push({
                text: text.replace(/\s+/g, " ").slice(0, 70),
                ms: performance.now() - started,
              });
            }
          },
          release: () => undefined,
        }),
    };
    const service = createCatalogService({
      commit: "0".repeat(40),
      pool,
      authorizer: allowing(...allowed),
      catalog: loadDatasetCatalog(project),
      audit: createAuditLog(auditPool, accessPool),
    });
    const principal = person(["viewer"], "catalog-scale-");
    const scoped = service.forPrincipal(principal);
    const names = metrics.map((id) => id.slice("metric:".length));
    const calls: [string, () => Promise<unknown>][] = [
      [
        "catalogTree value_dates",
        () => scoped.catalogTree(principal, { value_dates: true }),
      ],
      [
        "pageMetricDescriptors 13",
        () => scoped.pageMetricDescriptors(principal, names),
      ],
      [
        "getMetric",
        () => scoped.getMetric(principal, { name: names[0] ?? "" }),
      ],
      [
        "tableSchema",
        () => scoped.tableSchema(principal, { name: allowed[0] ?? "" }),
      ],
      [
        "getDataset",
        () => scoped.getDataset(principal, { name: allowed[0] ?? "" }),
      ],
    ];
    for (const [label, call] of calls)
      for (let run = 0; run < 3; run++) {
        statements.length = 0;
        const started = performance.now();
        let failed = "";
        try {
          await call();
        } catch (error) {
          failed = ` FAILED ${String(error).slice(0, 120)}`;
        }
        const total = performance.now() - started;
        const sql = statements.reduce((sum, each) => sum + each.ms, 0);
        console.log(
          `${label} run ${String(run)}: ${total.toFixed(1)} ms, ${String(statements.length)} statements ${sql.toFixed(1)} ms${failed}`,
        );
        if (run === 2)
          for (const each of [...statements]
            .sort((a, b) => b.ms - a.ms)
            .slice(0, 6))
            console.log(`  ${each.ms.toFixed(1)} ms  ${each.text}`);
      }
    expect(built.nodes.length).toBe(7_430);
  } finally {
    await db.query("rollback");
    db.release();
    rmSync(project, { recursive: true, force: true });
    await migrator.query(
      "delete from audit_event where principal_id like 'catalog-scale-%'",
    );
  }
}, 600_000);
