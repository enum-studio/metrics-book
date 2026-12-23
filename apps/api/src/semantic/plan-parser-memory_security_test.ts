import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

// Every query on a catalog with policy tags parses its compiled plan with
// libpg-query's WebAssembly build, through planNames and prePass. V8's
// dynamic tier-up then recompiles the parser's hottest function with
// TurboFan on background threads, and that one compile peaked at 0.6 to 1 GiB
// of native memory a second after a few dozen parses: the api's 512 MiB
// container was OOM-killed after its first masked queries. The parser must
// stay on its baseline tier, so the process stays near its resting size.
// Each probe runs in spawnSync, which blocks the event loop: Vitest's own
// timeout cannot stop it, only flag it after it returns. The probe's spawn
// timeout is the hang guard, so each case waits as long as its guard. The
// probes' parses are the measurement, slower in proportion on a loaded host.
const PROBE_WAIT = 10_000;

const PLAN = [
  "-- Explore for cells",
  "-- Dimensions:",
  "--   dim_customers_base__customers.customer_id",
  "--   dim_customers_base__customers.customer_email",
  "SELECT",
  '  "dim_customers_base__customers"."customer_id" AS "id",',
  '  "dim_customers_base__customers"."customer_email" AS "email"',
  "FROM",
  '  marts.dim_customers_base__customers "dim_customers_base__customers"',
  "GROUP BY",
  "  1,",
  "  2",
  "ORDER BY",
  "  1 ASC",
].join("\n");

// A child process of its own, so no other test's memory or compiled code is
// measured. It parses the plan as a masked query does, then samples its own
// resident size while the background compilers would run.
const PROBE = `
import { planNames } from "./src/semantic/masked-plan.ts";
import { prePass } from "./src/semantic/row-plan.ts";
const plan = ${JSON.stringify(PLAN)};
for (let i = 0; i < 300; i++) {
  await planNames(plan);
  await prePass(plan, false);
}
const settled = process.memoryUsage().rss;
let peak = settled;
for (let i = 0; i < 30; i++) {
  await new Promise((done) => setTimeout(done, 100));
  peak = Math.max(peak, process.memoryUsage().rss);
}
process.stdout.write(JSON.stringify({ settled, peak }));
`;

it(
  "parses compiled plans without a background compile outgrowing the api's memory",
  { timeout: PROBE_WAIT + 60_000 },
  () => {
    const probe = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", PROBE],
      {
        cwd: resolve(import.meta.dirname, "../.."),
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(probe.stderr).toBe("");
    expect(probe.status).toBe(0);
    const { settled, peak } = z
      .object({ settled: z.number(), peak: z.number() })
      .parse(JSON.parse(probe.stdout));
    const MiB = 1024 * 1024;
    // Measured on Node 24.22: the TurboFan compile added 500 to 950 MiB; on
    // the baseline tier the process grew by under 5 MiB.
    expect(Math.round((peak - settled) / MiB)).toBeLessThan(64);
  },
);

// The plan wall reads every plan up to PLAN_MAX_BYTES (256 KiB), not only
// masked ones (security review L3, 6 December 2026). The parser's
// WebAssembly memory grows with the first parses of such a plan and then
// holds: on Node 24 it settled 160 to 225 MiB over the process's start, and
// the JS heap stayed flat. The last step of that growth, 20 to 40 MiB, came
// anywhere in the first 120 parses, so the probe warms up for that many.
// Forty more parses must add nothing lasting, and no background compile may
// follow them.
const WIDE_PROBE = `
import { PLAN_MAX_BYTES, planFunctionOffList } from "./src/semantic/masked-plan.ts";
const columns = [];
let plan = "";
for (let i = 0; ; i++) {
  columns.push("sum(coalesce(lower(a), 'x') = 'paid search')::int as s_" + i);
  const next = "select " + columns.join(", ") + " from marts.t";
  if (Buffer.byteLength(next) > PLAN_MAX_BYTES) break;
  plan = next;
}
const start = process.memoryUsage().rss;
for (let i = 0; i < 120; i++)
  if ((await planFunctionOffList(plan)) !== undefined) throw new Error("refused");
gc();
const warm = process.memoryUsage().rss;
for (let i = 0; i < 40; i++) await planFunctionOffList(plan);
gc();
const settled = process.memoryUsage().rss;
let peak = settled;
for (let i = 0; i < 30; i++) {
  await new Promise((done) => setTimeout(done, 100));
  peak = Math.max(peak, process.memoryUsage().rss);
}
process.stdout.write(
  JSON.stringify({ bytes: Buffer.byteLength(plan), start, warm, settled, peak }),
);
`;

it(
  "reads a plan of the wall's largest size without growing the api's memory",
  { timeout: PROBE_WAIT + 120_000 },
  () => {
    const probe = spawnSync(
      process.execPath,
      [
        "--expose-gc",
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        WIDE_PROBE,
      ],
      {
        cwd: resolve(import.meta.dirname, "../.."),
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    expect(probe.stderr).toBe("");
    expect(probe.status).toBe(0);
    const { bytes, start, warm, settled, peak } = z
      .object({
        bytes: z.number(),
        start: z.number(),
        warm: z.number(),
        settled: z.number(),
        peak: z.number(),
      })
      .parse(JSON.parse(probe.stdout));
    const MiB = 1024 * 1024;
    expect(bytes).toBeGreaterThan(250 * 1024);
    // The parser's own memory is bounded well inside the api's 512 MiB.
    expect(Math.round((warm - start) / MiB)).toBeLessThan(320);
    // Forty more parses add nothing lasting, and no background compile.
    expect(Math.round((settled - warm) / MiB)).toBeLessThan(32);
    expect(Math.round((peak - settled) / MiB)).toBeLessThan(64);
  },
);

// Every checker shares one parse of a plan through plan-syntax.ts, which
// keeps the trees of recent plans, counted by their nodes. Filled far past
// its budget with dense plans of several shapes, it must hold its budget,
// and its trees a bounded part of the api's 512 MiB heap. A plan too large
// to keep must leave nothing behind, however many distinct ones arrive
// (security review H1, 11 December 2026).
const KEPT_PROBE = `
import { forgetPlanSyntax, planTree, planSyntaxKept, PLAN_SYNTAX_BUDGET_BYTES } from "./src/semantic/plan-syntax.ts";
import { planFunctionOffList, planNames } from "./src/semantic/masked-plan.ts";
import { prePass } from "./src/semantic/row-plan.ts";
const fill = (part, join, tail, size) => {
  const parts = [];
  let bytes = Buffer.byteLength(tail);
  for (let i = 0; ; i++) {
    const next = Buffer.byteLength(part(i)) + (i > 0 ? join.length : 0);
    if (bytes + next > size) break;
    bytes += next;
    parts.push(part(i));
  }
  return parts.join(join) + tail;
};
const q = String.fromCharCode(39);
const shapes = [
  (seed) => "select " + fill((i) => "sum(coalesce(lower(t.c_" + i + "), " + q + "x" + q + ") = " + q + "v" + seed + q + ")::int as s_" + i, ", ", " from marts.t t", 110000),
  (seed) => "select a from t where a in (" + fill((i) => String(i + seed), ",", ")", 110000),
  (seed) => "select a from t where " + fill((i) => "a=" + (i + seed), " or ", "", 110000),
  (seed) => "select " + fill(() => "a", ",", " from t" + seed, 110000),
];
await planTree("select 1");
for (let seed = 0; seed < 16; seed++) {
  const plan = shapes[seed % shapes.length](seed);
  await planNames(plan);
  await prePass(plan, false);
}
gc();
const kept = planSyntaxKept();
const holding = process.memoryUsage().heapUsed;
// What the kept plans hold: the heap with them, less the heap without.
forgetPlanSyntax();
gc();
const heap = holding - process.memoryUsage().heapUsed;
// Plans past what the cache keeps, each distinct, through the function wall.
const big = "select a from t where a in (" + Array.from({ length: 26000 }, (_, i) => String(i)).join(",");
await planFunctionOffList(big + ", -1)");
gc();
const before = process.memoryUsage().heapUsed;
for (let i = 0; i < 300; i++) await planFunctionOffList(big + ", " + (i + 100000) + ")");
gc();
process.stdout.write(JSON.stringify({
  plans: kept.plans,
  bytes: kept.bytes,
  budget: PLAN_SYNTAX_BUDGET_BYTES,
  heap,
  bigBytes: Buffer.byteLength(big),
  unkept: process.memoryUsage().heapUsed - before,
  after: planSyntaxKept().plans,
}));
`;

it(
  "keeps parsed plans within its budget and a bounded share of the heap",
  { timeout: PROBE_WAIT + 300_000 },
  () => {
    const probe = spawnSync(
      process.execPath,
      [
        "--expose-gc",
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        KEPT_PROBE,
      ],
      {
        cwd: resolve(import.meta.dirname, "../.."),
        encoding: "utf8",
        // A guard against a hung probe, not a speed bound: it takes about 30 s
        // on a quiet machine and four times that on a loaded test host.
        timeout: 300_000,
      },
    );
    expect(probe.stderr).toBe("");
    expect(probe.status).toBe(0);
    const { plans, bytes, budget, heap, bigBytes, unkept, after } = z
      .object({
        plans: z.number(),
        bytes: z.number(),
        budget: z.number(),
        heap: z.number(),
        bigBytes: z.number(),
        unkept: z.number(),
        after: z.number(),
      })
      .parse(JSON.parse(probe.stdout));
    const MiB = 1024 * 1024;
    expect(plans).toBeGreaterThan(0);
    expect(plans).toBeLessThan(16);
    expect(bytes).toBeLessThanOrEqual(budget);
    // A kept plan is counted at more than its heap: 13 MiB counted held 9 MiB
    // on Node 24, so the kept plans hold less than their budget.
    expect(heap).toBeLessThan(budget);
    // 300 distinct plans of 145 kB, none kept, leave under 8 MiB behind:
    // keeping their text alone would hold over 40 MiB.
    expect(bigBytes).toBeGreaterThan(120_000);
    expect(after).toBe(0);
    expect(Math.round(unkept / MiB)).toBeLessThan(8);
  },
);
