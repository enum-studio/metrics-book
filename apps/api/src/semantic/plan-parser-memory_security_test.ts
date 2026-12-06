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

it("parses compiled plans without a background compile outgrowing the api's memory", () => {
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
});

// The plan wall reads every plan up to PLAN_MAX_BYTES (256 KiB), not only
// masked ones (security review L3, 6 December 2026). The parser's
// WebAssembly memory grows with the first parses of such a plan and then
// holds: on Node 24 it settled 130 to 210 MiB over the process's start, and
// the JS heap stayed flat. Forty more parses must add nothing lasting, and
// no background compile may follow them.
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
for (let i = 0; i < 40; i++)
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

it("reads a plan of the wall's largest size without growing the api's memory", () => {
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
});
