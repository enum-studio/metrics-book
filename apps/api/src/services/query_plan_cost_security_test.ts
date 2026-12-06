import { randomUUID } from "node:crypto";
import { Session } from "node:inspector/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { expectLinearCost } from "../../test/linear-cost.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { BASE, build, from, pool, signIn } from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";
import { createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createQueryResultStore } from "./query-results-store.js";
import {
  createQueryService,
  provablyUnrelated,
  warningPlan,
  WARNING_PLAN_MAX_CHARS,
} from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";

const CAP = WARNING_PLAN_MAX_CHARS;
it("preserves named measures with comments and OR fields outside literals", () => {
  const plan = warningPlan(
    "explore { measures { total_gross_profit_excl_vat // note\n } filters { (a.b == 'or fake.field' or c.d == 'web') and e.f != 'x' } }",
  );
  expect(plan.measures).toEqual(["total_gross_profit_excl_vat"]);
  expect([...plan.filters]).toEqual(["a.b", "c.d", "e.f"]);
  expect(plan.unchecked).toBeDefined();
});
const shapes = [
  ["balanced brackets", (n: number) => "(".repeat(n / 2) + ")".repeat(n / 2)],
  ["unbalanced brackets", (n: number) => "(".repeat(n)],
  ["open comments", (n: number) => "/* ".repeat(Math.ceil(n / 3)).slice(0, n)],
  ["open quote", (n: number) => "'" + "x".repeat(n - 1)],
  ["or chain", (n: number) => "or ".repeat(Math.ceil(n / 3)).slice(0, n)],
  ["open braces", (n: number) => "{".repeat(n)],
  [
    "qualified fields",
    (n: number) => "a.b ".repeat(Math.ceil(n / 4)).slice(0, n),
  ],
  ["commas", (n: number) => ",".repeat(n)],
] as const;

for (const size of [CAP, 1024 * 1024])
  it.each(shapes)(
    "bounds %s at " + String(size) + " characters",
    (_name, shape) => {
      const prefix = "explore { filters { ";
      const aql = (prefix + shape(size - prefix.length - 4) + " } }").padEnd(
        size,
        " ",
      );
      const small = (
        prefix +
        shape(size / 4 - prefix.length - 4) +
        " } }"
      ).padEnd(size / 4, " ");
      const plan = warningPlan(aql);
      expect(aql).toHaveLength(size);
      expectLinearCost(
        () => warningPlan(small),
        () => warningPlan(aql),
        4,
      );
      if (size > CAP) expect(plan.unchecked).toContain("too long");
      else expect(plan.unchecked ?? "").not.toContain("too long");
    },
  );

const built = build([]);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
let fixture: AnfraFixture;
let queries: ReturnType<typeof createQueryService>;
let app: ReturnType<typeof createApp>;
let cookie: string;
let root: string | undefined;
const inspector = new Session();
beforeAll(async () => {
  // V8 retains block counters only when coverage starts before code warms up.
  inspector.connect();
  await inspector.post("Profiler.enable");
  await inspector.post("Profiler.startPreciseCoverage", {
    callCount: true,
    detailed: true,
  });
  fixture = await warmAnfraFixture();
  root = mkdtempSync(resolve("../../.metrics_book/state/plan-cost-"));
  writeProjectCatalog(root, {
    datasets: [
      {
        name: "ecommerce_profit",
        tags: ["domain:profit"],
        template: "ecommerce@1",
      },
    ],
  });
  queries = createQueryService({
    pool,
    results: createQueryResultStore(pool),
    catalog: loadDatasetCatalog(root),
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    engine: fixture.engine,
    publicBaseUrl: new URL(BASE),
  });
  cookie = await signIn(built, ["admin"]);
  app = createApp({ pool, auth: built.auth, logger, gitSha: "test", queries });
});
afterAll(async () => {
  fixture.close();
  await auditPool.end();
  if (root) rmSync(root, { recursive: true, force: true });
  await inspector.post("Profiler.stopPreciseCoverage");
  inspector.disconnect();
});

it("answers a 40 KB invalid query with 400", async () => {
  const request = async (size: number) => {
    const response = await from(app, "/api/v1/query", {
      method: "POST",
      headers: {
        cookie,
        origin: BASE,
        "content-type": "application/json",
        "x-request-id": randomUUID(),
      },
      body: JSON.stringify({
        dataset: "ecommerce_profit",
        aql: `explore { measures { total_gross_profit_excl_vat } filters { ${"(".repeat(Math.max(1, size / 2))}${")".repeat(Math.max(1, size / 2))} } }`,
      }),
    });
    await response.arrayBuffer();
    expect(response.status).toBe(400);
  };
  // Subtract route/auth overhead so quadratic validation cannot hide behind it.
  // The overhead is several times the 10 KB marginal cost, so the samples must
  // see the same machine: sizes alternate request by request in a rotating
  // order, so load slows every size alike, and each size's median ignores a GC
  // pause or a stall in a single request. All request work runs on this
  // thread; its CPU time leaves out GC helper threads and other processes.
  const sizes = [0, 10_000, 40_000];
  const cost = async (size: number) => {
    const started = process.threadCpuUsage();
    await request(size);
    const used = process.threadCpuUsage(started);
    return used.user + used.system;
  };
  for (const size of sizes) await request(size);
  const samples = new Map(sizes.map((size) => [size, [] as number[]]));
  for (let round = 0; round < 60; round++)
    for (let index = 0; index < sizes.length; index++) {
      const size = sizes[(round + index) % sizes.length] ?? 0;
      samples.get(size)?.push(await cost(size));
    }
  const median = (size: number) => {
    const sorted = (samples.get(size) ?? []).toSorted((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };
  const c0 = median(0),
    c10 = median(10_000),
    c40 = median(40_000);
  expect(c10 - c0).toBeGreaterThan(0);
  expect((c40 - c0) / (c10 - c0)).toBeLessThan(8);

  // Count every API source block so quadratic work outside the warning scanner
  // also fails independently of CPU noise and database waits.
  const work = async (size: number) => {
    await inspector.post("Profiler.takePreciseCoverage");
    await request(size);
    const coverage = await inspector.post("Profiler.takePreciseCoverage");
    const functions = coverage.result
      .filter((script) => script.url.includes("/apps/api/src/"))
      .flatMap((script) => script.functions);
    const scanner = functions.filter(
      (fn) =>
        fn.functionName === "scanWarningText" &&
        fn.ranges.some((range) => range.count > 0),
    );
    expect(scanner).toHaveLength(1);
    expect(scanner[0]?.isBlockCoverage).toBe(true);
    return functions
      .flatMap((fn) => fn.ranges)
      .reduce((count, range) => count + range.count, 0);
  };
  const w0 = await work(0),
    w10 = await work(10_000),
    w40 = await work(40_000);
  expect(w10 - w0).toBeGreaterThan(0);
  expect((w40 - w0) / (w10 - w0)).toBeLessThan(8);
  // All responses above are awaited. CPU and block-growth assertions, rather
  // than elapsed time for 186 real requests, decide whether validation is bounded.
}, 300_000);

it("bounds nested calls containing distinct fields", () => {
  const nested = (size: number) =>
    "explore { filters { " +
    Array.from({ length: size }, (_, i) => `a${i.toString(36)}.b(`).join("") +
    "null" +
    ")".repeat(size) +
    " } }";
  const small = nested(1950);
  const large = nested(7800);
  expectLinearCost(
    () => warningPlan(small),
    () => warningPlan(large),
    large.length / small.length,
  );
});

it("bounds the unrelated breakdown check however often a measure repeats", () => {
  const field = (
    model: string,
    name: string,
    role: "dimension" | "measure",
  ) => ({
    fqn: `${model}.${name}`,
    name,
    role,
    type: role === "measure" ? "number" : "text",
    hidden: false,
    ...(role === "measure"
      ? { definition: `sum(${model}.${name}_value)` }
      : {}),
  });
  const metric = (name: string, definition: string) => ({
    fqn: name,
    name,
    role: "metric" as const,
    type: "number",
    hidden: false,
    definition,
  });
  // Ratios of ratios: each copy of `top` walks the whole tree unless repeats share one walk.
  const definition = {
    kind: "dataset" as const,
    fqn: "sales",
    name: "sales",
    models: [
      {
        fqn: "orders",
        name: "orders",
        fields: [
          field("orders", "amount", "measure"),
          field("orders", "cost", "measure"),
          field("orders", "amount_value", "dimension"),
          field("orders", "cost_value", "dimension"),
        ],
      },
      {
        fqn: "returns",
        name: "returns",
        fields: [field("returns", "reason", "dimension")],
      },
      {
        fqn: "dates",
        name: "dates",
        fields: [field("dates", "day", "dimension")],
      },
    ],
    metrics: [
      metric("a", "orders.amount / orders.cost"),
      metric("b", "a / (orders.cost + orders.amount)"),
      metric("top", "(a + b) / (b - a)"),
    ],
  };
  const check = (copies: number) => () =>
    provablyUnrelated(
      definition,
      [],
      new Map(),
      Array.from({ length: copies }, () => "top"),
      ["returns.reason", "dates.day"],
    );
  // No model joins returns and dates, so every call walks to the refusal.
  expect(check(1)()).toBe(true);
  // A hundred times the copies costs far less than a hundred walks: each
  // distinct metric is walked once, and only listing the names grows.
  expectLinearCost(check(20), check(2_000), 10);
});
