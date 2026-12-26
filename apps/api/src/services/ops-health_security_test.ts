import { createRateLimiter } from "./rate-limit.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  build,
  signIn,
  authorizer,
  migrator,
  pool,
} from "../../test/service-account.js";
import { roleUrl, superuserUrl } from "../../test/database.js";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createMonitoringClient } from "../ops/monitoring-client.js";
import { createOpsAction } from "./ops-action.js";
import { createOpsBudgets } from "./ops-budgets.js";
import type { OpsContext, OpsItem, OpsCheck } from "./ops-contracts.js";
import { createOpsHealth } from "./ops-health.js";
import { createSecrets } from "./secrets.js";

const SHA = "a".repeat(40);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const act = createOpsAction({
  limiter: createRateLimiter(pool),
  authorizer,
  audit: createAuditLog(auditPool, pool),
});
const budgets = createOpsBudgets({
  pool,
  act,
  budgets: { entries: [] },
  gitSha: SHA,
});
let fixture: AnfraFixture;
let reader: OpsContext;
let viewer: OpsContext;
let outage = false;
let points = [100, 200, 300];
let dates = [2, 1, 0];
let inventoryAge = 0;
let extraInventoryAge: number | null = null;
let filesystemMode = "paired";
let filesystemAge = 0;
let historyOutage = false;
let malformedHistory = false;
let scheduled = false;
let futureObserved = false;
let malformedDeadlines = false;
let inventoryFailed = 0;
let corePattern: string | null = null;
let crashDumpSettings: { dumpable: number; handler: number } | null = {
  dumpable: 0,
  handler: 0,
};
let observedAge = 1;
let deadlineOffset = 600;
let extraSchedule: { name: string; value: number } | null = null;
let extraImageAge: number | null = null;
const HEALTHY_CONTAINERS = {
  api: 1,
  postgres: 1,
  anfra: 1,
  cerbos: 1,
  jobs: 1,
};
let containerHealth: Record<string, number> = HEALTHY_CONTAINERS;
let healthAge: number | null = 0;
let imageQuery = "";
const historyAnchor = Math.floor(Date.now() / 86400000) * 86400;
const seededRuns: string[] = [];
const seededCatalogs: string[] = [];
const stringMatcher: unknown = expect.any(String);
const runId = randomUUID();
const requestId = randomUUID();
type Series = {
  metric: Record<string, string>;
  value?: [number, string];
  values?: [number, string][];
};
const server = createServer((request, response) => {
  if (outage || (historyOutage && request.url?.includes("query_range"))) {
    response.writeHead(503).end();
    return;
  }
  const url = new URL(request.url ?? "/", "http://fixture");
  const now = Date.now() / 1000;
  const metric = (name: string, value: number, labels = {}): Series => ({
    metric: { __name__: name, ...labels },
    value: [now, String(value)],
  });
  let result: Series[] = url.pathname.endsWith("query_range")
    ? [
        {
          metric: { device: "disk", mountpoint: "/", fstype: "ext4" },
          values: points.map((value, index) => [
            historyAnchor - (dates[index] ?? 0) * 86400,
            String(value),
          ]),
        },
      ]
    : url.search.includes("node_filesystem")
      ? [
          metric("node_filesystem_size_bytes", 900, {
            device: "disk",
            mountpoint: "/",
            fstype: "ext4",
          }),
          metric("node_filesystem_avail_bytes", 600, {
            device: "disk",
            mountpoint: "/",
            fstype: "ext4",
          }),
        ]
      : url.search.includes("job_")
        ? scheduled
          ? [
              metric("job_last_success_timestamp_seconds", now - 60, {
                job: "chain",
              }),
              metric(
                "job_next_deadline_timestamp_seconds",
                now + deadlineOffset,
                {
                  job: "chain",
                },
              ),
              metric(
                "job_schedule_observed_timestamp_seconds",
                now + (futureObserved ? 10 * 365 * 86400 : -observedAge),
                { job: "chain" },
              ),
            ]
          : []
        : [
            metric("metrics_book_images_logical_bytes", 50, {
              instance: "first",
            }),
            metric(
              "metrics_book_host_inventory_timestamp_seconds",
              now - inventoryAge,
              { instance: "first" },
            ),
            metric("metrics_book_host_inventory_failed", inventoryFailed),
            ...(crashDumpSettings
              ? [
                  metric(
                    "metrics_book_host_suid_dumpable",
                    crashDumpSettings.dumpable,
                  ),
                  metric(
                    "metrics_book_host_core_handler",
                    crashDumpSettings.handler,
                  ),
                ]
              : []),
            ...Object.entries(containerHealth)
              .filter(() =>
                url.searchParams.get("query")?.includes("container_healthy"),
              )
              .map(([service, value]) =>
                metric("metrics_book_container_healthy", value, { service }),
              ),
          ];
  if (
    url.search.includes("node_filesystem") &&
    !url.pathname.endsWith("query_range")
  ) {
    result = result.filter(
      (series) =>
        filesystemMode === "paired" ||
        series.metric.__name__ ===
          (filesystemMode === "only_size"
            ? "node_filesystem_size_bytes"
            : "node_filesystem_avail_bytes"),
    );
    if (url.searchParams.get("query")?.includes("timestamp("))
      result.push(
        ...result.map((series): Series => ({
          ...series,
          metric: {
            ...series.metric,
            __name__: String(series.metric.__name__).replace(
              "_bytes",
              "_observed_timestamp_seconds",
            ),
          },
          value: [now, String(now - filesystemAge)],
        })),
      );
  }
  if (
    extraInventoryAge !== null &&
    !url.pathname.endsWith("query_range") &&
    !url.search.includes("node_filesystem") &&
    !url.search.includes("job_")
  )
    result.push(
      metric(
        "metrics_book_host_inventory_timestamp_seconds",
        now - extraInventoryAge,
        { instance: "second" },
      ),
    );
  if (malformedHistory && url.pathname.endsWith("query_range"))
    result = [{ metric: {}, values: [[now, "NaN"]] }];
  if (url.search.includes("job_")) {
    if (malformedDeadlines)
      result = [
        metric("job_next_deadline_timestamp_seconds", NaN, { job: "chain" }),
      ];
    if (extraSchedule) {
      result = result.map((series) => ({
        ...series,
        metric: { ...series.metric, instance: "first" },
      }));
      result.push(
        metric(extraSchedule.name, now + extraSchedule.value, {
          job: "chain",
          instance: "second",
        }),
      );
    }
  }
  if (
    extraImageAge !== null &&
    !url.pathname.endsWith("query_range") &&
    !url.search.includes("job_") &&
    !url.search.includes("node_filesystem")
  ) {
    result.push({
      metric: {
        __name__: "metrics_book_images_logical_bytes",
        instance: "second",
      },
      value: [now - extraImageAge, "50"],
    });
  }
  if (!url.search.includes("node_filesystem") && !url.search.includes("job_")) {
    imageQuery = url.searchParams.get("query") ?? "";
    const age = healthAge;
    if (
      age !== null &&
      imageQuery.includes("timestamp(metrics_book_container_healthy)")
    )
      result.push(
        ...result
          .filter(
            (series) =>
              series.metric.__name__ === "metrics_book_container_healthy",
          )
          .map((series) =>
            metric(
              "metrics_book_container_health_observed_timestamp_seconds",
              now - age,
              {
                service: series.metric.service,
                observation: "health_timestamp",
              },
            ),
          ),
      );
  }
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify({
      status: "success",
      data: {
        resultType: url.pathname.endsWith("query_range") ? "matrix" : "vector",
        result,
      },
    }),
  );
});
let origin: URL;
// The service behind the Secrets page, on reports of made-up secrets.
const SECRETS = ["SOURCES__SHOP__TOKEN", "SOURCES__ERP__PASSWORD"];
const secretRoot = mkdtempSync(join(tmpdir(), "ops-secrets-"));
mkdirSync(join(secretRoot, "catalog"));
writeFileSync(
  join(secretRoot, "catalog/secrets.json"),
  JSON.stringify({
    secrets: SECRETS.map((name, index) => ({
      position: index + 1,
      name,
      description: "Made up.",
      how_to_get: "",
      required: true,
      rotate_days: 90,
      containers: ["jobs"],
      held_by: "",
      hint_allowed: true,
      origin: "project",
      area: "pipelines",
      used_by: ["shop"],
    })),
  }),
);
const jobsPool = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const superuser = new pg.Pool({ connectionString: superuserUrl() });
/** Both containers report now; jobs says which of SECRETS it holds. */
async function reported(held: string[]) {
  await superuser.query("truncate secret_report, secret_report_item");
  for (const [by, items] of [
    [pool, []],
    [
      jobsPool,
      SECRETS.map((name) =>
        held.includes(name)
          ? { name, state: "set", hint: "k3P9", change_mark: "0001" }
          : { name, state: "missing" },
      ),
    ],
  ] as const)
    await by.query("select secret_report_write($1, $2, $3::jsonb)", [
      SHA,
      "0001",
      JSON.stringify(items),
    ]);
}
const health = (url: URL | null = origin, startedAt?: Date) =>
  createOpsHealth({
    startedAt,
    secrets: createSecrets({
      pool,
      authorizer,
      audit: createAuditLog(auditPool, pool),
      projectRoot: secretRoot,
      gitSha: SHA,
      baseUrl: new URL("https://metrics.example.com"),
    }),
    externalCheckUrl: null,
    corePattern: () => Promise.resolve(corePattern),
    pool,
    act,
    engine: fixture.engine,
    monitoring: createMonitoringClient(url),
    gitSha: SHA,
    projectRoot: new URL("../../../../examples/ecommerce", import.meta.url)
      .pathname,
    budgets,
  });
async function person(roles: string[]): Promise<OpsContext> {
  const built = build([]);
  const cookie = await signIn(built, roles);
  const authenticate = createAuthenticate(built.auth, null);
  let principal: OpsContext["principal"] | undefined;
  const route = new Hono();
  route.get("/", async (context) => {
    principal = await authenticate(
      context,
      resourcesFor(new URL("http://localhost:3000")).api,
    );
    return context.text("ok");
  });
  expect(
    (await route.request("http://localhost:3000/", { headers: { cookie } }))
      .status,
  ).toBe(200);
  if (!principal) throw new Error("missing principal");
  return { principal, requestId: randomUUID() };
}
beforeAll(async () => {
  fixture = await warmAnfraFixture();
  reader = await person(["ops_reader"]);
  viewer = await person(["viewer"]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing listener");
  origin = new URL(`http://127.0.0.1:${String(address.port)}`);
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status,finished_at) values($1,'ops_disk','manual',$2,'passed',now())",
    [runId, SHA],
  );
  await migrator.query(
    "insert into job_request(id,job,requested_by,run_id) values($1,'ops_disk','sample',$2)",
    [requestId, runId],
  );
  await migrator.query(
    `insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'result','ops',now(),1,'passed',$2)`,
    [
      runId,
      {
        result: {
          as_of: new Date().toISOString(),
          git_sha: SHA,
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
}, 180000);
afterAll(async () => {
  fixture.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  await migrator.query("delete from job_request where id=$1", [requestId]);
  await migrator.query("delete from run where id=$1", [runId]);
  await superuser.query("truncate secret_report, secret_report_item");
  await Promise.all([auditPool.end(), jobsPool.end(), superuser.end()]);
  rmSync(secretRoot, { recursive: true });
});
afterEach(async () => {
  outage = false;
  historyOutage = false;
  malformedHistory = false;
  points = [100, 200, 300];
  dates = [2, 1, 0];
  inventoryAge = 0;
  filesystemMode = "paired";
  filesystemAge = 0;
  extraInventoryAge = null;
  scheduled = false;
  futureObserved = false;
  malformedDeadlines = false;
  inventoryFailed = 0;
  crashDumpSettings = { dumpable: 0, handler: 0 };
  corePattern = null;
  observedAge = 1;
  deadlineOffset = 600;
  extraSchedule = null;
  extraImageAge = null;
  containerHealth = HEALTHY_CONTAINERS;
  healthAge = 0;
  await migrator.query("delete from catalog_sync where id=any($1::uuid[])", [
    seededCatalogs,
  ]);
  await migrator.query("delete from run where id=any($1::uuid[])", [
    seededRuns,
  ]);
  seededRuns.length = 0;
  seededCatalogs.length = 0;
  await superuser.query("truncate secret_report, secret_report_item");
  await migrator.query(
    "update run set status='passed',finished_at=now() where id=$1",
    [runId],
  );
  await stored();
});
async function stored(
  items: OpsItem[] = [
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
  checks: OpsCheck[] = [],
) {
  await migrator.query(
    "update run_step set detail=$2 where run_id=$1 and name='result'",
    [
      runId,
      {
        result: {
          as_of: new Date().toISOString(),
          git_sha: SHA,
          items,
          checks,
          next_cursor: null,
        },
      },
    ],
  );
}
async function seed(
  job: string,
  status = "passed",
  ageSeconds = 60,
  trigger = "manual",
) {
  const id = randomUUID();
  seededRuns.push(id);
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,started_at,finished_at,status) values($1,$2,$3,$4,now()-$5::int*interval '1 second',case when $6='running' then null else now()-$5::int*interval '1 second' end,$6)",
    [id, job, trigger, SHA, ageSeconds, status],
  );
  return id;
}
async function record(
  job: "backup" | "restore_test",
  status = "passed",
  ageSeconds = 60,
) {
  const id = await seed(job, status, ageSeconds);
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'evidence',$2,now(),1,'passed')",
    [id, job === "backup" ? "backup" : "restore"],
  );
  return id;
}
async function greenDoctor() {
  scheduled = true;
  await seed("catalog", "passed", 600, "deploy");
  const catalog = randomUUID();
  seededCatalogs.push(catalog);
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,$2,'skipped',now())",
    [catalog, SHA],
  );
  const transform = await seed("chain", "passed", 60, "schedule");
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'build','dbt_build',now(),1,'passed')",
    [transform],
  );
  await record("backup");
  await record("restore_test");
}
const field = (report: { checks: OpsCheck[] }, name: string) =>
  report.checks.find((item) => item.field === name);
const filesystem = (report: { items: OpsItem[] }) =>
  report.items.find((item) => item.values.storage_scope === "vm_filesystem")
    ?.values;
it("unavailable observations fail with the next command", async () => {
  outage = true;
  const report = await health().doctor(reader);
  expect(report.checks).toContainEqual(
    expect.objectContaining({
      code: "external_check",
      field: "monitoring.external_check_url",
      value: null,
      evidence: "no_evidence",
      passed: true,
    }),
  );
  expect(report.checks).toContainEqual(
    expect.objectContaining({
      field: "monitoring.images",
      passed: false,
      evidence: "failed",
      value: null,
      suggestion: stringMatcher,
    }),
  );
  expect(report.checks).toContainEqual(
    expect.objectContaining({
      code: "secret_report",
      field: "secret_rotation",
      passed: false,
      evidence: "missing",
      value: null,
      suggestion: stringMatcher,
    }),
  );
  expect(report.checks).toContainEqual(
    expect.objectContaining({ field: "anfra", passed: true }),
  );
  expect(report.checks).toContainEqual(
    expect.objectContaining({ field: "postgres", passed: true }),
  );
  for (const field of [
    "catalog",
    "deployment",
    "first_job",
    "backup",
    "restore_test",
  ]) {
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        field,
        passed: false,
        evidence: "missing",
        value: null,
      }),
    );
  }

  expect((await health(null).doctor(reader)).checks).toContainEqual(
    expect.objectContaining({
      field: "monitoring.images",
      evidence: "missing",
      passed: false,
    }),
  );
  await expect(health().doctor(viewer)).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(health().disk(viewer, randomUUID())).rejects.toMatchObject({
    code: "forbidden",
  });
  outage = false;
});
it("disk slope needs three fresh dated points and avoids double counting", async () => {
  const disk = await health().disk(reader, requestId);
  const filesystemValues: unknown = expect.objectContaining({
    bytes: 300,
    growth_bytes_per_day: 100,
    days_until_full: 6,
    storage_scope: "vm_filesystem",
  });
  expect(disk.items).toContainEqual(
    expect.objectContaining({ name: "/", values: filesystemValues }),
  );
  expect(
    disk.items.find((item) => item.name === "images")?.values,
  ).toMatchObject({ bytes: 50, storage_scope: "images_logical" });
  expect(
    disk.items.find((item) => item.name === "warehouse")?.values,
  ).toMatchObject({ bytes: 123, storage_scope: "warehouse" });
  for (const values of [
    [300, 200, 100],
    [100, 200],
  ]) {
    points = values;
    expect(
      (await health().disk(reader, requestId)).items.find(
        (item) => item.name === "/",
      )?.values.days_until_full,
    ).toBeNull();
  }
  points = [100, 200, 300];
  dates = [2, 2, 0];
  await expect(health().disk(reader, requestId)).rejects.toMatchObject({
    code: "unavailable",
  });
  dates = [10, 9, 8];
  expect(
    (await health().disk(reader, requestId)).items.find(
      (item) => item.name === "/",
    )?.values.days_until_full,
  ).toBeNull();
  dates = [2, 1, 0];
  inventoryAge = 121;
  expect((await health().disk(reader, requestId)).checks).toContainEqual(
    expect.objectContaining({
      field: "host_inventory",
      passed: false,
      evidence: "stale",
    }),
  );
  await migrator.query(
    "update run set status='running',finished_at=null where id=$1",
    [runId],
  );
  await expect(health().disk(reader, requestId)).rejects.toMatchObject({
    code: "ops_pending",
  });
});
it("warehouse absence, missing bytes and old dates fail storage evidence", async () => {
  await stored([]);
  expect(
    field(await health().disk(reader, requestId), "warehouse"),
  ).toMatchObject({ passed: false, evidence: "missing" });
  await stored([
    {
      kind: "storage",
      name: "warehouse",
      values: {
        storage_scope: "warehouse",
        observed_at: new Date().toISOString(),
      },
    },
  ]);
  let report = await health().disk(reader, requestId);
  expect(field(report, "warehouse")).toMatchObject({
    passed: false,
    value: null,
  });
  expect(
    report.items.find((item) => item.name === "warehouse")?.values.status,
  ).toBe("missing");
  await stored([
    {
      kind: "storage",
      name: "warehouse",
      values: {
        storage_scope: "warehouse",
        bytes: 123,
        observed_at: "2020-01-01T00:00:00.000Z",
      },
    },
  ]);
  report = await health().disk(reader, requestId);
  expect(field(report, "warehouse")).toMatchObject({
    passed: false,
    evidence: "stale",
  });
});
it("every filesystem series requires its size and availability pair", async () => {
  for (const mode of ["only_size", "only_avail"]) {
    filesystemMode = mode;
    expect(
      field(await health().disk(reader, requestId), "filesystems")?.passed,
    ).toBe(false);
  }
});
it("missing monitoring and outages retain measured storage with next commands", async () => {
  for (const mode of ["missing", "outage"]) {
    historyOutage = mode === "outage";
    const report = await health(mode === "missing" ? null : origin).disk(
      reader,
      requestId,
    );
    expect(field(report, "monitoring.disk_history")).toMatchObject({
      passed: false,
      evidence: mode === "missing" ? "missing" : "failed",
      suggestion: stringMatcher,
    });
    expect(
      report.items.find((item) => item.name === "app_database")?.values.bytes,
    ).toBeGreaterThan(0);
    expect(
      report.items.find((item) => item.name === "warehouse")?.values.bytes,
    ).toBe(123);
    expect(filesystem(report)?.growth_bytes_per_day ?? null).toBeNull();
  }
  historyOutage = false;
  malformedHistory = true;
  await expect(health().disk(reader, requestId)).rejects.toMatchObject({
    code: "unavailable",
    field: "monitoring.disk_history",
    value: "invalid",
    rule: stringMatcher,
    suggestion: stringMatcher,
  });
});
it("stored checks cannot return connection strings or SQL text", async () => {
  await stored(
    [
      {
        kind: "storage",
        name: "postgresql://warehouse:SYNTHETIC@postgres:5432/warehouse",
        values: {
          storage_scope: "warehouse",
          bytes: 123,
          observed_at: new Date().toISOString(),
        },
      },
    ],
    [
      {
        code: "unsafe",
        field: "connection",
        value: "postgresql://warehouse:SYNTHETIC@postgres:5432/warehouse",
        rule: "select synthetic from customers",
        suggestion: "unsafe",
        passed: false,
        evidence: "failed",
      },
    ],
  );
  const report = await health().disk(reader, requestId);
  expect(JSON.stringify(report)).not.toMatch(
    /SYNTHETIC|select synthetic|unsafe|connection/,
  );
  expect(
    report.items.find((item) => item.values.storage_scope === "warehouse")
      ?.name,
  ).toBe("warehouse");
  expect(field(report, "warehouse_result")).toMatchObject({
    passed: false,
    value: null,
    rule: stringMatcher,
    suggestion: "mb ops disk",
  });
});
it("two dated days spanning 48 hours cannot project growth", async () => {
  dates = [2, 1.75, 0];
  points = [100, 125, 300];
  const values = filesystem(await health().disk(reader, requestId));
  expect(values).toMatchObject({
    growth_bytes_per_day: null,
    days_until_full: null,
    status: "insufficient_daily_points",
  });
});
it("failed deployment evidence never passes doctor", async () => {
  await greenDoctor();
  await seed("catalog", "failed", 0, "deploy");
  expect(field(await health().doctor(reader), "deployment")?.passed).toBe(
    false,
  );
});
it("a failed deploy chain fails the deployment until a later one passes, whatever the catalog does", async () => {
  // Its own reader: the shared one's request allowance is for the others.
  const own = await person(["ops_reader"]);
  const passed = async () =>
    field(await health().doctor(own), "deployment")?.passed;
  const older = await seed("chain", "failed", 1000, "deploy");
  await migrator.query("update run set git_sha=$2 where id=$1", [
    older,
    "b".repeat(40),
  ]);
  for (const [job, status, age, trigger, expected] of [
    // Another version's failed chain is not this one's.
    ["noop", "passed", 900, "deploy", true],
    ["chain", "failed", 800, "deploy", false],
    ["catalog", "passed", 700, "deploy", false],
    ["noop", "passed", 600, "deploy", false],
    ["chain", "passed", 500, "manual", false],
    ["chain", "passed", 400, "deploy", true],
    ["catalog", "passed", 300, "deploy", true],
    ["catalog", "failed", 200, "deploy", false],
  ] as const) {
    await seed(job, status, age, trigger);
    expect(await passed(), `${job} ${status} ${trigger}`).toBe(expected);
  }
});
it("a chain started by hand before the deploy's catalog ended is the first job", async () => {
  // Its own reader: the shared one's request allowance is for the others.
  const own = await person(["ops_reader"]);
  const firstJob = async () => field(await health().doctor(own), "first_job");
  const missing = { passed: false, evidence: "missing" };
  const request = randomUUID();
  const chain = await seed("chain", "passed", 300);
  const catalog = await seed("catalog", "passed", 100, "deploy");
  // The disk report every test shares is a run of this version too.
  const shared = "update run set git_sha=$2 where id=$1";
  await migrator.query(shared, [runId, "b".repeat(40)]);
  try {
    // Without the worker's request the deploy run counts from its end.
    expect(await firstJob()).toMatchObject(missing);
    await migrator.query(
      "insert into job_request(id,job,args,trigger,requested_by,requested_at,taken_at,run_id) values($1,'catalog',$2,'deploy','worker',now()-interval '400 seconds',now(),$3)",
      [request, { git_sha: SHA }, catalog],
    );
    expect(await firstJob()).toMatchObject({ value: SHA, passed: true });
    // A chain that failed is not hidden by the catalog that passed after it.
    await migrator.query("update run set status='failed' where id=$1", [chain]);
    expect(await firstJob()).toMatchObject({ value: SHA, passed: false });
    // Nor does a job from before the deploy stand in for one after it.
    await migrator.query(
      "update run set status='passed',started_at=now()-interval '500 seconds' where id=$1",
      [chain],
    );
    expect(await firstJob()).toMatchObject(missing);
    // After a deploy's own chain only a job that started later counts.
    await migrator.query(
      "update run set started_at=now()-interval '300 seconds' where id=$1",
      [chain],
    );
    await seed("chain", "passed", 200, "deploy");
    expect(await firstJob()).toMatchObject(missing);
    await seed("transform", "failed", 50);
    expect(await firstJob()).toMatchObject({ value: SHA, passed: false });
  } finally {
    await migrator.query(shared, [runId, SHA]);
    await migrator.query("delete from job_request where id=$1", [request]);
  }
});
it("failed backup evidence never passes doctor", async () => {
  await greenDoctor();
  await record("backup", "failed", 0);
  expect(field(await health().doctor(reader), "backup")?.passed).toBe(false);
});
it("a backup older than 26 hours fails its window", async () => {
  await greenDoctor();
  await migrator.query(
    "update run set started_at=now()-interval '27 hours',finished_at=now()-interval '27 hours' where id=any($1::uuid[]) and job='backup'",
    [seededRuns],
  );
  expect(field(await health().doctor(reader), "backup")).toMatchObject({
    passed: false,
    evidence: "stale",
  });
});
it("a failed scheduled run remains a failure despite success metrics", async () => {
  await greenDoctor();
  await seed("chain", "failed", 0, "schedule");
  expect(field(await health().doctor(reader), "schedule.chain")?.passed).toBe(
    false,
  );
});
it("a scheduled run stopped before publish says which column and the fix", async () => {
  await greenDoctor();
  const id = await seed("chain", "failed", 0, "schedule");
  const message = "policy_tags.new_locks_held: visits.is_test: Tag it.";
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'new_locks','lineage',now(),1,'failed',$2)",
    [id, { message }],
  );
  // A reader of its own: the file's shared one is near its requests a minute.
  const own = await person(["ops_reader"]);
  expect(field(await health().doctor(own), "schedule.chain")).toMatchObject({
    passed: false,
    suggestion: message,
  });
});
it("a raw lake whose copy failed or is late says so, and no lake says nothing", async () => {
  await greenDoctor();
  const own = await person(["ops_reader"]);
  const read = async () => field(await health().doctor(own), "raw_lake_copy");
  const copied = async (status: string, days: number) => {
    const id = await seed("transform", "passed", 0);
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'lake_raw_copy','dbt_build',now()-$2*interval '1 day',1,$3)",
      [id, days, status],
    );
    return id;
  };
  expect(await read()).toBeUndefined();

  const first = await copied("failed", 9.5);
  expect(await read()).toMatchObject({
    value: null,
    passed: false,
    evidence: "failed",
  });
  expect((await read())?.suggestion).toContain(`mb ops run ${first}`);
  await copied("passed", 9);
  expect(await read()).toMatchObject({ passed: false, evidence: "stale" });
  expect((await read())?.rule).toContain("two weeks");
  expect((await read())?.suggestion).toContain("mb ops refresh");
  await copied("passed", 7);
  expect(await read()).toMatchObject({ passed: true, evidence: "measured" });
  const failed = await copied("failed", 0.1);
  expect(await read()).toMatchObject({ passed: false, evidence: "failed" });
  expect((await read())?.suggestion).toContain(`mb ops run ${failed}`);
});
it("stale inventory suppresses both slope and days until full", async () => {
  inventoryAge = 121;
  expect(filesystem(await health().disk(reader, requestId))).toMatchObject({
    growth_bytes_per_day: null,
    days_until_full: null,
    status: "unavailable",
  });
});
it("all inventory signals and schedule observation dates must be fresh", async () => {
  await greenDoctor();
  extraInventoryAge = 121;
  expect(field(await health().doctor(reader), "host_inventory")?.passed).toBe(
    false,
  );
  extraInventoryAge = null;
  futureObserved = true;
  expect(field(await health().doctor(reader), "schedule.chain")?.passed).toBe(
    false,
  );
});
it("old filesystem samples and histories cannot claim current measurements", async () => {
  filesystemAge = 240;
  expect(
    field(await health().disk(reader, requestId), "filesystem./"),
  ).toMatchObject({ passed: false, evidence: "stale" });
  filesystemAge = 0;
  dates = [6, 5, 4];
  expect(filesystem(await health().disk(reader, requestId))).toMatchObject({
    growth_bytes_per_day: null,
    days_until_full: null,
    status: "stale",
  });
});
it("doctor stays green for unchanged catalog and work in progress", async () => {
  await greenDoctor();
  await reported(SECRETS);
  await seed("backup", "running", 0);
  await seed("chain", "skipped", 0, "schedule");
  const report = await health().doctor(reader);
  expect(report.checks.filter((check) => !check.passed)).toEqual([]);
  expect(
    report.items.find((item) => item.name === "capabilities")?.values,
  ).toMatchObject({
    mode: "restarts_only",
    container_utilization: null,
    status: "unavailable",
  });
  const disk = await health().disk(reader, requestId);
  expect(disk.items.every((item) => !("device" in item.values))).toBe(true);
  const audit = await migrator.query<{ resource_id: string }>(
    "select resource_id from audit_event where request_id=$1 and resource_kind='ops' and status='ok'",
    [reader.requestId],
  );
  expect(audit.rows.some((row) => row.resource_id === requestId)).toBe(true);
});
it("counts secrets for each kind of Ops reader with no name, area, position or hint", async () => {
  await reported(["SOURCES__SHOP__TOKEN"]);
  await superuser.query(
    "update secret_report_item set since = now() - interval '80 days' where since is not null",
  );
  const service: OpsContext = {
    principal: {
      kind: "service_account",
      id: "ops-service",
      roles: ["ops_reader"],
      attributes: {},
      via: "api",
      client_id: null,
      connection: { kind: "api_key", id: "made-up" },
    },
    requestId: randomUUID(),
  };
  // Their own readers: the shared one's request allowance is for the others.
  const own = await person(["ops_reader"]);
  // An ordinary mb login, with no scope for secrets.
  const cli: OpsContext = {
    principal: {
      ...own.principal,
      via: "api",
      client_id: "mb-cli",
      scopes: ["metrics:read"],
      connection: {
        kind: "oauth",
        id: "mb-cli",
        sessionId: "made-up",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
      },
    },
    requestId: randomUUID(),
  };
  for (const context of [own, service, cli]) {
    const report = await health().doctor(context);
    expect(
      report.checks.filter(({ code }) => code === "secret_report"),
    ).toEqual([
      expect.objectContaining({
        field: "secret_manifest",
        value: 1,
        passed: false,
        evidence: "measured",
      }),
      expect.objectContaining({
        field: "secret_rotation",
        value: 1,
        passed: false,
        evidence: "measured",
      }),
    ]);
    expect(report.items.filter(({ kind }) => kind === "secret_report")).toEqual(
      ["api", "jobs"].map((name) => ({
        kind: "secret_report",
        name,
        values: { reported_at: stringMatcher, status: "measured" },
      })),
    );
    const text = JSON.stringify(report);
    for (const hidden of [...SECRETS, "k3P9", "pipelines", "secret-1"])
      expect(text).not.toContain(hidden);
    const { rows } = await migrator.query<{ text: string }>(
      "select e::text as text from audit_event e where request_id = $1",
      [context.requestId],
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows)
      for (const hidden of [...SECRETS, "k3P9"])
        expect(row.text).not.toContain(hidden);
  }
  // An anonymous visitor a project's policy lets read Ops gets neither check.
  const anonymous = await health().doctor({
    principal: {
      kind: "anonymous",
      id: "anonymous",
      roles: ["ops_reader"],
      attributes: {},
      via: "browser",
      client_id: null,
    },
    requestId: randomUUID(),
  });
  expect(JSON.stringify(anonymous)).not.toMatch(/secret/i);
  expect(field(anonymous, "postgres")?.passed).toBe(true);
});
it("never passes the secrets checks on a report that is stale or from another version", async () => {
  await reported(SECRETS);
  const own = await person(["ops_reader"]);
  const states = async () => {
    const report = await health().doctor(own);
    return ["secret_manifest", "secret_rotation"].map((name) => {
      const check = field(report, name);
      return [check?.value, check?.passed, check?.evidence];
    });
  };
  expect(await states()).toEqual([
    [0, true, "measured"],
    [0, true, "measured"],
  ]);
  for (const change of [
    "update secret_report set reported_at = reported_at - interval '4 hours' where container = 'jobs'",
    "update secret_report set reported_at = now(), commit = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' where container = 'jobs'",
  ]) {
    await superuser.query(change);
    expect(await states()).toEqual([
      [0, false, "stale"],
      [0, false, "stale"],
    ]);
  }
  await superuser.query("delete from secret_report_item");
  await superuser.query("delete from secret_report where container = 'jobs'");
  expect(await states()).toEqual([
    [null, false, "missing"],
    [null, false, "missing"],
  ]);
});
it("malformed doctor deadlines refuse with one audited error", async () => {
  await greenDoctor();
  malformedDeadlines = true;
  const context = { ...reader, requestId: randomUUID() };
  await expect(health().doctor(context)).rejects.toMatchObject({
    code: "unavailable",
    field: "monitoring.job_deadlines",
    value: "invalid",
    rule: stringMatcher,
    suggestion: stringMatcher,
  });
  const audit = await migrator.query<{ status: string }>(
    "select status from audit_event where request_id=$1 order by at,id",
    [context.requestId],
  );
  expect(audit.rows.map((row) => row.status)).toEqual([
    "decided",
    "unavailable",
  ]);
});
it("warehouse names accept only the complete bounded alphabet", async () => {
  for (const [name, expected] of [
    ["sales.v1-prod_2", "sales.v1-prod_2"],
    ["a".repeat(64), "a".repeat(64)],
    ["a".repeat(65), "warehouse"],
    ["Upper", "warehouse"],
    ["warehouse\n", "warehouse"],
  ]) {
    await stored([
      {
        kind: "storage",
        name: String(name),
        values: {
          storage_scope: "warehouse",
          bytes: 123,
          observed_at: new Date().toISOString(),
        },
      },
    ]);
    const report = await health().disk(reader, requestId);
    expect(
      report.items.find((item) => item.values.storage_scope === "warehouse")
        ?.name,
    ).toBe(expected);
  }
});
it.each(["catalog", "first_job", "restore_test"])(
  "failed %s evidence is never hidden by a passed row",
  async (name) => {
    await greenDoctor();
    if (name === "catalog") {
      const id = randomUUID();
      seededCatalogs.push(id);
      await migrator.query(
        "insert into catalog_sync(id,git_sha,status,finished_at) values($1,$2,'failed',now())",
        [id, SHA],
      );
    } else if (name === "first_job") {
      await seed("transform", "failed", 500);
    } else await record("restore_test", "failed", 0);
    expect(field(await health().doctor(reader), name)?.passed).toBe(false);
  },
);
it("a version still being set up is named beside its failing checks, never instead of them", async () => {
  await record("backup");
  await record("restore_test");
  const WAITING = ["catalog", "deployment", "first_job", "transform_freshness"];
  // Its many reads would use up the shared reader's request limit.
  const own = await person(["ops_reader"]);
  const runner = await migrator.connect();
  const lock = (id: string) =>
    runner.query(
      "select pg_advisory_lock(hashtext('metrics_book.run'),hashtext($1))",
      [id],
    );
  const request = randomUUID();
  const read = async (startedAt?: Date) => {
    const report = await health(origin, startedAt).doctor(own);
    for (const name of WAITING)
      expect(field(report, name)).toMatchObject({ passed: false });
    expect(JSON.stringify(report)).not.toContain("PRIVATE");
    const item = report.items.find((entry) => entry.kind === "version_setup");
    expect(item?.name).toBe(SHA);
    expect(String(item?.values.checks).split(",")).toEqual(
      expect.arrayContaining(WAITING),
    );
    return item?.values;
  };
  try {
    expect(await read()).toMatchObject({ status: "starting", job: null });
    expect(await read(new Date(Date.now() - 600_000))).toMatchObject({
      status: "not_started",
    });
    await migrator.query(
      "insert into job_request(id,job,args,trigger,requested_by) values($1,'catalog',$2,'deploy','worker')",
      [request, { git_sha: "b".repeat(40) }],
    );
    // Another version's deploy request is not this one's.
    expect(await read()).toMatchObject({ status: "starting" });
    await migrator.query("update job_request set args=$2 where id=$1", [
      request,
      { git_sha: SHA },
    ]);
    expect(await read()).toMatchObject({ status: "queued", job: "catalog" });
    await migrator.query("delete from job_request where id=$1", [request]);
    const chain = await seed("chain", "running", 1200);
    await lock(chain);
    expect(await read()).toMatchObject({
      status: "running",
      job: "chain",
      run_id: chain,
    });
    // The runner is gone, so the run will never end.
    await runner.query("select pg_advisory_unlock_all()");
    expect(await read()).toMatchObject({
      status: "failed",
      error: "runner_stopped",
    });
    // Only the error's own name leaves the database, with the step it was in.
    await migrator.query(
      "update run set status='failed',finished_at=now(),error='dbt_build_failed: PRIVATE value 42' where id=$1",
      [chain],
    );
    // A raw lake's copy or a feed's tables that failed did not stop the build, so
    // neither is the step the run failed in, not even when no other step says it failed.
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status,log_tail) values($1,'lake_raw_copy','dbt_build',now(),1,'failed','PRIVATE'),($1,'feed_tables','dlt_pipeline',now(),1,'failed','PRIVATE')",
      [chain],
    );
    // Without a step named after an app, the run stopped at the feeds' tables.
    expect(await read()).toMatchObject({ step: "feed_tables" });
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status,log_tail) values($1,'feed_tables.purchasing','ops',now(),1,'failed','PRIVATE')",
      [chain],
    );
    expect(await read()).toMatchObject({ status: "failed", step: null });
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status,log_tail) values($1,'build','dbt_build',now(),1,'failed','PRIVATE'),($1,'model.shop.orders','dbt_model',now(),1,'failed','PRIVATE')",
      [chain],
    );
    expect(await read()).toMatchObject({
      status: "failed",
      job: "chain",
      error: "dbt_build_failed",
      step: "model.shop.orders",
    });
    for (const [error, shown] of [
      ["PRIVATE value 42", null],
      ["the runner stopped mid-run", "runner_stopped"],
    ]) {
      await migrator.query("update run set error=$2 where id=$1", [
        chain,
        error,
      ]);
      expect(await read()).toMatchObject({ status: "failed", error: shown });
    }
    // A later skip says nothing about the version.
    await seed("chain", "skipped", 40);
    expect(await read()).toMatchObject({ status: "failed", run_id: chain });
    // The same job tried again leaves its failure behind while it runs.
    const retry = await seed("chain", "running", 35);
    await lock(retry);
    expect(await read()).toMatchObject({ status: "running", run_id: retry });
    // A passed transform or chain ends the setup: what fails from then on
    // speaks for itself.
    const built = await seed("transform", "passed", 30);
    for (const job of ["transform", "chain"]) {
      await migrator.query("update run set job=$2 where id=$1", [built, job]);
      expect(
        (await health().doctor(own)).items.filter(
          (entry) => entry.kind === "version_setup",
        ),
      ).toEqual([]);
    }
  } finally {
    await runner.query("select pg_advisory_unlock_all()");
    runner.release();
    await migrator.query("delete from job_request where id=$1", [request]);
  }
});
it.each(["backup", "restore_test"] as const)(
  "%s needs recorded run evidence",
  async (job) => {
    await greenDoctor();
    await migrator.query(
      "delete from run_step using run where run_step.run_id=run.id and run.job=$1 and run.id=any($2::uuid[])",
      [job, seededRuns],
    );
    expect(field(await health().doctor(reader), job)).toMatchObject({
      passed: false,
      evidence: "failed",
    });
  },
);
it("a restore older than 32 days fails its window", async () => {
  await greenDoctor();
  await migrator.query(
    "update run set started_at=now()-interval '33 days',finished_at=now()-interval '33 days' where id=any($1::uuid[]) and job='restore_test'",
    [seededRuns],
  );
  expect(field(await health().doctor(reader), "restore_test")).toMatchObject({
    passed: false,
    evidence: "stale",
  });
});
it("fresh inventory still fails when its failed flag is set", async () => {
  inventoryFailed = 1;
  expect(field(await health().doctor(reader), "host_inventory")).toMatchObject({
    passed: false,
    evidence: "failed",
  });
});
it("future inventory cannot pass its freshness bound", async () => {
  inventoryAge = -3600;
  expect(field(await health().doctor(reader), "host_inventory")).toMatchObject({
    passed: false,
    evidence: "stale",
  });
});
it.each(["freshness", "deadline"])(
  "schedule %s must hold with a passed stored run",
  async (condition) => {
    await greenDoctor();
    expect(field(await health().doctor(reader), "schedule.chain")?.passed).toBe(
      true,
    );
    if (condition === "freshness") observedAge = 121;
    else deadlineOffset = -1;
    const report = await health().doctor(reader);
    expect(
      report.checks.some((check) => check.field === "monitoring.job_deadlines"),
    ).toBe(false);
    expect(field(report, "schedule.chain")?.passed).toBe(false);
  },
);
it.each([
  ["job_last_success_timestamp_seconds", 3600],
  ["job_next_deadline_timestamp_seconds", -1],
  ["job_schedule_observed_timestamp_seconds", -121],
] as const)("every %s series must pass", async (name, value) => {
  await greenDoctor();
  extraSchedule = { name, value };
  const report = await health().doctor(reader);
  expect(
    report.checks.some((check) => check.field === "monitoring.job_deadlines"),
  ).toBe(false);
  expect(field(report, "schedule.chain")?.passed).toBe(false);
});
it("a future warehouse observation is stale", async () => {
  await stored([
    {
      kind: "storage",
      name: "warehouse",
      values: {
        storage_scope: "warehouse",
        bytes: 123,
        observed_at: new Date(Date.now() + 3600000).toISOString(),
      },
    },
  ]);
  expect(
    field(await health().disk(reader, requestId), "warehouse"),
  ).toMatchObject({ passed: false, evidence: "stale" });
});
it("every logical image observation must be fresh", async () => {
  extraImageAge = 240;
  const report = await health().disk(reader, requestId);
  expect(field(report, "host_inventory")?.passed).toBe(true);
  expect(field(report, "image_sizes")).toMatchObject({
    passed: false,
    evidence: "stale",
  });
  expect(
    report.items.find((item) => item.name === "images")?.values.bytes,
  ).toBeNull();
});

it("queued observations exclude completed legacy requests", async () => {
  const id = randomUUID();
  const run = await seed("ops_disk");
  try {
    await migrator.query(
      "insert into job_request(id,job,requested_by,run_id,requested_at) values($1,'ops_disk','legacy',$2,now()-interval '1 day')",
      [id, run],
    );
    expect(field(await health().doctor(reader), "queue")).toMatchObject({
      value: "0",
      passed: true,
    });
  } finally {
    await migrator.query("delete from job_request where id=$1", [id]);
  }
});

it("a deploy's catalog that waits for its own chain is no stale queue", async () => {
  // Its own reader: the shared one's request allowance is for the others.
  const own = await person(["ops_reader"]);
  const id = randomUUID();
  const runner = await migrator.connect();
  const queue = async () => field(await health().doctor(own), "queue");
  try {
    await migrator.query(
      "insert into job_request(id,job,args,trigger,requested_by,requested_at) values($1,'catalog',$2,'deploy','worker',now()-interval '30 minutes')",
      [id, { git_sha: SHA }],
    );
    expect(await queue()).toMatchObject({ value: "1", passed: false });
    const chain = await seed("chain", "running", 1700);
    await runner.query(
      "select pg_advisory_lock(hashtext('metrics_book.run'),hashtext($1))",
      [chain],
    );
    expect(await queue()).toMatchObject({ value: "0", passed: true });
    // Another version's chain writes another catalog.
    await migrator.query("update job_request set args=$2 where id=$1", [
      id,
      { git_sha: "b".repeat(40) },
    ]);
    expect(await queue()).toMatchObject({ value: "1", passed: false });
    await migrator.query("update job_request set args=$2 where id=$1", [
      id,
      { git_sha: SHA },
    ]);
    // The chain's runner is gone, so somebody should have taken the catalog.
    await runner.query("select pg_advisory_unlock_all()");
    expect(await queue()).toMatchObject({ value: "1", passed: false });
  } finally {
    await runner.query("select pg_advisory_unlock_all()");
    runner.release();
    await migrator.query("delete from job_request where id=$1", [id]);
  }
});

it("an alert check that waits more than an hour, or failed all its tries today, fails the doctor", async () => {
  // Its own reader: the shared one's request allowance is for the others.
  const own = await person(["ops_reader"]);
  const run = await seed("chain");
  const id = randomUUID();
  try {
    await migrator.query(
      "insert into alert_check(id,run_id,datasets,requested_at,attempts,not_before) values($1,$2,'{}',now()-interval '50 minutes',1,now()+interval '5 minutes')",
      [id, run],
    );
    expect(field(await health().doctor(own), "alert_checks")).toMatchObject({
      value: "0",
      passed: true,
    });
    await migrator.query(
      "update alert_check set requested_at=now()-interval '61 minutes' where id=$1",
      [id],
    );
    expect(field(await health().doctor(own), "alert_checks")).toMatchObject({
      value: "1",
      passed: false,
      evidence: "measured",
      suggestion: "On the server, the api container's `docker logs` say why.",
    });
    for (const [attempts, age, value] of [
      [3, "23 hours", "1"],
      [3, "25 hours", "0"],
      // Ended at once, because another try could not help.
      [0, "1 hour", "0"],
    ] as const) {
      await migrator.query(
        "update alert_check set status='failed',attempts=$2,not_before=null,finished_at=now()-$3::interval where id=$1",
        [id, attempts, age],
      );
      expect(field(await health().doctor(own), "alert_checks")).toMatchObject({
        value,
        passed: value === "0",
        evidence: "measured",
      });
    }
  } finally {
    await migrator.query("delete from alert_check where id=$1", [id]);
  }
});

it("container health reports unhealthy and missing services together", async () => {
  containerHealth = { api: 0, anfra: 1, cerbos: 1, jobs: 1 };
  expect(field(await health().doctor(reader), "containers")).toMatchObject({
    code: "containers",
    passed: false,
    evidence: "measured",
    value: "api,postgres",
    suggestion:
      "Start the service; `docker ps -a` on the server shows why it stopped",
  });
});
it("healthy containers report the count of all listed services", async () => {
  containerHealth = { ...HEALTHY_CONTAINERS, node_exporter: 1 };
  expect(field(await health().doctor(reader), "containers")).toMatchObject({
    passed: true,
    evidence: "measured",
    value: 6,
  });
});
it("unhealthy optional services also fail container health", async () => {
  containerHealth = { ...HEALTHY_CONTAINERS, node_exporter: 0 };
  expect(field(await health().doctor(reader), "containers")).toMatchObject({
    passed: false,
    value: "node_exporter",
  });
});
it.each(["stale", "future", "missing"])(
  "%s container evidence cannot pass",
  async (mode) => {
    if (mode === "missing") containerHealth = {};
    else inventoryAge = mode === "future" ? -3600 : 121;
    expect(field(await health().doctor(reader), "containers")).toMatchObject({
      passed: false,
      evidence: mode === "missing" ? "missing" : "stale",
      value: null,
      suggestion:
        "On the server, run `systemctl list-timers 'metrics-book-host-metrics-*'` and read the failed unit's log with `journalctl`.",
    });
  },
);

it.each([121, -3600, null])(
  "container source age %s cannot pass beside fresh inventory",
  async (age) => {
    healthAge = age;
    expect(
      field(await health().doctor(await person(["ops_reader"])), "containers"),
    ).toMatchObject({
      passed: false,
      evidence: age === null ? "missing" : "stale",
    });
  },
);
it.each([0.5, 2])("container value %s cannot claim healthy", async (value) => {
  containerHealth = { ...HEALTHY_CONTAINERS, api: value };
  expect(
    field(await health().doctor(await person(["ops_reader"])), "containers"),
  ).toMatchObject({
    passed: false,
    value: "api",
    evidence: "measured",
  });
});
it("container queries retain the worst health and oldest source timestamp", async () => {
  await health().doctor(await person(["ops_reader"]));
  expect(imageQuery).toContain(
    "min by (instance,service) (metrics_book_container_healthy)",
  );
  expect(imageQuery).toContain(
    "min by (instance,service) (timestamp(metrics_book_container_healthy))",
  );
  expect(imageQuery).not.toContain(
    "container_start_time_seconds|container_healthy",
  );
});
it.each(["bad label", 'bad"label', "api\n", "a".repeat(64)])(
  "container label %j is refused",
  async (service) => {
    containerHealth = { ...HEALTHY_CONTAINERS, [service]: 0 };
    await expect(
      health().doctor(await person(["ops_reader"])),
    ).rejects.toMatchObject({
      code: "unavailable",
      field: "monitoring.images",
    });
  },
);
it.each([
  [2, 1, false, "core_pattern=handler,suid_dumpable=2"],
  [1, 1, false, "core_pattern=handler,suid_dumpable=1"],
  // Steps exec a readable interpreter and stay dumpable: 0 does not help.
  [0, 1, false, "core_pattern=handler,suid_dumpable=0"],
  [2, 0, true, "core_pattern=file,suid_dumpable=2"],
  [0, 0, true, "core_pattern=file,suid_dumpable=0"],
])(
  "suid_dumpable %s with core handler %s passes crash dumps: %s",
  async (dumpable, handler, passed, value) => {
    crashDumpSettings = { dumpable, handler };
    expect(
      field(await health().doctor(await person(["ops_reader"])), "crash_dumps"),
    ).toEqual({
      code: "crash_dumps",
      field: "crash_dumps",
      value,
      passed,
      evidence: "measured",
      rule: "The server must write crash dumps to a file, never hand them to another program or socket.",
      suggestion:
        "On the server run `sudo systemctl disable --now apport.service`, put `kernel.core_pattern = core` and `fs.suid_dumpable = 0` in /etc/sysctl.d/90-metrics-book.conf, then run `sudo sysctl --system`",
    });
  },
);
it("crash dump settings missing from fresh inventory cannot pass", async () => {
  crashDumpSettings = null;
  const check = field(
    await health().doctor(await person(["ops_reader"])),
    "crash_dumps",
  );
  expect(check).toMatchObject({
    passed: false,
    evidence: "missing",
    value: null,
  });
  expect(check?.suggestion).toContain("mb host-metrics install");
  expect(imageQuery).toContain("host_suid_dumpable|host_core_handler");
});
it("a second host without crash dump settings cannot pass", async () => {
  extraInventoryAge = 0;
  expect(
    field(await health().doctor(await person(["ops_reader"])), "crash_dumps"),
  ).toMatchObject({ passed: false, evidence: "missing" });
});
it.each(["stale", "failed"])(
  "%s host inventory cannot pass crash dumps",
  async (mode) => {
    if (mode === "failed") inventoryFailed = 1;
    else inventoryAge = 121;
    expect(
      field(await health().doctor(await person(["ops_reader"])), "crash_dumps"),
    ).toMatchObject({
      passed: false,
      evidence: mode,
      value: null,
    });
  },
);
it.each(["missing", "stale"])(
  "an unsafe kernel pattern fails crash dumps without %s host evidence",
  async (mode) => {
    if (mode === "stale") inventoryAge = 121;
    corePattern = "|/usr/share/apport/apport %p";
    expect(
      field(
        await health(mode === "missing" ? null : origin).doctor(
          await person(["ops_reader"]),
        ),
        "crash_dumps",
      ),
    ).toMatchObject({
      passed: false,
      evidence: "failed",
      value: "core_pattern=handler",
    });
  },
);
it.each(["core", null])(
  "a kernel pattern of %s cannot pass crash dumps without host evidence",
  async (pattern) => {
    corePattern = pattern;
    expect(
      field(
        await health(null).doctor(await person(["ops_reader"])),
        "crash_dumps",
      ),
    ).toMatchObject({ passed: false, evidence: "missing", value: null });
  },
);
it("a passed scheduled run still fails while its deadline cannot be read", async () => {
  await greenDoctor();
  const check = field(
    await health(null).doctor(await person(["ops_reader"])),
    "schedule.chain",
  );
  expect(check).toMatchObject({ passed: false, evidence: "missing" });
});
it("failed collector evidence agrees with host inventory", async () => {
  inventoryFailed = 1;
  const report = await health().doctor(await person(["ops_reader"]));
  expect(field(report, "host_inventory")?.evidence).toBe("failed");
  expect(field(report, "containers")).toMatchObject({
    passed: false,
    evidence: "failed",
  });
});
