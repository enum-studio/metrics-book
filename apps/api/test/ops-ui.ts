import { request } from "node:http";
import pg from "pg";
import { roleUrl } from "./database.js";
import { startVictoriaMetrics } from "./victoria-metrics.js";

export async function startOpsUi() {
  const victoriaMetrics = await startVictoriaMetrics({
    flags: ["-retentionPeriod=2"],
  });
  const origin = victoriaMetrics.url.origin;
  const post = (path: string, body = "") =>
    new Promise<void>((resolve, reject) => {
      const pending = request(
        new URL(path, origin),
        { method: "POST" },
        (response) => {
          response.resume();
          response.on("end", () => {
            if (response.statusCode === 200 || response.statusCode === 204)
              resolve();
            else reject(new Error("Monitoring seed refused"));
          });
        },
      );
      pending.on("error", reject);
      pending.end(body);
    });
  try {
    // A sample becomes searchable about 30 s after its time, so each one is
    // stamped a minute back.
    const end = Date.now() - 60_000;
    const lines: string[] = [];
    for (let hour = 0; hour <= 32 * 24; hour++)
      lines.push(...samples(hour, end - hour * 3600000));
    await post("/api/v1/import/prometheus", lines.join("\n") + "\n");
    await post("/internal/force_flush");
    await seedDatabase();
    // The usage route reads the newest sample within about 5 minutes, as on a
    // live host, and a run can outlast that: keep the newest one current.
    let refreshFailed: unknown;
    const refresh = setInterval(() => {
      const newest = samples(0, Date.now() - 60_000).join("\n") + "\n";
      post("/api/v1/import/prometheus", newest)
        .then(() => post("/internal/force_flush"))
        .catch((error: unknown) => {
          refreshFailed = error;
          clearInterval(refresh);
        });
    }, 60_000);
    refresh.unref();
    return {
      origin,
      close: () => {
        clearInterval(refresh);
        victoriaMetrics.close();
        if (refreshFailed !== undefined)
          throw new Error("Refreshing the monitoring samples failed", {
            cause: refreshFailed,
          });
      },
    };
  } catch (error) {
    victoriaMetrics.close();
    throw error;
  }
}

/** Every series the ops screens read, at one hour back from the newest. */
function samples(hour: number, at: number): string[] {
  const lines: string[] = [];
  const chain = hour % 24 < 2;
  for (const [index, service] of [
    "postgres",
    "anfra",
    "api",
    "jobs",
    "monitoring",
    "cerbos",
  ].entries()) {
    lines.push(
      `metrics_book_container_cpu_percent{service="${service}"} ${String((index === 3 && chain ? 130 : 8) + 4 * Math.sin(hour / 4 + index))} ${String(at)}`,
    );
    lines.push(
      `metrics_book_container_memory_bytes{service="${service}"} ${String((index === 3 && chain ? 1.8 : 0.2 + index * 0.12) * 2 ** 30)} ${String(at)}`,
    );
  }
  for (const [metric, value] of Object.entries({
    node_memory_MemTotal_bytes: 8 * 2 ** 30,
    'node_filesystem_size_bytes{device="disk",mountpoint="/data",fstype="overlay"}':
      100 * 2 ** 30,
    'node_filesystem_avail_bytes{device="disk",mountpoint="/data",fstype="overlay"}':
      (20 + hour / 24) * 2 ** 30,
    metrics_book_host_inventory_timestamp_seconds: at / 1000,
    metrics_book_host_inventory_failed: 0,
    metrics_book_host_suid_dumpable: 0,
    metrics_book_host_core_handler: 0,
    metrics_book_images_logical_bytes: 2 ** 30,
  }))
    lines.push(`${metric} ${String(value)} ${String(at)}`);
  for (let cpu = 0; cpu < 4; cpu++)
    lines.push(
      `node_cpu_seconds_total{cpu="${String(cpu)}",mode="idle"} 1 ${String(at)}`,
    );
  return lines;
}

/** Chains, queries and a disk report for the ops screens' other panels. */
async function seedDatabase() {
  const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
  try {
    await pool.query(
      "insert into run(job,trigger,git_sha,started_at,finished_at,status) select 'chain','schedule',$1,now() - make_interval(hours => h+2),now() - make_interval(hours => h),'passed' from generate_series(1,721,24) h",
      ["a".repeat(40)],
    );
    await pool.query(
      "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,dataset,decision,status,duration_ms,at) select 'person','ops-ui','api',gen_random_uuid(),'query','dataset','ecommerce_sales','ecommerce_sales','allow','ok',610,now() - make_interval(hours => h) from generate_series(1,744) h cross join lateral generate_series(1,1+(h%6)) sample",
    );
    await pool.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,peak_rss_bytes,status) select id,'Build sales mart','dbt_model',started_at,4200,241123328,'passed' from run where job='chain'",
    );
    await pool.query(
      "with failed as (insert into run(job,trigger,git_sha,status,started_at,finished_at) values('chain','schedule',$1,'failed',now()-interval '20 minutes',now()-interval '15 minutes') returning id) insert into run_step(run_id,name,kind,started_at,wall_ms,status) select id,'Build sales mart','dbt_model',now()-interval '20 minutes',29400,'failed' from failed",
      ["a".repeat(40)],
    );
    const report = {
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
    };
    await pool.query(
      "with made as (insert into run(job,trigger,git_sha,status,finished_at) values('ops_disk','manual',$1,'passed',now()) returning id), saved as (insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) select id,'result','ops',now(),1,'passed',$2 from made) insert into job_request(job,requested_by,run_id) select 'ops_disk','ops-ui',id from made",
      ["a".repeat(40), { result: report }],
    );
  } finally {
    await pool.end();
  }
}
