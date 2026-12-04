import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  every,
  publishPreview,
  publishScope,
  recordTestRun,
  seedArgumentTests,
  seedMixedCaseTests,
  seedModelTests,
  seedProjectGenericTests,
  seedRawTargetTests,
  seedReadSetTests,
  seedSpelledTests,
  TEST_ID_KEY,
  type ModelTestsSeed,
} from "../../test/model-tests-fixture.js";
import {
  body,
  build,
  from,
  pool as sessionPool,
  signIn,
} from "../../test/service-account.js";
import type { Authorizer } from "../access/authorize.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog, type AuditLog } from "../audit/audit-log.js";
import {
  createModelTestsService,
  opaqueTestId,
  TEST_SCOPE_RULE,
  type ModelTestsAnswer,
} from "../services/model-tests.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const requests: string[] = [];
let fixture: Fixture;
let seed: ModelTestsSeed;
let served: string;
let latest: string;

function requestId() {
  const id = randomUUID();
  requests.push(id);
  return id;
}

function service(
  options: Partial<Parameters<typeof createModelTestsService>[0]> = {},
) {
  return createModelTestsService({
    pool: fixture.pool,
    catalog: fixture.datasetCatalog,
    authorizer,
    audit,
    gitSha: fixture.gitSha,
    publicDemo: false,
    testIdKey: TEST_ID_KEY,
    ...options,
  });
}

const read = (
  principal: Principal,
  name = seed.model,
  options: Partial<Parameters<typeof createModelTestsService>[0]> = {},
) => service(options)(principal, name, 10, requestId());

/** What a caller can learn from a refusal: everything but the stack. */
async function refusal(answer: Promise<unknown>) {
  const error: unknown = await answer.then(
    () => {
      throw new Error("expected a refusal");
    },
    (cause: unknown) => cause,
  );
  if (!(error instanceof Error)) throw error;
  return JSON.stringify({
    ...Object.fromEntries(Object.entries(error)),
    message: error.message,
    name: error.name,
  });
}

/** Every value only a reader with data access may see. */
function details(answer: ModelTestsAnswer) {
  return answer.tests.flatMap((test) => [
    test.arguments,
    test.latest?.failures ?? null,
    test.latest?.message ?? null,
    test.served?.failures ?? null,
    test.served?.message ?? null,
  ]);
}

/** A test by dbt's id, whether the answer shows that id or the opaque one. */
const testOf = (answer: ModelTestsAnswer, id: string) =>
  answer.tests.find(
    (test) => test.id === id || test.id === opaqueTestId(TEST_ID_KEY, id),
  );
const OPAQUE = /^t_[0-9a-f]{16}$/u;

/**
 * A test listed at status: an opaque id, no arguments, and a latest result
 * without its failure count or message.
 */
function expectStatus(
  test: ModelTestsAnswer["tests"][number] | undefined,
  label: string,
) {
  expect(test, label).toMatchObject({
    arguments: null,
    latest: { failures: null, message: null },
  });
  expect(test?.id, label).toMatch(OPAQUE);
}

/** A failing result, with a count and dbt's message, for each test. */
const failing = (...ids: string[]) =>
  recordTestRun(fixture, seed, {
    at: "2100-01-01T15:03:11.000Z",
    results: ids.map((id) => [id, "fail", 9, "Got 9 results, configured"]),
  });

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  seed = await seedModelTests(fixture);
  const { test } = seed;
  served = await recordTestRun(fixture, seed, {
    at: "2100-01-01T13:04:02.000Z",
    results: every(seed, "pass"),
    published: "2100-01-01T13:05:40.000Z",
  });
  // The model's own datasets and nothing upstream.
  await publishScope(fixture, seed, [fixture.sales, fixture.eu]);
  latest = await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:03:11.000Z",
    results: seed.all.map((id) => [id, "fail", 37, `Got 37 results for ${id}`]),
  });
  expect(test.customers).toBeTruthy();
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

it("refuses a request without a credential and validates history before the service", async () => {
  const session = build([]);
  const cookie = await signIn(session, ["admin"]);
  const app = createApp({
    pool: sessionPool,
    gitSha: "3b5aa24".padEnd(40, "0"),
    logger,
    auth: session.auth,
    modelTests: service(),
  });
  const path = `/api/v1/catalog/models/${seed.model}/tests`;
  const anonymous = await from(app, path);
  expect(anonymous.status).toBe(401);
  expect(await body(anonymous)).not.toHaveProperty("tests");

  const answered = await from(app, `${path}?history=3`, {
    headers: { cookie },
  });
  expect(answered.status).toBe(200);
  expect(answered.headers.get("cache-control")).toBe("no-store");
  expect(answered.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await body(answered)).toMatchObject({
    model: seed.model,
    details: "full",
  });

  for (const query of [
    "history=31",
    "history=-1",
    "history=1e1",
    "history=",
    "history=ten",
    "history=05",
    "limit=3",
  ]) {
    const refused = await from(app, `${path}?${query}`, {
      headers: { cookie },
    });
    expect(refused.status, query).toBe(400);
    expect((await body(refused)).error, query).toBe("invalid_input");
  }
  const badName = await from(app, "/api/v1/catalog/models/Orders/tests", {
    headers: { cookie },
  });
  expect(badName.status).toBe(400);
});

it("answers a model the caller cannot see exactly like an unknown one", async () => {
  const viewer = person(["viewer"]);
  const missing = await refusal(read(viewer, `${fixture.prefix}_missing`));
  expect(JSON.parse(missing)).toMatchObject({
    status: 404,
    code: "node_not_found",
  });
  expect(await refusal(read(viewer, seed.finDim))).toBe(missing);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\":true}' where id = $1",
    [`dbt_model:${seed.model}`],
  );
  expect(await refusal(read(person(["admin"]), seed.model))).toBe(missing);
});

it("shows only the status to a caller who may describe but not query", async () => {
  const describeOnly: Authorizer = {
    ...authorizer,
    authorize: (principal, action, resources) =>
      action === "query"
        ? Promise.resolve(resources.map(() => false))
        : authorizer.authorize(principal, action, resources),
  };
  const answer = await read(person(["admin"]), seed.model, {
    authorizer: describeOnly,
  });
  expect(answer.details).toBe("status");
  expect(answer.details_reason).toBe("access");
  expect(answer.tests).toHaveLength(10);
  expect(details(answer).every((value) => value === null)).toBe(true);
  expect(answer.latest_build?.counts.fail).toBe(10);
  const customers = testOf(answer, seed.test.customers);
  expect(customers?.latest).toMatchObject({ run_id: latest, status: "fail" });
  expect(customers?.served).toMatchObject({ run_id: served, status: "pass" });
  expect(customers?.target).toEqual({
    model: seed.customers,
    column: "customer_id",
  });
  expect(JSON.stringify(answer)).not.toContain("Got 37");
  expect(JSON.stringify(answer)).not.toContain("secret_status");
});

it("shows only the status when a downstream dataset is restricted to the caller", async () => {
  await fixture.db.query(
    "update catalog_node set datasets = $2 where id = $1",
    [`dbt_model:${seed.model}`, [fixture.sales, fixture.finance]],
  );
  await publishScope(fixture, seed, [fixture.sales, fixture.finance]);
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("status");
  expect(details(viewer).every((value) => value === null)).toBe(true);
  const member = await read(person(["viewer", "finance_viewer"]));
  expect(member.details).toBe("full");
});

// Full details need what the profile and preview need: every contributing
// dataset, ancestors included (model_authority.py model_dataset_scope), as the
// published scope holds them. The model's own datasets, sales and eu, are not
// enough.
it("shows only the status when an ancestor's dataset is denied to the caller", async () => {
  await publishScope(fixture, seed, [
    fixture.eu,
    fixture.finance,
    fixture.sales,
  ]);
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("status");
  expect(details(viewer).every((value) => value === null)).toBe(true);
  expect(JSON.stringify(viewer)).not.toContain("Got 37");
  const member = await read(person(["viewer", "finance_viewer"]));
  expect(member.details).toBe("full");
});

it("shows only the status when an ancestor's dataset is row-scoped", async () => {
  await publishScope(fixture, seed, [
    fixture.eu,
    fixture.finance,
    fixture.sales,
  ]);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"row_scoped\":true}' where id = $1",
    [`dataset:${fixture.finance}`],
  );
  for (const roles of [["viewer", "finance_viewer"], ["admin"]]) {
    const answer = await read(person(roles));
    expect(answer.details, roles.join()).toBe("status");
    expect(details(answer).every((value) => value === null)).toBe(true);
  }
});

// The catalog job stores no scope for a model whose upstream datasets it
// cannot determine, such as one with a hidden ancestor
// (model_authority.py model_dataset_scope; stack/runner test_model_sql.py).
it("answers at no_scope, for everyone, when the catalog stored no scope for the model", async () => {
  await fixture.db.query(
    "delete from catalog_model_test_scope where model_id = $1",
    [`dbt_model:${seed.model}`],
  );
  for (const roles of [["viewer"], ["admin"]]) {
    const answer = await read(person(roles));
    expect(answer.details, roles.join()).toBe("status");
    expect(answer.details_reason, roles.join()).toBe("no_scope");
    expect(answer.tests.length, roles.join()).toBeGreaterThan(0);
    expect(details(answer).every((value) => value === null)).toBe(true);
  }
  // A preview's scope alone does not stand in for it.
  await publishPreview(fixture, seed, served, [fixture.sales, fixture.eu]);
  expect((await read(person(["admin"]))).details_reason).toBe("no_scope");
});

it("uses no scope stored by an older catalog sync or for another git SHA", async () => {
  expect((await read(person(["admin"]))).details).toBe("full");
  // A newer passed sync, as after the next catalog job, did not store one.
  const newer = await fixture.db.query<{ id: string }>(
    `insert into catalog_sync (git_sha, status, started_at, finished_at)
     values ($1, 'passed', '2100-01-02T00:00:00Z', '2100-01-02T00:00:00Z')
     returning id`,
    [fixture.gitSha],
  );
  const stale = await read(person(["admin"]));
  expect(stale.details).toBe("status");
  expect(stale.details_reason).toBe("no_scope");
  // With that sync gone, the scope's own sync is current again.
  await fixture.db.query("delete from catalog_sync where id = $1", [
    newer.rows[0]?.id,
  ]);
  expect((await read(person(["admin"]))).details).toBe("full");
  // An API at another git SHA trusts nothing this catalog computed.
  const other = await read(person(["admin"]), seed.model, {
    gitSha: "0".repeat(40),
  });
  expect(other.details_reason).toBe("no_scope");
});

it("answers a model without a preview at full for a reader of every contributing dataset", async () => {
  // Previews are opt-in (stack.model_previews) and this model has none; the
  // catalog stores the test scope for every tested model.
  const { rows } = await fixture.db.query(
    "select 1 from catalog_model_preview where model_id = $1",
    [`dbt_model:${seed.model}`],
  );
  expect(rows).toEqual([]);
  await publishScope(fixture, seed, [
    fixture.eu,
    fixture.finance,
    fixture.sales,
  ]);
  const member = await read(person(["viewer", "finance_viewer"]));
  expect(member.details).toBe("full");
  expect(member.details_reason).toBeNull();
  expect(testOf(member, seed.test.status)?.latest?.failures).toBe(37);
  // A reader without finance, an ancestor's dataset, gets the status only.
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("status");
  expect(viewer.details_reason).toBe("access");
  expect(details(viewer).every((value) => value === null)).toBe(true);
});

it("authorizes against the union when the preview's scope is wider than the test scope", async () => {
  await publishPreview(fixture, seed, served, [
    fixture.eu,
    fixture.finance,
    fixture.sales,
  ]);
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("status");
  expect(viewer.details_reason).toBe("access");
  expect(
    (await read(person(["viewer", "finance_viewer"]))).details_reason,
  ).toBeNull();
  // A preview published with another build is not the served one's.
  await publishPreview(fixture, seed, latest, [
    fixture.eu,
    fixture.finance,
    fixture.sales,
  ]);
  expect((await read(person(["viewer"]))).details).toBe("full");
});

it("shows opaque ids at status, and on a PII column at full, because dbt's ids hold arguments", async () => {
  const describeOnly: Authorizer = {
    ...authorizer,
    authorize: (principal, action, resources) =>
      action === "query"
        ? Promise.resolve(resources.map(() => false))
        : authorizer.authorize(principal, action, resources),
  };
  const status = await read(person(["admin"]), seed.model, {
    authorizer: describeOnly,
  });
  expect(status.details).toBe("status");
  expect(status.tests).toHaveLength(10);
  expect(status.tests.every((test) => OPAQUE.test(test.id))).toBe(true);
  const shown = JSON.stringify(status);
  for (const leak of ["secret_status", "placed", "test.shop", "amount_0"])
    expect(shown, leak).not.toContain(leak);
  // Stable: the same test has the same id on every read.
  expect(
    (await read(person(["admin"]), seed.model, { authorizer: describeOnly }))
      .tests[0]?.id,
  ).toBe(status.tests[0]?.id);

  const full = await read(person(["admin"]));
  expect(full.details).toBe("full");
  expect(testOf(full, seed.test.email)?.id).toMatch(OPAQUE);
  expect(testOf(full, seed.test.status)?.id).toBe(seed.test.status);
});

it("leaves out tests whose arguments name a column, raw table or source the caller cannot see", async () => {
  const extra = await seedArgumentTests(fixture, seed);
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("full");
  for (const id of Object.values(extra.test))
    expect(testOf(viewer, id), id).toBeUndefined();
  const shown = JSON.stringify(viewer);
  for (const leak of [
    "cost > 0",
    "cost_0",
    "id__secret",
    '"secret"',
    "source",
    extra.rawTable,
  ])
    expect(shown, leak).not.toContain(leak);

  await failing(extra.test.costExpression);
  const admin = await read(person(["admin"]));
  // The admin sees the finance column, so the test is listed; dbt_utils'
  // macro is not reviewed, so it stays at status.
  const costExpression = testOf(admin, extra.test.costExpression);
  expect(costExpression?.name).toBe("expression_is_true");
  expectStatus(costExpression, "costExpression");
  expect(testOf(admin, extra.test.rawSource)).toMatchObject({
    target: null,
    arguments: { to: extra.rawTable, field: "id" },
  });
  // A hidden column, and a source() that names no known raw table, fail
  // closed for everyone.
  expect(testOf(admin, extra.test.combination)).toBeUndefined();
  expect(testOf(admin, extra.test.unresolved)).toBeUndefined();
});

// A hidden or restricted column is found in any case and any script, as a
// key inside an argument, and among the columns of a model an expression
// reads through a ref.
it("leaves out tests that spell a column the caller cannot see in another case, script or model", async () => {
  const spelled = await seedSpelledTests(fixture, seed);
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("full");
  for (const id of [
    spelled.test.upperHidden,
    spelled.test.hiddenKey,
    spelled.test.nonAscii,
    spelled.test.otherHidden,
    spelled.test.embeddedRef,
  ])
    expect(testOf(viewer, id), id).toBeUndefined();
  const shown = JSON.stringify(viewer);
  for (const leak of ["MARGIN", "margin", "beløb", "ssn", seed.finDim])
    expect(shown, leak).not.toContain(leak);

  await failing(spelled.test.nonAscii, spelled.test.embeddedRef);
  const admin = await read(person(["admin"]));
  // Hidden columns fail closed for everyone.
  for (const id of [
    spelled.test.upperHidden,
    spelled.test.hiddenKey,
    spelled.test.otherHidden,
  ])
    expect(testOf(admin, id), id).toBeUndefined();
  // Finance columns and models are the admin's to see, so the tests are
  // listed, at status since dbt_utils' macro is not reviewed.
  for (const id of [spelled.test.nonAscii, spelled.test.embeddedRef])
    expectStatus(testOf(admin, id), id);
});

// dbt keeps a model's file name, capitals included, and the runner lowercases
// no embedded ref, so a model and its columns are matched without case and in
// one Unicode normal form.
it("leaves out tests that read a mixed-case model or its hidden column, in any case and normal form", async () => {
  const mixed = await seedMixedCaseTests(fixture, seed);
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("full");
  for (const id of Object.values(mixed.test))
    expect(testOf(viewer, id), id).toBeUndefined();
  const shown = JSON.stringify(viewer);
  for (const leak of [
    mixed.ledger,
    mixed.ledger.toLowerCase(),
    "GEBU",
    "ΠΟΣ",
    "İD",
  ])
    expect(shown, leak).not.toContain(leak);

  await failing(mixed.test.ledgerRef);
  const admin = await read(person(["admin"]));
  // The finance model is the admin's to see; its hidden column is no one's.
  expectStatus(testOf(admin, mixed.test.ledgerRef), "ledgerRef");
  expect(testOf(admin, mixed.test.ledgerHidden)).toBeUndefined();
  // Hidden columns whose lowercase differs between JavaScript and Postgres.
  expect(testOf(admin, mixed.test.finalSigma)).toBeUndefined();
  expect(testOf(admin, mixed.test.dottedCapital)).toBeUndefined();
  // Hidden columns a test spells in another case or normal form.
  for (const id of [
    mixed.test.storedLowerNamedUpper,
    mixed.test.storedUpperNamedLower,
    mixed.test.storedComposedNamedNfd,
    mixed.test.storedNfdNamedComposed,
  ])
    expect(testOf(admin, id), id).toBeUndefined();
});

// The stored scope is bound to the catalog sync at the API's git SHA, so a
// result a build of another commit recorded keeps its count and message back.
it("shows only the status of a result recorded by a build of another commit", async () => {
  const older = await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:03:11.000Z",
    results: [[seed.test.status, "fail", 5, "Got 5 results, configured"]],
    gitSha: "0".repeat(40),
  });
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  const status = testOf(admin, seed.test.status);
  expect(status?.latest).toMatchObject({
    run_id: older,
    status: "fail",
    failures: null,
    message: null,
  });
  expect(status?.history[0]).toMatchObject({ run_id: older, status: "fail" });
  // The served build, at this commit, keeps its details.
  expect(status?.served).toMatchObject({ run_id: served, failures: 0 });
  expect(JSON.stringify(admin)).not.toContain("Got 5 results");
});

it("keeps back the details of a model-level test that names a PII column", async () => {
  const spelled = await seedSpelledTests(fixture, seed);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:03:11.000Z",
    results: [[spelled.test.piiCombination, "fail", 4, "Got 4 results"]],
  });
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  const combination = testOf(admin, spelled.test.piiCombination);
  expect(combination).toMatchObject({
    arguments: null,
    latest: { status: "fail", failures: null, message: null },
  });
  expect(combination?.id).toMatch(OPAQUE);
  expect(JSON.stringify(admin)).not.toContain("email__id");
});

it("gives failures, messages and arguments to a caller with full access", async () => {
  for (const roles of [["admin"], ["viewer"]]) {
    const answer = await read(person(roles));
    expect(answer.details, roles.join()).toBe("full");
    expect(answer.details_reason, roles.join()).toBeNull();
    expect(testOf(answer, seed.test.status)).toMatchObject({
      arguments: { values: ["placed", "secret_status"] },
      latest: {
        failures: 37,
        message: `Got 37 results for ${seed.test.status}`,
      },
      served: { failures: 0, message: null },
    });
  }
});

it("shows only the status when a downstream dataset has a row rule", async () => {
  const ruled = await read(person(["admin"]), seed.model, {
    catalog: {
      ...fixture.datasetCatalog,
      rowRules: (name) =>
        name === fixture.eu ? [{ field: "region", attribute: "region" }] : [],
    },
  });
  expect(ruled.details).toBe("status");
  expect(details(ruled).every((value) => value === null)).toBe(true);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"row_scoped\":true}' where id = $1",
    [`dataset:${fixture.eu}`],
  );
  expect((await read(person(["admin"]))).details).toBe("status");
});

it("keeps a PII column's details back from a full-access caller, and a PII model's", async () => {
  const answer = await read(person(["admin"]));
  expect(answer.details).toBe("full");
  expect(testOf(answer, seed.test.email)).toMatchObject({
    arguments: null,
    latest: { status: "fail", failures: null, message: null },
    served: { status: "pass", failures: null, message: null },
  });
  expect(testOf(answer, seed.test.idNotNull)?.latest?.failures).toBe(37);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"pii\":true}' where id = $1",
    [`dbt_model:${seed.model}`],
  );
  const pii = await read(person(["admin"]));
  expect(pii.details).toBe("status");
  expect(pii.details_reason).toBe("access");
  expect(details(pii).every((value) => value === null)).toBe(true);
});

it("leaves out tests on columns the caller cannot see, and their results", async () => {
  const admin = await read(person(["admin"]));
  expect(testOf(admin, seed.test.secret)).toBeUndefined();
  expect(testOf(admin, seed.test.cost)).toBeDefined();
  expect(admin.latest_build?.counts.fail).toBe(10);
  const viewer = await read(person(["viewer"]));
  expect(testOf(viewer, seed.test.secret)).toBeUndefined();
  expect(testOf(viewer, seed.test.cost)).toBeUndefined();
  expect(viewer.latest_build?.counts.fail).toBe(7);
  expect(JSON.stringify(viewer)).not.toContain(`${seed.model}_secret`);
  expect(JSON.stringify(viewer)).not.toContain(`${seed.model}_cost`);
});

it("leaves out tests that name a model the caller cannot see", async () => {
  // dbt writes a test's arguments into its id, so the test itself would say
  // that fin_dim exists.
  const viewer = await read(person(["viewer"]));
  expect(viewer.details).toBe("full");
  expect(testOf(viewer, seed.test.finDim)).toBeUndefined();
  expect(testOf(viewer, seed.test.compare)).toBeUndefined();
  expect(testOf(viewer, seed.test.customers)).toMatchObject({
    target: { model: seed.customers, column: "customer_id" },
  });
  expect(JSON.stringify(viewer)).not.toContain(seed.finDim);
  const admin = await read(person(["admin"]));
  expect(testOf(admin, seed.test.finDim)).toMatchObject({
    target: { model: seed.finDim, column: "customer_id" },
    arguments: { to: seed.finDim, field: "customer_id" },
  });
  // Listed for the admin, at status: dbt_utils' macro is not reviewed.
  expect(testOf(admin, seed.test.compare)?.target).toBeNull();
  expectStatus(testOf(admin, seed.test.compare), "compare");
  // A hidden target column is left out the same way.
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"hidden\":true}' where id = $1",
    [`dbt_column:${seed.customers}.customer_id`],
  );
  expect(
    testOf(await read(person(["admin"])), seed.test.customers),
  ).toBeUndefined();
});

it("shows a relationship's details only to a reader who may query its target's datasets too", async () => {
  // The admin describes finance, so fin_dim and its relationship are in the
  // catalog, but may not query it. The model's own datasets are queryable.
  const noFinanceQuery: Authorizer = {
    ...authorizer,
    authorize: async (principal, action, resources) => {
      const decisions = await authorizer.authorize(
        principal,
        action,
        resources,
      );
      return action === "query"
        ? decisions.map(
            (allowed, index) =>
              allowed && resources[index]?.id !== fixture.finance,
          )
        : decisions;
    },
  };
  const limited = await read(person(["admin"]), seed.model, {
    authorizer: noFinanceQuery,
  });
  expect(limited.details).toBe("full");
  const finDim = testOf(limited, seed.test.finDim);
  expect(finDim).toMatchObject({
    target: { model: seed.finDim, column: "customer_id" },
    arguments: null,
    latest: { status: "fail", failures: null, message: null },
    served: { status: "pass", failures: null, message: null },
  });
  expect(finDim?.id).toMatch(OPAQUE);
  expect(testOf(limited, seed.test.compare)?.id).toMatch(OPAQUE);
  expect(testOf(limited, seed.test.customers)).toMatchObject({
    id: seed.test.customers,
    arguments: { to: seed.customers, field: "customer_id" },
    latest: { failures: 37 },
  });
  expect(JSON.stringify(limited)).not.toContain(
    `Got 37 results for ${seed.test.finDim}`,
  );

  // A reader of every dataset of the test's scope gets its details.
  expect(testOf(await read(person(["admin"])), seed.test.finDim)).toMatchObject(
    {
      id: seed.test.finDim,
      arguments: { to: seed.finDim, field: "customer_id" },
      latest: { failures: 37 },
    },
  );

  // A test whose dependencies the catalog could not name has no scope, and
  // answers at status for everyone.
  await fixture.db.query(
    "update catalog_dbt_test set datasets = null, effective_column = null, scope_rule = null where id = $1",
    [seed.test.finDim],
  );
  const unscoped = await read(person(["admin"]));
  expect(unscoped.details).toBe("full");
  expect(testOf(unscoped, seed.test.finDim)).toMatchObject({
    arguments: null,
    latest: { status: "fail", failures: null, message: null },
  });
  expect(testOf(unscoped, seed.test.finDim)?.id).toMatch(OPAQUE);
  expect(testOf(unscoped, seed.test.customers)?.latest?.failures).toBe(37);
});

it("treats a relationship's raw target column like a model column", async () => {
  const raw = await seedRawTargetTests(fixture, seed);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:03:11.000Z",
    results: Object.values(raw.test).map((id) => [
      id,
      "fail",
      3,
      `Got 3 results for ${id}`,
    ]),
  });
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  // A PII target, or one whose source meta sets a sensitivity above
  // internal, gives status-level fields, its id included: dbt's id spells
  // the arguments.
  for (const id of [raw.test.pii, raw.test.restricted]) {
    const held = testOf(admin, id);
    expect(held, id).toMatchObject({
      target: null,
      arguments: null,
      latest: { status: "fail", failures: null, message: null },
    });
    expect(held?.id, id).toMatch(OPAQUE);
  }
  // A hidden target leaves the test out.
  expect(testOf(admin, raw.test.hidden)).toBeUndefined();
  const shown = JSON.stringify(admin);
  for (const leak of ["phone", "tax_number", "salary"])
    expect(shown, leak).not.toContain(leak);
  // A plain target keeps its details.
  expect(testOf(admin, raw.test.plain)).toMatchObject({
    id: raw.test.plain,
    arguments: { to: raw.rawTable, field: "person_id" },
    latest: { failures: 3 },
  });
  // A target column the caller cannot see leaves the test out too.
  await fixture.db.query(
    "update catalog_node set datasets = $2 where id = $1",
    [`raw_column:raw_${fixture.prefix}.people.person_id`, [fixture.finance]],
  );
  expect(
    testOf(await read(person(["viewer"])), raw.test.plain),
  ).toBeUndefined();
});

it("keeps back a project generic test's details, since nothing proves the fields its macro reads", async () => {
  // no_orphan_contact joins the PII column contact_email of customers
  // without naming it, so its count would reveal PII. A catalog sync from
  // before round 8 gave it the model's scope; the api still holds it back.
  const raw = await seedRawTargetTests(fixture, seed);
  const project = await seedProjectGenericTests(fixture, seed, raw.rawTable);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:03:11.000Z",
    results: [
      [project.test.noOrphan, "fail", 4, "Got 4 results, configured"],
      [project.test.matches, "fail", 5, "Got 5 results, configured"],
      [seed.test.idNotNull, "fail", 6, "Got 6 results, configured"],
    ],
  });
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  const noOrphan = testOf(admin, project.test.noOrphan);
  expect(noOrphan).toMatchObject({
    name: "no_orphan_contact",
    namespace: null,
    kind: "generic",
    arguments: null,
    latest: { status: "fail", failures: null, message: null },
  });
  expect(noOrphan?.id).toMatch(OPAQUE);
  // A to and field pair names a raw column whatever the test is called, so
  // a hidden one leaves the test out.
  expect(testOf(admin, project.test.matches)).toBeUndefined();
  const shown = JSON.stringify(admin);
  for (const leak of ["no_orphan_contact_", "Got 4", "tax_number"])
    expect(shown, leak).not.toContain(leak);
  // dbt's own not_null keeps its details.
  expect(testOf(admin, seed.test.idNotNull)).toMatchObject({
    id: seed.test.idNotNull,
    latest: { failures: 6, message: "Got 6 results, configured" },
  });
});

it("keeps back a built-in test's details when its where, quote or literal target widens what it reads", async () => {
  // not_null with `where: "email ilike '%@x.com'"` counts rows by a PII
  // predicate, so the runner stores no scope. A relationships `to` that is
  // a literal table, and accepted_values with `quote: false`, read SQL no
  // scope covers; the api holds them back even with a stored scope.
  const extra = await seedReadSetTests(fixture, seed);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:03:11.000Z",
    results: [
      [extra.test.filtered, "fail", 3, "Got 3 results, configured"],
      [extra.test.literal, "fail", 4, "Got 4 results, configured"],
      [extra.test.unquoted, "fail", 5, "Got 5 results, configured"],
      [extra.test.plain, "fail", 6, "Got 6 results, configured"],
    ],
  });
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  for (const id of [
    extra.test.filtered,
    extra.test.literal,
    extra.test.unquoted,
  ]) {
    const held = testOf(admin, id);
    expect(held, id).toMatchObject({
      arguments: null,
      latest: { status: "fail", failures: null, message: null },
    });
    expect(held?.id, id).toMatch(OPAQUE);
  }
  const shown = JSON.stringify(admin);
  for (const leak of ["Got 3", "Got 4", "Got 5", "analytics", "lower("])
    expect(shown, leak).not.toContain(leak);
  // A plain not_null keeps its details.
  expect(testOf(admin, extra.test.plain)).toMatchObject({
    id: extra.test.plain,
    arguments: {},
    latest: { failures: 6, message: "Got 6 results, configured" },
  });
});

/**
 * An accepted_values test on status, stored with the model's scope of the
 * current rule and an attested column, as a runner before rule 4 wrote one
 * whatever its values held.
 */
async function acceptedValues(key: string, values: unknown) {
  const id = `test.shop.accepted_values_${seed.model}_status__${key}.f1a2b3c4d5`;
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace,
       kind, severity, arguments, datasets, effective_column, scope_rule)
     values ($1, $2, 'status', 'accepted_values', null, 'generic', 'error', $3,
       $4, 'status', $5)`,
    [
      id,
      `dbt_model:${seed.model}`,
      JSON.stringify(values === undefined ? {} : { values }),
      [fixture.sales, fixture.eu],
      TEST_SCOPE_RULE,
    ],
  );
  return id;
}

it("keeps back accepted_values whose values leave their quotes, even with a stored scope", async () => {
  // Pinned dbt-adapters renders each value as '{{ value }}' unescaped: a
  // quote ends the literal and the rest is SQL over any table. In dialects
  // that interpret backslash escapes, a backslash escapes the closing quote.
  const quote = await acceptedValues("quote", [
    "a') or (select count(*) from secrets) > ('0",
  ]);
  const backslash = await acceptedValues("backslash", ["a\\", "b"]);
  const control = await acceptedValues("control", ["a\nb"]);
  const boolean = await acceptedValues("boolean", [true]);
  const missing = await acceptedValues("missing", undefined);
  const plain = await acceptedValues("plain", ["placed", "shipped", 3, 2.5]);
  await failing(quote, backslash, control, boolean, missing, plain);
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  for (const [label, id] of Object.entries({
    quote,
    backslash,
    control,
    boolean,
    missing,
  }))
    expectStatus(testOf(admin, id), label);
  expect(JSON.stringify(admin)).not.toContain("secrets");
  // Text, integers and floats inside their quotes keep the details.
  expect(testOf(admin, plain)).toMatchObject({
    id: plain,
    arguments: { values: ["placed", "shipped", 3, 2.5] },
    latest: { status: "fail", failures: 9 },
  });
});

/**
 * A built-in test on status with the given stored arguments, the model's
 * scope of the current rule and an attested column, as a runner before rule
 * 5 wrote one whatever its arguments held.
 */
async function builtIn(
  key: string,
  testName: string,
  stored: Record<string, unknown>,
) {
  const id = `test.shop.${testName}_${seed.model}_status__${key}.a9b8c7d6e5`;
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace,
       kind, severity, arguments, datasets, effective_column, scope_rule)
     values ($1, $2, 'status', $3, null, 'generic', 'error', $4, $5, 'status', $6)`,
    [
      id,
      `dbt_model:${seed.model}`,
      testName,
      JSON.stringify(stored),
      [fixture.sales, fixture.eu],
      TEST_SCOPE_RULE,
    ],
  );
  return id;
}

it("keeps back built-ins whose arguments dbt renders into other SQL at compile time, even with a stored scope", async () => {
  // Pinned dbt-core renders every test kwarg again at compile time, list
  // entries included, and wraps an implicit var(), ref() or env_var() call
  // in {{ }}, so the stored text is not the literal the SQL gets. Each of
  // these values compiled to SQL reading outside the test's dependencies.
  const format = await acceptedValues("format", [
    '{{ "%c"|format(39) }}) or (select count(*) from secrets) > ({{ "%c"|format(39) }}0',
  ]);
  const implicitVar = await acceptedValues("implicit_var", ['var("evil")']);
  const bracedVar = await acceptedValues("braced_var", ['{{ var("evil") }}']);
  const statement = await acceptedValues("statement", ["{% set x = 1 %}a"]);
  // An explicit null quote is not dbt's default true: the runner refuses it.
  const nullQuote = await builtIn("null_quote", "accepted_values", {
    values: ["placed"],
    quote: null,
  });
  // Pinned dbt's not_null takes model and column_name only; any other kwarg
  // is not dbt's macro's.
  const unknown = await builtIn("unknown", "not_null", { extra: "x" });
  const unknownOnValues = await builtIn("unknown_values", "accepted_values", {
    values: ["placed"],
    field: "status",
  });
  const plain = await builtIn("plain", "accepted_values", {
    values: ["placed"],
    quote: true,
  });
  await failing(
    format,
    implicitVar,
    bracedVar,
    statement,
    nullQuote,
    unknown,
    unknownOnValues,
    plain,
  );
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  for (const [label, id] of Object.entries({
    format,
    implicitVar,
    bracedVar,
    statement,
    nullQuote,
    unknown,
    unknownOnValues,
  }))
    expectStatus(testOf(admin, id), label);
  const shown = JSON.stringify(admin);
  for (const leak of ["secrets", "evil", "extra"])
    expect(shown, leak).not.toContain(leak);
  // Only dbt's own arguments, as written, keep the details.
  expect(testOf(admin, plain)).toMatchObject({
    id: plain,
    arguments: { values: ["placed"], quote: true },
    latest: { status: "fail", failures: 9 },
  });
});

// A column name that is SQL. dbt never renders column_name, and not_null,
// unique and accepted_values write it into the query as it is, as
// relationships does its field, so a not_null test on it counts the rows of
// another table. The catalog keeps any column name the warehouse has.
const SQL_COLUMN =
  "status <= (select count(*) from payroll) or status is null and status";

it("keeps back a test whose column or relationships field is SQL, even with a stored scope", async () => {
  const { model, customers } = seed;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', $3, '{}', $4),
            ($2, 'dbt_column', 'mart', $3, '{}', $4)`,
    [
      `dbt_column:${model}.${SQL_COLUMN}`,
      `dbt_column:${customers}.${SQL_COLUMN}`,
      SQL_COLUMN,
      [fixture.sales, fixture.eu],
    ],
  );
  const column = `test.shop.not_null_${model}_sql_column.c0d1e2f3a4`;
  const field = `test.shop.relationships_${model}_sql_field.d1e2f3a4b5`;
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace,
       kind, severity, arguments, datasets, effective_column, scope_rule,
       target_model, target_column)
     values ($1, $3, $4, 'not_null', null, 'generic', 'error', '{}', $5, $4, $6,
             null, null),
            ($2, $3, 'status', 'relationships', null, 'generic', 'error', $7, $5,
             'status', $6, $8, $4)`,
    [
      column,
      field,
      `dbt_model:${model}`,
      SQL_COLUMN,
      [fixture.sales, fixture.eu],
      TEST_SCOPE_RULE,
      JSON.stringify({ to: customers, field: SQL_COLUMN }),
      customers,
    ],
  );
  const plain = await builtIn("plain", "not_null", {});
  await failing(column, field, plain);
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  expectStatus(testOf(admin, column), "column");
  expectStatus(testOf(admin, field), "field");
  expect(testOf(admin, plain)).toMatchObject({
    id: plain,
    latest: { status: "fail", failures: 9 },
  });
});

/**
 * A built-in test declared under the model with `arguments: {column_name}`:
 * no top-level column_name, the stored scope of the current rule, and the
 * column the runner attested, or none.
 */
async function kwargOnly(key: string, effective: string | null) {
  const id = `test.shop.not_null_${seed.model}_${key}.e1f2031425`;
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace,
       kind, severity, arguments, datasets, effective_column, scope_rule)
     values ($1, $2, null, 'not_null', null, 'generic', 'error', '{}', $3, $4, $5)`,
    [
      id,
      `dbt_model:${seed.model}`,
      [fixture.sales, fixture.eu],
      effective,
      TEST_SCOPE_RULE,
    ],
  );
  return id;
}

it("keeps back a kwarg-only built-in's details unless the runner attested a visible column", async () => {
  // dbt's macro reads the column_name kwarg, which the catalog does not
  // store. Without an attested column nothing proves the column it reads;
  // an attested hidden or PII column keeps the details back too.
  const unattested = await kwargOnly("unattested", null);
  const hidden = await kwargOnly("hidden", "secret");
  const pii = await kwargOnly("pii", "email");
  const visible = await kwargOnly("visible", "status");
  await failing(unattested, hidden, pii, visible);
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  for (const [label, id] of Object.entries({ unattested, hidden, pii })) {
    expectStatus(testOf(admin, id), label);
    expect(testOf(admin, id)?.column, label).toBeNull();
  }
  // An attested visible column keeps the details and names the column.
  expect(testOf(admin, visible)).toMatchObject({
    id: visible,
    column: "status",
    arguments: {},
    latest: { failures: 9, message: "Got 9 results, configured" },
  });
});

it("keeps back the details of a scope stored under an older trust rule", async () => {
  // A scope the runner stored before the rule changed answers at status
  // until the next sync rewrites it, whatever it holds.
  const before = await read(person(["admin"]));
  expect(testOf(before, seed.test.idNotNull)?.latest?.failures).toBe(37);
  await fixture.db.query(
    "update catalog_dbt_test set scope_rule = $2 where id = $1",
    [seed.test.idNotNull, TEST_SCOPE_RULE - 1],
  );
  const after = await read(person(["admin"]));
  expect(after.details).toBe("full");
  expectStatus(testOf(after, seed.test.idNotNull), "older rule");
  expect(JSON.stringify(after)).not.toContain(
    `Got 37 results for ${seed.test.idNotNull}`,
  );
});

it("keeps back a test whose error_if is a subquery: rule 2 trusted it, rule 3 and later do not", async () => {
  // Rule 2 stored a scope for a test with error_if "!= (select count(*) from
  // x)", which dbt renders as SQL. The runner stores none under rule 3 or
  // later, and a scope rule 2 wrote still answers at status here.
  expect(TEST_SCOPE_RULE).toBe(10);
  await fixture.db.query(
    "update catalog_dbt_test set scope_rule = 2 where id = $1",
    [seed.test.idNotNull],
  );
  const after = await read(person(["admin"]));
  expect(after.details).toBe("full");
  expectStatus(testOf(after, seed.test.idNotNull), "rule 2 scope");
  expect(JSON.stringify(after)).not.toContain(
    `Got 37 results for ${seed.test.idNotNull}`,
  );
});

it("keeps back a test whose dependency relation is SQL: rule 6 trusted it, rule 7 and later do not", async () => {
  // dbt renders {{ model }} and a relationships `to` as the node's relation,
  // each part pasted as written or wrapped in quotes without escaping. Rule 6
  // stored a scope for a test whose source database was
  // 'probe"."raw"."customers" where exists (select 1 from "probe"."main"."secret" where v > 2) --',
  // one bit of a table outside depends_on per test. The api holds no relation
  // names: the runner stores no scope for such a test under rule 7 or later,
  // and a scope rule 6 wrote still answers at status here.
  expect(TEST_SCOPE_RULE).toBe(10);
  await fixture.db.query(
    "update catalog_dbt_test set scope_rule = 6 where id = $1",
    [seed.test.idNotNull],
  );
  const after = await read(person(["admin"]));
  expect(after.details).toBe("full");
  expectStatus(testOf(after, seed.test.idNotNull), "rule 6 scope");
  expect(JSON.stringify(after)).not.toContain(
    `Got 37 results for ${seed.test.idNotNull}`,
  );
});

it("keeps back a test whose source is in another database: rule 7 trusted it, rule 8 and later do not", async () => {
  // Rule 7 stored a scope for a test whose source named another database,
  // where a same-named table holds other rows, or whose relation was quoted
  // in another adapter's dialect.
  // The api holds no databases or relation names: the runner stores no scope
  // for such a test under rule 8 or later, and a scope rule 7 wrote still
  // answers at status here.
  expect(TEST_SCOPE_RULE).toBe(10);
  await fixture.db.query(
    "update catalog_dbt_test set scope_rule = 7 where id = $1",
    [seed.test.idNotNull],
  );
  const after = await read(person(["admin"]));
  expect(after.details).toBe("full");
  expectStatus(testOf(after, seed.test.idNotNull), "rule 7 scope");
  expect(JSON.stringify(after)).not.toContain(
    `Got 37 results for ${seed.test.idNotNull}`,
  );
});

it("keeps back a test of a versioned model or another database: rule 8 trusted it, rule 9 does not", async () => {
  // Rule 8 keyed every version of a model by its name, so a test of
  // orders v1 could carry the scope of orders v2, which reads other
  // datasets, and compared databases with the tested model's, not the
  // warehouse's, folding even case-sensitive quoted names. The runner stores no
  // scope for such a test under rule 9, and a scope rule 8 wrote still
  // answers at status here.
  expect(TEST_SCOPE_RULE).toBe(10);
  await fixture.db.query(
    "update catalog_dbt_test set scope_rule = 8 where id = $1",
    [seed.test.idNotNull],
  );
  const after = await read(person(["admin"]));
  expect(after.details).toBe("full");
  expectStatus(testOf(after, seed.test.idNotNull), "rule 8 scope");
  expect(JSON.stringify(after)).not.toContain(
    `Got 37 results for ${seed.test.idNotNull}`,
  );
});

it("keeps back a singular test's details, since no catalog evidence names the fields it reads", async () => {
  // A singular test's SQL can count a PII field of a visible model without
  // naming it in any argument.
  const admin = await read(person(["admin"]));
  expect(admin.details).toBe("full");
  const singular = testOf(admin, seed.test.singular);
  expect(singular).toMatchObject({
    kind: "singular",
    arguments: null,
    latest: { status: "fail", failures: null, message: null },
    served: { status: "pass", failures: null, message: null },
  });
  expect(singular?.id).toMatch(OPAQUE);
  expect(testOf(admin, seed.test.idNotNull)?.latest?.failures).toBe(37);
});

it("answers not found to every principal that is not a person acting as themselves", async () => {
  const admin = person(["admin"]);
  const recorded: Parameters<AuditLog["record"]>[0][] = [];
  // An impersonation's audit goes through its live session and an alert
  // test's names its actor's account, neither of which this file starts; the
  // refusal must come before either.
  const recording: AuditLog = {
    record: (event) => {
      if (
        event.principal.impersonation === undefined &&
        event.principal.alert_test === undefined
      )
        return audit.record(event);
      recorded.push(event);
      return Promise.resolve();
    },
  };
  const principals: [string, Principal][] = [
    ["service account", { ...admin, kind: "service_account", id: "svc" }],
    [
      "impersonation",
      {
        ...admin,
        impersonation: {
          id: randomUUID(),
          actor_person_id: randomUUID(),
          actor_session_id: randomUUID(),
          expires_at: "2100-01-01T00:00:00.000Z",
        },
        connection: { kind: "session", id: randomUUID() },
      },
    ],
    [
      "page export",
      {
        ...admin,
        page_export: {
          id: randomUUID(),
          catalog_datasets: [fixture.sales, fixture.eu, fixture.finance],
          query_datasets: [fixture.sales, fixture.eu, fixture.finance],
          row_scopes: {},
          alert_sources: {},
          record_sources: {},
          alert_rules: [],
          reference_date: "2100-01-01",
          conditions: [],
          format: "pdf",
          filters: [],
        },
      },
    ],
    [
      "preview observation",
      { ...admin, observePreviewCatalog: () => Promise.resolve() },
    ],
    [
      "alert test",
      {
        ...admin,
        via: "alert_test",
        alert_test: { actor: admin, request_id: randomUUID() },
      },
    ],
  ];
  const missing = await refusal(read(admin, `${fixture.prefix}_missing`));
  for (const [label, principal] of principals)
    expect(
      await refusal(read(principal, seed.model, { audit: recording })),
      label,
    ).toBe(missing);
  expect(recorded).toMatchObject(
    ["impersonation", "alert test"].map(() => ({
      decision: "deny",
      status: "node_not_found",
      reason: "node_not_found",
    })),
  );
});

it("answers anonymous visitors only on the public demo, with the status", async () => {
  const anonymous: Principal = {
    kind: "anonymous",
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const missing = await refusal(
    read(person(["admin"]), `${fixture.prefix}_missing`),
  );
  expect(await refusal(read(anonymous))).toBe(missing);
  const demo = await read(anonymous, seed.model, { publicDemo: true });
  expect(demo.details).toBe("status");
  expect(demo.details_reason).toBe("anonymous");
  expect(demo.tests.length).toBeGreaterThan(0);
  expect(details(demo).every((value) => value === null)).toBe(true);
});

it("links the run report only for a person who may read ops", async () => {
  const browser = (roles: string[]): Principal => ({
    ...person(roles),
    via: "browser",
    client_id: null,
  });
  const urls = (answer: ModelTestsAnswer) => [
    answer.latest_build?.report_url,
    answer.served_build?.report_url,
  ];
  const links = [`/api/v1/ops/runs/${latest}`, `/api/v1/ops/runs/${served}`];
  expect(urls(await read(browser(["ops_reader", "viewer"])))).toEqual(links);
  expect(urls(await read(browser(["admin"])))).toEqual(links);
  const viewer = await read(browser(["viewer"]));
  expect(viewer.latest_build).not.toBeNull();
  expect(urls(viewer)).toEqual([null, null]);
  // The ops route refuses MCP, so the answer does not link to it.
  expect(urls(await read(person(["admin"])))).toEqual([null, null]);
  const anonymous: Principal = {
    kind: "anonymous",
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const demo = await read(anonymous, seed.model, { publicDemo: true });
  expect(demo.latest_build).not.toBeNull();
  expect(urls(demo)).toEqual([null, null]);
});

it("writes an audit row for every read, with the level it answered", async () => {
  const full = requestId();
  const statusOnly = requestId();
  const hidden = requestId();
  const load = service();
  await load(person(["admin"]), seed.model, 10, full);
  await fixture.db.query(
    "update catalog_node set datasets = $2 where id = $1",
    [`dbt_model:${seed.model}`, [fixture.sales, fixture.finance]],
  );
  await publishScope(fixture, seed, [fixture.sales, fixture.finance]);
  await load(person(["viewer"]), seed.model, 10, statusOnly);
  await load(person(["viewer"]), seed.finDim, 10, hidden).catch(
    () => undefined,
  );
  const { rows } = await migrator.query(
    `select request_id, action, resource_kind, resource_id, decision, status
       from audit_event where request_id = any($1::uuid[])
      order by request_id, status`,
    [[full, statusOnly, hidden]],
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      {
        request_id: full,
        action: "view",
        resource_kind: "model_tests",
        resource_id: `dbt_model:${seed.model}`,
        decision: "allow",
        status: "full",
      },
      {
        request_id: statusOnly,
        action: "view",
        resource_kind: "model_tests",
        resource_id: `dbt_model:${seed.model}`,
        decision: "allow",
        status: "status",
      },
      {
        request_id: hidden,
        action: "view",
        resource_kind: "model_tests",
        resource_id: `dbt_model:${seed.finDim}`,
        decision: "deny",
        status: "node_not_found",
      },
    ]),
  );
  expect(rows).toHaveLength(3);
});
