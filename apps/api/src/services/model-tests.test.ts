import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  every,
  publishScope,
  recordTestRun,
  seedModelTests,
  TEST_ID_KEY,
  type ModelTestsSeed,
} from "../../test/model-tests-fixture.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  createModelTestsService,
  FOLD,
  FOLD_ANY,
  opaqueTestId,
} from "./model-tests.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const requests: string[] = [];
let fixture: Fixture;
let seed: ModelTestsSeed;

function requestId() {
  const id = randomUUID();
  requests.push(id);
  return id;
}

const read = (name: string, history = 10) =>
  createModelTestsService({
    pool: fixture.pool,
    catalog: fixture.datasetCatalog,
    authorizer,
    audit,
    gitSha: fixture.gitSha,
    publicDemo: false,
    testIdKey: TEST_ID_KEY,
  })(person(["admin"]), name, history, requestId());

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  seed = await seedModelTests(fixture);
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where request_id = any($1::uuid[])",
    [requests],
  );
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

/** Four builds, a bench run, and the 13:04 build served. */
async function builds() {
  const { test } = seed;
  const oldest = await recordTestRun(fixture, seed, {
    at: "2100-01-01T12:00:00.000Z",
    results: every(seed, "pass"),
  });
  const served = await recordTestRun(fixture, seed, {
    at: "2100-01-01T13:04:02.000Z",
    results: every(seed, "pass"),
    published: "2100-01-01T13:05:40.000Z",
  });
  await publishScope(fixture, seed, [fixture.sales, fixture.eu]);
  const failing = await recordTestRun(fixture, seed, {
    at: "2100-01-01T13:33:50.000Z",
    results: [
      ...every(seed, "pass").filter(([id]) => id !== test.customers),
      [test.customers, "fail", 12, "Got 12 results"],
    ],
  });
  const latest = await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:03:11.000Z",
    results: [
      ...every(seed, "pass").filter(
        ([id]) => ![test.customers, test.status, test.idUnique].includes(id),
      ),
      [
        test.customers,
        "fail",
        37,
        "Got 37 results, configured to fail if != 0",
      ],
      [test.status, "warn", 2, "Got 2 results, configured to warn if != 0"],
      [test.idUnique, "error", null, "Database Error"],
    ],
  });
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:00:00.000Z",
    results: every(seed, "fail"),
    bench: true,
  });
  return { oldest, served, failing, latest };
}

it("orders model-level tests first, then by column, name and id", async () => {
  const { test } = seed;
  // The model's test scope, so dbt's ids and the arguments are shown, with
  // no build at all.
  await publishScope(fixture, seed, [fixture.sales, fixture.eu]);
  const answer = await read(seed.model);
  expect(answer.details).toBe("full");
  expect(answer.tests.map((each) => each.id)).toEqual([
    // A singular test stays at status: its SQL is not in the catalog.
    opaqueTestId(TEST_ID_KEY, test.singular),
    // So does a package test whose macro is not reviewed.
    opaqueTestId(TEST_ID_KEY, test.compare),
    opaqueTestId(TEST_ID_KEY, test.expression),
    test.cost,
    test.customers,
    test.finDim,
    // A PII column keeps dbt's id back too.
    opaqueTestId(TEST_ID_KEY, test.email),
    test.idNotNull,
    test.idUnique,
    test.status,
  ]);
  expect(answer.tests[2]).toEqual({
    id: opaqueTestId(TEST_ID_KEY, test.expression),
    column: null,
    name: "expression_is_true",
    namespace: "dbt_utils",
    kind: "generic",
    severity: "error",
    target: null,
    arguments: null,
    description: null,
    code: null,
    latest: null,
    served: null,
    history: [],
  });
  expect(answer.tests[4]).toMatchObject({
    column: "customer_id",
    name: "relationships",
    target: { model: seed.customers, column: "customer_id" },
    arguments: { to: seed.customers, field: "customer_id" },
  });
});

it("links a relationships target only when the runner resolved it through the manifest", async () => {
  await publishScope(fixture, seed, [fixture.sales, fixture.eu]);
  // A literal `to`, or another package's ref() of the same name, reads
  // like the visible local model in the arguments, but the manifest did not
  // resolve it to that model, so the runner stored no target.
  await fixture.db.query(
    "update catalog_dbt_test set target_model = null, target_column = null where id = $1",
    [seed.test.customers],
  );
  const answer = await read(seed.model);
  const customers = answer.tests.find(
    (each) => each.id === seed.test.customers,
  );
  expect(customers).toMatchObject({
    name: "relationships",
    target: null,
    arguments: { to: seed.customers, field: "customer_id" },
  });
});

it("tells the latest build from the served one, with every count", async () => {
  const runs = await builds();
  const answer = await read(seed.model);
  expect(answer.details).toBe("full");
  expect(answer.latest_build).toEqual({
    run_id: runs.latest,
    finished_at: "2100-01-01T14:03:11.000Z",
    counts: { pass: 7, warn: 1, fail: 1, error: 1, skipped: 0 },
    report_url: null,
  });
  expect(answer.served_build).toEqual({
    run_id: runs.served,
    published_at: "2100-01-01T13:05:40.000Z",
    counts: { pass: 10, warn: 0, fail: 0, error: 0, skipped: 0 },
    report_url: null,
  });
  const customers = answer.tests.find(
    (each) => each.id === seed.test.customers,
  );
  expect(customers?.latest).toEqual({
    run_id: runs.latest,
    status: "fail",
    failures: 37,
    message: "Got 37 results, configured to fail if != 0",
    execution_ms: expect.any(Number) as number,
    recorded_at: "2100-01-01T14:03:11.000Z",
  });
  expect(customers?.served).toEqual({
    run_id: runs.served,
    status: "pass",
    failures: 0,
    message: null,
    execution_ms: expect.any(Number) as number,
    recorded_at: "2100-01-01T13:04:02.000Z",
  });
  // The bench run at 15:00 is newer than all of them and in none of them.
  expect(customers?.history).toEqual([
    {
      run_id: runs.latest,
      status: "fail",
      recorded_at: "2100-01-01T14:03:11.000Z",
    },
    {
      run_id: runs.failing,
      status: "fail",
      recorded_at: "2100-01-01T13:33:50.000Z",
    },
    {
      run_id: runs.served,
      status: "pass",
      recorded_at: "2100-01-01T13:04:02.000Z",
    },
    {
      run_id: runs.oldest,
      status: "pass",
      recorded_at: "2100-01-01T12:00:00.000Z",
    },
  ]);
  expect(
    answer.tests.find((each) => each.id === seed.test.idUnique)?.latest,
  ).toMatchObject({
    status: "error",
    failures: null,
    message: "Database Error",
  });
});

it("takes each test's latest result from the latest build, so a test it did not run has none", async () => {
  const runs = await builds();
  // A partial build ran one test of the model and passed it.
  const partial = await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:30:00.000Z",
    results: [[seed.test.idNotNull, "pass"]],
  });
  const answer = await read(seed.model);
  expect(answer.latest_build).toEqual({
    run_id: partial,
    finished_at: "2100-01-01T14:30:00.000Z",
    counts: { pass: 1, warn: 0, fail: 0, error: 0, skipped: 0 },
    report_url: null,
  });
  expect(
    answer.tests.find((each) => each.id === seed.test.idNotNull)?.latest,
  ).toMatchObject({ run_id: partial, status: "pass" });
  // The older failure is history, not the latest build's result.
  const customers = answer.tests.find(
    (each) => each.id === seed.test.customers,
  );
  expect(customers?.latest).toBeNull();
  expect(customers?.served?.run_id).toBe(runs.served);
  expect(customers?.history.map((entry) => entry.run_id)).toEqual([
    runs.latest,
    runs.failing,
    runs.served,
    runs.oldest,
  ]);
  expect(
    answer.tests.filter((each) => each.latest !== null).map((each) => each.id),
  ).toEqual([seed.test.idNotNull]);
});

it("limits history newest first and keeps latest and served at history=0", async () => {
  const runs = await builds();
  const two = await read(seed.model, 2);
  for (const test of two.tests)
    expect(test.history.map((entry) => entry.run_id)).toEqual([
      runs.latest,
      runs.failing,
    ]);
  const none = await read(seed.model, 0);
  for (const test of none.tests) {
    expect(test.history).toEqual([]);
    expect(test.latest?.run_id).toBe(runs.latest);
    expect(test.served?.run_id).toBe(runs.served);
  }
  expect(none.latest_build?.run_id).toBe(runs.latest);
  expect(none.served_build?.run_id).toBe(runs.served);
});

it("leaves bench runs out of every build, result and history", async () => {
  const bench = await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:00:00.000Z",
    results: every(seed, "fail"),
    bench: true,
  });
  const answer = await read(seed.model);
  expect(answer.latest_build).toBeNull();
  expect(JSON.stringify(answer)).not.toContain(bench);
  for (const test of answer.tests) {
    expect(test.latest).toBeNull();
    expect(test.history).toEqual([]);
  }
});

it("answers a model with tests but no results, and one with no tests", async () => {
  const withTests = await read(seed.model);
  expect(withTests.latest_build).toBeNull();
  expect(withTests.served_build).toBeNull();
  expect(withTests.tests).toHaveLength(10);
  for (const test of withTests.tests)
    expect(test).toMatchObject({ latest: null, served: null, history: [] });
  // The catalog stores a scope only for a tested model, but an answer
  // without tests holds nothing back, so it gives no reason.
  expect(await read(seed.customers)).toEqual({
    model: seed.customers,
    details: "status",
    details_reason: null,
    latest_build: null,
    served_build: null,
    tests: [],
  });
});

const zero = { pass: 0, warn: 0, fail: 0, error: 0, skipped: 0 };

it("keeps a served build that built the model and ran none of its tests, as the latest build too", async () => {
  const runs = await builds();
  const quiet = await recordTestRun(fixture, seed, {
    at: "2100-01-01T16:00:00.000Z",
    results: [],
    published: "2100-01-01T16:01:00.000Z",
  });
  const answer = await read(seed.model);
  expect(answer.latest_build).toEqual({
    run_id: quiet,
    finished_at: "2100-01-01T16:00:00.000Z",
    counts: zero,
    report_url: null,
  });
  expect(answer.served_build).toEqual({
    run_id: quiet,
    published_at: "2100-01-01T16:01:00.000Z",
    counts: zero,
    report_url: null,
  });
  for (const test of answer.tests) {
    expect(test.latest).toBeNull();
    expect(test.served).toBeNull();
  }
  // The older results are history.
  expect(
    answer.tests.find((each) => each.id === seed.test.customers)?.history[0]
      ?.run_id,
  ).toBe(runs.latest);
});

it("takes the latest build from the newest build of the model, even with no test results, so an older failure is history", async () => {
  const runs = await builds();
  const quiet = await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:45:00.000Z",
    results: [],
  });
  const answer = await read(seed.model);
  expect(answer.latest_build).toEqual({
    run_id: quiet,
    finished_at: "2100-01-01T14:45:00.000Z",
    counts: zero,
    report_url: null,
  });
  const customers = answer.tests.find(
    (each) => each.id === seed.test.customers,
  );
  expect(customers?.latest).toBeNull();
  expect(customers?.history[0]).toMatchObject({
    run_id: runs.latest,
    status: "fail",
  });
  expect(answer.served_build?.run_id).toBe(runs.served);
  expect(answer.tests.every((each) => each.latest === null)).toBe(true);
});

it("takes no run whose dbt_model step for the model failed or was skipped as its latest build", async () => {
  const runs = await builds();
  // dbt errored the model, then skipped it after an upstream failure: its
  // tests may have results, but neither run built it.
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:50:00.000Z",
    results: every(seed, "pass"),
    modelStatus: "failed",
  });
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:55:00.000Z",
    results: [],
    modelStatus: "skipped",
  });
  const answer = await read(seed.model);
  expect(answer.latest_build?.run_id).toBe(runs.latest);
});

it("keeps a known served build that did not build the model, with zero counts", async () => {
  const runs = await builds();
  // A later run published the marts without building this model.
  const other = await recordTestRun(fixture, seed, {
    at: "2100-01-01T16:00:00.000Z",
    results: [],
    published: "2100-01-01T16:01:00.000Z",
    built: false,
  });
  const answer = await read(seed.model);
  expect(answer.served_build).toEqual({
    run_id: other,
    published_at: "2100-01-01T16:01:00.000Z",
    counts: zero,
    report_url: null,
  });
  expect(answer.latest_build?.run_id).toBe(runs.latest);
  for (const test of answer.tests) expect(test.served).toBeNull();
});

it("takes the build time from the dbt build step, and no run without a step for the model", async () => {
  const runs = await builds();
  // Results without a build of the model are no build of it.
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:50:00.000Z",
    results: every(seed, "pass"),
    built: false,
  });
  const late = await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:40:00.000Z",
    results: every(seed, "pass"),
    builtAt: "2100-01-01T14:41:30.250Z",
  });
  const answer = await read(seed.model);
  expect(answer.latest_build).toMatchObject({
    run_id: late,
    finished_at: "2100-01-01T14:41:30.250Z",
    counts: { ...zero, pass: 10 },
  });
  expect(answer.latest_build?.run_id).not.toBe(runs.latest);
});

it("folds a plain ASCII name as the whole fold does, and any other name with it", async () => {
  const { rows } = await migrator.query<{ name: string; same: boolean }>(
    `select name, ${FOLD("name")} is not distinct from ${FOLD_ANY("name")} as same
       from (select chr(code) as name from generate_series(1, 127) code
             union all
             select chr(a) || 'x_' || chr(b) from generate_series(32, 126) a, generate_series(32, 126) b
             union all
             select unnest($1::text[])) names`,
    [
      [
        "",
        "Order_ID",
        "ORDER_id.Amount",
        // A dotted capital I, a final sigma, a sharp s, the Kelvin sign and a
        // letter with a combining mark, beside ASCII.
        "\u0130D",
        "\u039f\u0394\u039f\u03a3",
        "stra\u00dfe",
        "\u212a_id",
        "cafe\u0301",
        null,
      ],
    ],
  );
  expect(rows.length).toBeGreaterThan(9_000);
  expect(rows.filter((row) => !row.same)).toEqual([]);
});
