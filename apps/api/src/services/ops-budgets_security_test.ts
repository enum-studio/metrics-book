import { createRateLimiter } from "./rate-limit.js";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  build,
  signIn,
  authorizer,
  migrator,
  pool,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { createAuditLog } from "../audit/audit-log.js";
import { loadOpsBudgets, type Budgets } from "../ops/load-budgets.js";
import type { OpsContext } from "./ops-contracts.js";
import { createOpsAction } from "./ops-action.js";
import { createOpsBudgets } from "./ops-budgets.js";

await vi.hoisted(async () => {
  const database = await import("../../test/database.js");
  await database.isolateDatabase("ops_budgets");
});

const SHA = "a".repeat(40);
const stringMatcher: unknown = expect.any(String);
const NOW = new Date("2026-11-01T00:30:00Z");
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
  statement_timeout: 30_000,
  lock_timeout: 150,
});
const act = createOpsAction({
  limiter: createRateLimiter(pool),
  authorizer,
  audit: createAuditLog(auditPool, pool),
});
const limits: Budgets = {
  entries: [
    {
      name: "transform",
      measure: "transform_wall_ms",
      maximum: 300000,
      selector: null,
    },
    {
      name: "queries",
      measure: "query_p95_ms",
      maximum: 800,
      selector: "ecommerce_sales",
    },
    {
      name: "memory",
      measure: "step_peak_rss_bytes",
      maximum: 2000000000,
      selector: "*",
    },
    {
      name: "embeddings",
      measure: "embedding_month_micro_usd",
      maximum: 5000000,
      selector: null,
    },
  ],
};
const evaluator = (budgets = limits, selectedPool = pool) =>
  createOpsBudgets({ pool: selectedPool, act, budgets, gitSha: SHA });
const runs: string[] = [];
const requests: string[] = [];
let reader: OpsContext;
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
  if (!principal) throw new Error("authentication produced no principal");
  const requestId = randomUUID();
  requests.push(requestId);
  return { principal, requestId };
}
async function seed(
  at = new Date(),
  options: {
    wall?: number;
    rss?: string | null;
    status?: string;
    trigger?: string;
    sha?: string;
    name?: string;
    step?: boolean;
  } = {},
) {
  const id = randomUUID();
  runs.push(id);
  const status = options.status ?? "passed";
  await migrator.query(
    `insert into run (id,job,trigger,git_sha,scale,started_at,finished_at,status)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      options.trigger === "bench" ? "bench" : "transform",
      options.trigger ?? "manual",
      options.sha ?? SHA,
      options.trigger === "bench" ? 1 : null,
      at,
      status === "running" ? null : at,
      status,
    ],
  );
  if (options.step !== false)
    await migrator.query(
      `insert into run_step (run_id,name,kind,started_at,wall_ms,peak_rss_bytes,status,detail)
     values ($1,$2,'dbt_build',$3,$4,$5,$6,'{"system_peak_buffer_memory":999999999999,"sql":"PRIVATE"}')`,
      [
        id,
        options.name ?? "build",
        at,
        options.wall ?? 300000,
        options.rss === undefined ? "2000000000" : options.rss,
        status === "failed" ? "failed" : "passed",
      ],
    );
  return id;
}
async function query(
  at: Date,
  duration: number,
  status = "ok",
  dataset = "ecommerce_sales",
) {
  const requestId = randomUUID();
  requests.push(requestId);
  await migrator.query(
    `insert into audit_event (at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms,dataset)
     values ($1,'person','sample','api',$2,'query','dataset',$3,'allow',$4,$5,$3)`,
    [at, requestId, dataset, status, duration],
  );
}
async function spend(at: Date, cost: string, runId: string | null) {
  const requestId = randomUUID();
  requests.push(requestId);
  await migrator.query(
    `insert into embedding_usage (at,provider,model,tokens,cost_micro_usd,purpose,tokens_estimated,duration_ms,run_id,request_id)
     values ($1,'openai','sample',1,$2,$3,false,1,$4,$5)`,
    [at, cost, runId ? "document" : "query", runId, runId ? null : requestId],
  );
}
beforeAll(async () => {
  reader = await person(["ops_reader"]);
});
afterEach(async () => {
  await migrator.query(
    "delete from embedding_usage where run_id=any($1::uuid[]) or request_id=any($2::uuid[])",
    [runs, requests],
  );
  await migrator.query("delete from run where id=any($1::uuid[])", [runs]);
  await migrator.query(
    "delete from audit_event where request_id=any($1::uuid[])",
    [requests],
  );
  runs.length = 0;
});
afterAll(async () => {
  await auditPool.end();
});

it("quiet query windows pass as no_evidence while stale transforms fail", async () => {
  const id = await seed(new Date(Date.now() - 60000));
  await seed(new Date(), { trigger: "bench", wall: 999999 });
  await seed(new Date(), { sha: "b".repeat(40), wall: 999999 });
  await query(new Date(), 9999, "unavailable");
  const report = await evaluator().check(reader);
  expect(report.checks.every((check) => check.passed)).toBe(true);
  expect(
    report.checks.find((check) => check.field === "queries"),
  ).toMatchObject({ value: null, evidence: "no_evidence", passed: true });
  expect(
    report.items.find((item) => item.name === "queries")?.values,
  ).toMatchObject({ value: null, evidence_count: 0, maximum: 800, unit: "ms" });
  await migrator.query(
    "update run set started_at=now()-interval '25 hours',finished_at=now()-interval '25 hours' where id=$1",
    [id],
  );
  const stale = await evaluator({ entries: [] }).check(reader);
  expect(stale.items).toMatchObject([
    { kind: "budgets", values: { message: "No limits configured." } },
  ]);
  expect(stale.checks).toMatchObject([
    { code: "transform_freshness", evidence: "stale", passed: false },
  ]);
  await migrator.query(
    "update run set status='failed',started_at=now()-interval '1 minute',finished_at=now()-interval '1 minute' where id=$1",
    [id],
  );
  expect(
    (await evaluator().check(reader)).checks.find(
      (check) => check.code === "transform_freshness",
    ),
  ).toMatchObject({ evidence: "failed", passed: false });
  await seed(new Date(), { status: "running", step: false });
  expect(
    (await evaluator().check(reader)).checks.find(
      (check) => check.code === "transform_freshness",
    ),
  ).toMatchObject({ evidence: "stale", passed: false });
  expect(
    (await evaluator().measure(new Date(0))).find(
      (check) => check.code === "transform_freshness",
    ),
  ).toMatchObject({ value: null, evidence: "missing", passed: false });
});

it("skipped runs without dbt preserve fresh transform evidence", async () => {
  await seed(new Date(NOW.getTime() - 20 * 60000));
  await seed(new Date(NOW.getTime() - 10 * 60000), {
    status: "skipped",
    step: false,
  });
  expect(
    (await evaluator().measure(NOW)).find(
      (entry) => entry.code === "transform_freshness",
    ),
  ).toMatchObject({ value: 20 * 60000, evidence: "measured", passed: true });
});

it("a chain that loaded nothing is as old as the last load", async () => {
  const loaded = await seed(new Date(NOW.getTime() - 30 * 3600000));
  const without = await seed(new Date(NOW.getTime() - 60000));
  const step = (run: string, name: string, kind: string, hours: number) =>
    migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,$2,$3,$4,0,$5)",
      [
        run,
        name,
        kind,
        new Date(NOW.getTime() - hours * 3600000),
        kind === "ops" ? "skipped" : "passed",
      ],
    );
  const freshness = async () =>
    (await evaluator().measure(NOW)).find(
      (entry) => entry.code === "transform_freshness",
    );
  await step(loaded, "orders", "dlt_pipeline", 30);
  expect(await freshness()).toMatchObject({ passed: true, value: 60000 });

  await step(without, "load", "ops", 0.01);
  expect(await freshness()).toMatchObject({
    evidence: "stale",
    passed: false,
    value: 30 * 3600000,
  });
});

it("budget boundaries use original integer units and UTC month", async () => {
  const id = await seed(new Date(NOW.getTime() - 60000));
  await spend(new Date("2026-10-31T23:59:59Z"), "9007199254740993", id);
  for (const delta of [-1, 0, 1]) {
    await migrator.query(
      "update run_step set wall_ms=$1,peak_rss_bytes=$2 where run_id=$3",
      [300000 + delta, String(2000000000 + delta), id],
    );
    await migrator.query("delete from embedding_usage where at >= $1", [
      new Date("2026-11-01T00:00:00Z"),
    ]);
    await spend(new Date(NOW.getTime() - 1000), String(5000000 + delta), id);
    const observations = await evaluator().measure(NOW);
    for (const [field, maximum, unit] of [
      ["transform", 300000, "ms"],
      ["memory", 2000000000, "bytes"],
      ["embeddings", 5000000, "micro_usd"],
    ] as const) {
      expect(observations.find((entry) => entry.field === field)).toMatchObject(
        {
          value: maximum + delta,
          maximum,
          unit,
          passed: delta <= 0,
          evidence: "measured",
          evidence_count: 1,
        },
      );
    }
  }
  await spend(new Date(NOW.getTime() - 1000), "9007199254740993", null);
  expect(
    (await evaluator().measure(NOW)).find(
      (entry) => entry.field === "embeddings",
    ),
  ).toMatchObject({
    value: "9007199259740994",
    passed: false,
    evidence_count: 2,
    window_start: "2026-11-01T00:00:00.000Z",
  });
  expect(
    (await evaluator().measure(new Date("2026-12-01T00:00:00Z"))).find(
      (entry) => entry.field === "embeddings",
    ),
  ).toMatchObject({
    value: 0,
    evidence: "measured",
    evidence_count: 0,
    passed: true,
  });
});

it("counts embedding spend recorded within the measurement millisecond", async () => {
  const runId = await seed(new Date(NOW.getTime() - 60000));
  await migrator.query(
    `insert into embedding_usage (at,provider,model,tokens,cost_micro_usd,purpose,tokens_estimated,duration_ms,run_id)
     values ($1::timestamptz + interval '500 microseconds','openai','sample',1,17,'document',false,1,$2)`,
    [NOW, runId],
  );

  const observation = (await evaluator().measure(NOW)).find(
    (entry) => entry.field === "embeddings",
  );

  expect(observation).toMatchObject({
    value: 17,
    evidence_count: 1,
    window_end: NOW.toISOString(),
  });
});

it("viewer cannot measure budgets through the service", async () => {
  const viewer = await person(["viewer"]);
  const lock = await migrator.connect();
  try {
    await lock.query("begin");
    await lock.query("lock run in access exclusive mode");
    await expect(evaluator().check(viewer)).rejects.toMatchObject({
      code: "forbidden",
      field: "permission",
      value: "read",
      rule: "ops/read",
      suggestion: stringMatcher,
    });
    expect(
      (
        await pool.query(
          "select decision,status from audit_event where request_id=$1",
          [viewer.requestId],
        )
      ).rows,
    ).toEqual([{ decision: "deny", status: "forbidden" }]);
  } finally {
    await lock.query("rollback");
    lock.release();
  }
});

it("query p95 interpolates successful result durations in the half open window", async () => {
  await seed(new Date(NOW.getTime() - 60000));
  await query(new Date(NOW.getTime() - 86400000), 1);
  await query(new Date(NOW.getTime() - 1), 10);
  await query(NOW, 99999);
  await query(new Date(NOW.getTime() - 86400001), 99999);
  await query(new Date(NOW.getTime() - 1), 99999, "decided");
  await query(new Date(NOW.getTime() - 1), 99999, "unavailable");
  await query(new Date(NOW.getTime() - 1), 99999, "ok", "other");
  expect(
    (await evaluator().measure(NOW)).find((entry) => entry.field === "queries"),
  ).toMatchObject({
    value: 9.55,
    evidence_count: 2,
    evidence: "measured",
    passed: true,
    window_start: "2026-10-31T00:30:00.000Z",
    window_end: NOW.toISOString(),
  });
});

it("RSS uses ten completed matching runs and never buffer memory", async () => {
  await seed(new Date(NOW.getTime() - 8 * 86400000), { rss: "9000000000" });
  await seed(new Date(NOW.getTime() - 20000), { rss: "9000000000" });
  for (let index = 0; index < 10; index++)
    await seed(new Date(NOW.getTime() - 10000 + index), { rss: "12" });
  await seed(new Date(NOW.getTime() - 1), {
    trigger: "bench",
    rss: "9000000000",
  });
  await seed(new Date(NOW.getTime() - 1), {
    name: "unselected",
    rss: "9000000000",
  });
  await seed(new Date(NOW.getTime() - 1), {
    status: "running",
    rss: "9000000000",
  });
  const selected: Budgets = {
    entries: [
      {
        name: "memory",
        measure: "step_peak_rss_bytes",
        maximum: 12,
        selector: "build",
      },
    ],
  };
  expect(
    (await evaluator(selected).measure(NOW)).find(
      (entry) => entry.field === "memory",
    ),
  ).toMatchObject({ value: 12, evidence_count: 10, passed: true });
  await migrator.query(
    "update run_step set peak_rss_bytes=null where run_id=any($1::uuid[])",
    [runs],
  );
  expect(
    (await evaluator(selected).measure(NOW)).find(
      (entry) => entry.field === "memory",
    ),
  ).toMatchObject({ value: null, evidence: "missing", passed: false });
  const report = await evaluator({
    entries: Array.from({ length: 100 }, (_, index) => ({
      name: `limit_${String(index)}`,
      measure: "step_peak_rss_bytes",
      maximum: 12,
      selector: "*",
    })),
  }).check(reader);
  expect(report.items).toHaveLength(100);
  expect(report.checks).toHaveLength(101);
  expect(JSON.stringify(report)).not.toContain("PRIVATE");
  expect(
    report.items.every((item) =>
      Object.values(item.values).every(
        (value) => value === null || typeof value !== "object",
      ),
    ),
  ).toBe(true);
});

it("loads only bounded schema valid reviewed budget files", () => {
  const directory = resolve("../../.metrics_book/state");
  mkdirSync(directory, { recursive: true });
  const root = mkdtempSync(`${directory}/ops-budgets-`);
  mkdirSync(`${root}/perf`);
  const write = (text: string) => {
    writeFileSync(`${root}/perf/budgets.yml`, text);
  };
  const entry =
    "{name: memory, measure: step_peak_rss_bytes, maximum: 0, selector: '*'}";
  try {
    expect(loadOpsBudgets(root)).toEqual({ entries: [] });
    write(`format: 1\nbudgets: [${entry}]`);
    expect(loadOpsBudgets(root).entries).toEqual([
      {
        name: "memory",
        measure: "step_peak_rss_bytes",
        maximum: 0,
        selector: "*",
      },
    ]);
    write(
      `format: 1\nbudgets: [${entry.replace("maximum: 0", "maximum: 9007199254740991")}]`,
    );
    expect(loadOpsBudgets(root).entries[0]?.maximum).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    for (const text of [
      `format: 1\nbudgets: [${entry.replace("maximum: 0", "maximum: 9007199254740992")}]`,
      "format: 1\nbudgets: []\nbudgets: []",
      "format: 1\nbudgets: []\nunknown: 1",
      `format: 1\nbudgets: [${entry}, ${entry}]`,
      `format: 1\nbudgets: [${entry.replace("maximum: 0", "maximum: true")}]`,
      `format: 1\nbudgets: [${entry.replace("maximum: 0", "maximum: -1")}]`,
      `format: 1\nbudgets: [${entry.replace("maximum: 0", "maximum: 1e300")}]`,
      `format: 1\nbudgets: [${entry.replace("step_peak_rss_bytes", "unknown")}]`,
      "format: 1\nbudgets: [{name: query, measure: query_p95_ms, maximum: 1}]",
      "format: 1\nbudgets: [{name: transform, measure: transform_wall_ms, maximum: 1, selector: build}]",
      `format: 1\nbudgets: [${Array.from({ length: 101 }, (_, index) => entry.replace("name: memory", `name: memory_${String(index)}`)).join(",")}]`,
      "format: 1\nbudgets: []\n#" + "x".repeat(256 * 1024),
      "format: 1\nbudgets: !unknown []",
      "format: 1\nbudgets: [*missing]",
      "format: 1\nbudgets: &entries [*entries]",
    ]) {
      write(text);
      expect(() => loadOpsBudgets(root)).toThrow(/perf\/budgets.yml/);
    }
    rmSync(`${root}/perf/budgets.yml`);
    writeFileSync(`${root}/reviewed.yml`, "format: 1\nbudgets: []");
    symlinkSync(`${root}/reviewed.yml`, `${root}/perf/budgets.yml`);
    expect(() => loadOpsBudgets(root)).toThrow(
      /perf\/budgets.yml: must be a regular file/,
    );
    rmSync(`${root}/perf/budgets.yml`);
    mkdirSync(`${root}/perf/budgets.yml`);
    expect(() => loadOpsBudgets(root)).toThrow(
      /perf\/budgets.yml: must be a regular file/,
    );
    rmSync(`${root}/perf`, { recursive: true });
    mkdirSync(`${root}/redirected`);
    writeFileSync(`${root}/redirected/budgets.yml`, "format: 1\nbudgets: []");
    symlinkSync(`${root}/redirected`, `${root}/perf`, "dir");
    expect(() => loadOpsBudgets(root)).toThrow(
      /perf\/budgets.yml: must remain inside the project/,
    );
  } finally {
    rmSync(root, { recursive: true });
  }
});
