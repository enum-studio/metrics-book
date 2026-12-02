import { Hono } from "hono";
import { createAuthenticate, resourcesFor } from "../src/auth/authenticate.js";
import { opsReport } from "../src/ops/components.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import pg from "pg";
import { generateSpecs } from "hono-openapi";
import { createApp } from "../src/app.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { createOpsAction } from "../src/services/ops-action.js";
import { createOpsHealth } from "../src/services/ops-health.js";
import { createOpsBudgets } from "../src/services/ops-budgets.js";
import { createRateLimiter } from "../src/services/rate-limit.js";
import { createMonitoringClient } from "../src/ops/monitoring-client.js";
import { createSemanticEngine } from "../src/semantic/engine.js";
import { createOpsUsage, usageSchema } from "../src/services/ops-usage.js";
import { roleUrl } from "./database.js";
import { logger } from "./log-sink.js";
import { build, signIn, from, pool, migrator } from "./service-account.js";
import {
  startVictoriaMetrics,
  type VictoriaMetrics,
} from "./victoria-metrics.js";

export async function usageFixture() {
  const password = "synthetic-usage-password";
  const docker = (...args: string[]) =>
    execFileSync("docker", args, { encoding: "utf8" }).trim();
  const built = build([]);
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const act = createOpsAction({
    authorizer: (await import("./service-account.js")).authorizer,
    audit: createAuditLog(auditPool, pool),
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 60 }),
  });
  const budgets = {
    entries: [
      {
        name: "query_p95",
        measure: "query_p95_ms" as const,
        maximum: 500,
        selector: "usage_fixture",
      },
      {
        name: "other_query",
        measure: "query_p95_ms" as const,
        maximum: 900,
        selector: "other",
      },
      {
        name: "memory",
        measure: "step_peak_rss_bytes" as const,
        maximum: 100,
        selector: "*",
      },
    ],
  };
  let origin: URL;
  let reader = "";
  let app: ReturnType<typeof createApp>;
  let health: ReturnType<typeof createOpsHealth>;
  let victoriaMetrics: VictoriaMetrics | undefined;
  const make = (url: URL | null) =>
    createApp({
      pool,
      gitSha: "a".repeat(40),
      logger,
      auth: built.auth,
      opsUsage: createOpsUsage({
        pool,
        act,
        monitoring: createMonitoringClient(url, password),
        health,
        budgets,
      }),
    });
  const post = (path: string, data = "") =>
    new Promise<void>((resolve, reject) => {
      const pending = request(
        new URL(path, origin),
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`metrics_book:${password}`).toString("base64")}`,
          },
        },
        (response) => {
          response.resume();
          response.on("end", () => {
            if (response.statusCode === 200 || response.statusCode === 204)
              resolve();
            else reject(new Error("VM fixture refused input"));
          });
        },
      );
      pending.on("error", reject);
      pending.end(data);
    });
  // One hourly sample; `hour` counts back from the newest, so free space shrinks over time.
  const sample = (at: number, hour: number) => {
    const lines = Object.entries({
      'metrics_book_container_cpu_percent{service="api"}': 100,
      'metrics_book_container_memory_bytes{service="api"}': 13107200,
      node_memory_MemTotal_bytes: 1073741824,
      metrics_book_host_inventory_timestamp_seconds: at / 1000,
      metrics_book_host_inventory_failed: 0,
      metrics_book_host_suid_dumpable: 0,
      metrics_book_host_core_handler: 0,
      metrics_book_images_logical_bytes: 50,
      'node_filesystem_size_bytes{device="disk",mountpoint="/data",fstype="overlay"}': 900,
      'node_filesystem_avail_bytes{device="disk",mountpoint="/data",fstype="overlay"}':
        600 + hour / 24,
    }).map(([metric, value]) => `${metric} ${String(value)} ${String(at)}`);
    for (let cpu = 0; cpu < 4; cpu++)
      lines.push(
        `node_cpu_seconds_total{cpu="${String(cpu)}",mode="idle"} 1 ${String(at)}`,
      );
    return lines;
  };
  return {
    /**
     * Records the newest sample again at the current time. Disk reports count
     * observations up to 120 seconds old, and a slow host can spend that long
     * between start() and the read (the test VM starts a CLI stack in 60 s).
     */
    async observeNow() {
      await post(
        "/api/v1/import/prometheus",
        sample(Date.now(), 0).join("\n") + "\n",
      );
      await post("/internal/force_flush");
    },
    async start() {
      victoriaMetrics = await startVictoriaMetrics({
        password,
        // Keep the requested 31 days clear of VictoriaMetrics retention boundaries.
        flags: ["-retentionPeriod=2"],
      });
      origin = victoriaMetrics.url;
      const end = Math.floor(Date.now() / 1000) - 60;
      const lines: string[] = [];
      for (let hour = 0; hour <= 32 * 24; hour++)
        lines.push(...sample((end - hour * 3600) * 1000, hour));
      await post("/api/v1/import/prometheus", lines.join("\n") + "\n");
      await post("/internal/force_flush");
      health = createOpsHealth({
        externalCheckUrl: null,
        pool,
        act,
        engine: createSemanticEngine({
          weekStarts: "monday",
          anfraUrl: new URL("http://127.0.0.1:1"),
          timeoutMs: 1000,
        }),
        monitoring: createMonitoringClient(origin, password),
        gitSha: "a".repeat(40),
        projectRoot: new URL("../../../examples/ecommerce", import.meta.url)
          .pathname,
        budgets: createOpsBudgets({
          pool,
          act,
          budgets,
          gitSha: "a".repeat(40),
        }),
      });
      reader = await signIn(built, ["ops_reader"]);
      app = make(origin);
    },
    async close() {
      victoriaMetrics?.close();
      await auditPool.end();
    },
    reader: () => reader,
    monitoring: () => ({ origin, password }),
    cookie: (roles: string[]) => signIn(built, roles),
    get: (query = "", cookie = reader, headers: Record<string, string> = {}) =>
      from(app, `/api/v1/ops/usage${query}`, {
        headers: { cookie, ...headers },
      }),
    specs: () => generateSpecs(app),
    parse: (value: unknown) => usageSchema.parse(value),
    withoutMonitoring: () => make(null),
    withMonitoring: make,
    async whilePaused() {
      if (victoriaMetrics === undefined)
        throw new Error("Start the usage fixture before pausing it");
      const { name } = victoriaMetrics;
      docker("pause", name);
      try {
        return await from(app, "/api/v1/ops/usage", {
          headers: { cookie: reader },
        });
      } finally {
        docker("unpause", name);
      }
    },
    async addLargeHistory() {
      const lines: string[] = [];
      const end = Math.floor(Date.now() / 1000) - 60;
      for (let series = 0; series < 400; series++)
        for (let hour = 0; hour <= 31 * 24; hour += 3)
          lines.push(
            `metrics_book_container_memory_bytes{service="large_${String(series)}"} 123456789 ${String((end - hour * 3600) * 1000)}`,
          );
      await post("/api/v1/import/prometheus", lines.join("\n") + "\n");
      await post("/internal/force_flush");
    },
    async withFailedAudit() {
      await migrator.query(
        "create function test_usage_audit_failure() returns trigger language plpgsql as $$ begin if NEW.resource_id='usage' and NEW.status='ok' then raise exception 'synthetic audit failure'; end if; return NEW; end $$",
      );
      await migrator.query(
        "create trigger test_usage_audit_failure before insert on audit_event for each row execute function test_usage_audit_failure()",
      );
      try {
        return await from(app, "/api/v1/ops/usage", {
          headers: { cookie: reader },
        });
      } finally {
        await migrator.query(
          "drop trigger test_usage_audit_failure on audit_event",
        );
        await migrator.query("drop function test_usage_audit_failure()");
      }
    },
    async seedDisk(record = true) {
      const id = randomUUID();
      await migrator.query(
        "insert into run(id,job,trigger,git_sha,status,finished_at) values($1,'ops_disk','manual',$2,'passed',now())",
        [id, "a".repeat(40)],
      );
      await migrator.query(
        "insert into job_request(id,job,requested_by,run_id) values($1,'ops_disk','usage-fixture',$1)",
        [id],
      );
      if (!record) return id;
      await migrator.query(
        "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'result','ops',now(),1,'passed',$2)",
        [
          id,
          {
            result: {
              as_of: new Date().toISOString(),
              git_sha: "a".repeat(40),
              items: [
                {
                  kind: "storage",
                  name: "warehouse",
                  values: {
                    storage_scope: "warehouse",
                    bytes: 123,
                    observed_at: new Date().toISOString(),
                  },
                },
              ],
              checks: [],
              next_cursor: null,
            },
          },
        ],
      );
      return id;
    },
    async disk(id: string) {
      const route = new Hono();
      const authenticate = createAuthenticate(built.auth, null);
      route.get("/", async (c) =>
        c.json(
          await health.disk(
            {
              principal: await authenticate(
                c,
                resourcesFor(built.auth.baseUrl).api,
              ),
              requestId: randomUUID(),
            },
            id,
          ),
        ),
      );
      return opsReport.parse(
        await (await from(route, "/", { headers: { cookie: reader } })).json(),
      );
    },
    async doctor() {
      const outcome: { error: Error | null } = { error: null };
      const route = new Hono();
      const authenticate = createAuthenticate(built.auth, null);
      route.get("/", async (c) => {
        try {
          return c.json(
            await health.doctor({
              principal: await authenticate(
                c,
                resourcesFor(built.auth.baseUrl).api,
              ),
              requestId: randomUUID(),
            }),
          );
        } catch (error) {
          outcome.error =
            error instanceof Error
              ? error
              : new Error("Doctor threw a non-error value.", { cause: error });
          return c.json(null);
        }
      });
      const response = await from(route, "/", { headers: { cookie: reader } });
      if (outcome.error !== null) throw outcome.error;
      return opsReport.parse(await response.json());
    },
    async removeDisk(id: string) {
      await migrator.query("delete from job_request where id=$1", [id]);
      await migrator.query("delete from run where id=$1", [id]);
    },
  };
}
