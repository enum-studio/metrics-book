import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, afterEach, expect, it } from "vitest";
import { superuserUrl } from "../../test/database.js";
import { targetWaits } from "./target-waits.js";

// The person is told what the runner will do: test_records_refresh.py runs the
// same cases against the worker's own question.

// Writes the runs, and then asks as the api's own role.
const owner = new pg.Pool({ connectionString: superuserUrl() });
let db: pg.PoolClient;

/** A step as [name, kind, status, detail]. */
type Step = [string, string, string, object?];
const LOADING: Step = ["load_started", "ops", "passed"];
const BUILDING: Step = ["dbt select", "dbt_build", "passed", { building: [] }];
const built = (status: string, detail: object = {}): Step => [
  "dbt build",
  "dbt_build",
  status,
  detail,
];
const PUBLISHED: Step = ["publish", "publish", "passed"];
const RECORDS: Step = ["records", "dlt_pipeline", "passed"];
const READING: Step = ["records_load_started", "ops", "passed"];
const NOTES: Step = [
  "records_read",
  "dlt_pipeline",
  "passed",
  { record_versions: { note: 1 } },
];
const GOOD = [LOADING, BUILDING, built("passed"), PUBLISHED];
const FAILED = [LOADING, BUILDING, built("failed")];

async function run(job: string, status: string, steps: Step[]) {
  const id = randomUUID();
  await db.query(
    `insert into run(id,job,trigger,git_sha,status,scale)
      values ($1,$2,$3,$4,$5,$6)`,
    [
      id,
      job,
      job === "bench" ? "bench" : "manual",
      "a".repeat(40),
      status,
      job === "bench" ? 0.05 : null,
    ],
  );
  for (const [name, kind, state, detail] of steps)
    await db.query(
      `insert into run_step(run_id,name,kind,status,started_at,wall_ms,detail)
        values ($1,$2,$3,$4,clock_timestamp(),0,$5)`,
      [id, name, kind, state, detail ?? {}],
    );
}

/** As the api's own role, which only reads these tables. */
async function waits(type = "budget") {
  await db.query("set local role api_rw");
  const answer = await targetWaits(db, type);
  await db.query("reset role");
  return answer;
}

// One snapshot, and nothing of it is kept: other files record runs meanwhile.
beforeEach(async () => {
  db = await owner.connect();
  await db.query("begin isolation level repeatable read");
  await db.query(
    "delete from run_step where kind in ('publish','rollback','dbt_build') or name in ('load_started','records_load_started')",
  );
  await run("chain", "passed", GOOD);
});
afterEach(async () => {
  await db.query("rollback");
  db.release();
});
afterAll(() => owner.end());

it("does not wait after a good chain", async () => {
  expect(await waits()).toBe(false);
});

it.each([
  ["a chain that failed a test", "chain", FAILED],
  ["a chain that died in its build", "chain", [LOADING, BUILDING]],
  ["a chain that failed in its load", "chain", [LOADING]],
  [
    "a chain that failed in its publish",
    "chain",
    [LOADING, BUILDING, built("passed"), ["publish", "publish", "failed"]],
  ],
  [
    "a chain that recorded only an earlier run's switch",
    "chain",
    [
      LOADING,
      BUILDING,
      built("passed"),
      ["reconcile_publish", "publish", "passed"],
      ["publish", "publish", "failed"],
    ],
  ],
  ["a transform that failed a test", "transform", [BUILDING, built("failed")]],
] satisfies [string, string, Step[]][])(
  "waits after %s, until a whole build is served",
  async (_, job, steps) => {
    await run(job, "failed", steps);
    expect(await waits()).toBe(true);
    const part = built("passed", { selection: { select: "fct_orders" } });
    await run("chain", "passed", [BUILDING, part, PUBLISHED]);
    expect(await waits()).toBe(true);
    await run("chain", "passed", GOOD);
    expect(await waits()).toBe(false);
  },
);

it.each([
  [
    "a run refused before it built",
    "chain",
    "failed",
    [["dbt select", "dbt_build", "passed"]],
  ],
  ["a benchmark that failed", "bench", "failed", FAILED],
  ["a chain that failed after it was served", "chain", "failed", GOOD],
  ["a chain still going", "chain", "running", [LOADING, BUILDING]],
] satisfies [string, string, string, Step[]][])(
  "does not wait after %s",
  async (_, job, status, steps) => {
    await run(job, status, steps);
    expect(await waits()).toBe(false);
  },
);

it("waits after a load of its own, which nothing has tested", async () => {
  await run("load", "passed", [LOADING]);
  expect(await waits()).toBe(true);
});

it("does not wait after a chain that built a selection and was served", async () => {
  const part = built("passed", { selection: { select: "fct_orders" } });
  await run("chain", "passed", [LOADING, BUILDING, part, PUBLISHED]);
  expect(await waits()).toBe(false);
});

it("waits for its own type's run when that stopped while it loaded", async () => {
  await run("records_refresh", "failed", [READING, NOTES]);
  expect(await waits("note")).toBe(true);
});

it("waits for another type's failed run, not for its own", async () => {
  const failed = [READING, NOTES, RECORDS, BUILDING, built("failed")];
  await run("records_refresh", "failed", failed);
  expect(await waits("budget")).toBe(true);
  expect(await waits("note")).toBe(false);
  const part = built("passed", { selection: { select: "n+" } });
  await run("records_refresh", "passed", [NOTES, BUILDING, part, PUBLISHED]);
  expect(await waits("budget")).toBe(false);
});

it("waits while a rollback is served", async () => {
  await run("rollback", "passed", [["rollback", "rollback", "passed"]]);
  expect(await waits()).toBe(true);
});
