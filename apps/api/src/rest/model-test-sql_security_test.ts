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
  describeTests,
  every,
  publishScope,
  publishTestSql,
  recordTestRun,
  seedModelTests,
  TEST_ID_KEY,
  type ModelTestsSeed,
} from "../../test/model-tests-fixture.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  createModelTestsService,
  opaqueTestId,
  type ModelTestsAnswer,
} from "../services/model-tests.js";

/*
 * A test's description and SQL on the model tests route. The description is
 * documentation, shown with the test at every level. The SQL follows the
 * model SQL route's rules (model-sql.ts): the project publishes it, the
 * reader is a signed-in person outside MCP, every dataset its publication
 * requires is one the reader may describe with no row rules, and the
 * publication is the current catalog's at the deployed commit. Beyond those,
 * a published SQL that names a column the reader may not see in full, a PII
 * or flagged column, or a column whose tag is masked for the reader, stays
 * back, as a test's arguments do.
 */

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const requests: string[] = [];
let fixture: Fixture;
let seed: ModelTestsSeed;

const SQL_ON = { raw: true, compiled: false };

function read(
  principal: Principal,
  options: Partial<Parameters<typeof createModelTestsService>[0]> = {},
) {
  const id = randomUUID();
  requests.push(id);
  return createModelTestsService({
    pool: fixture.pool,
    catalog: fixture.datasetCatalog,
    authorizer,
    audit,
    gitSha: fixture.gitSha,
    publicDemo: false,
    testIdKey: TEST_ID_KEY,
    ...options,
  })(principal, seed.model, 10, id);
}

/** A signed-in person in the browser, where the screen reads the tab. */
const browser = (roles: string[]): Principal => ({
  ...person(roles),
  via: "browser",
  client_id: null,
});

const testOf = (answer: ModelTestsAnswer, id: string) =>
  answer.tests.find(
    (test) => test.id === id || test.id === opaqueTestId(TEST_ID_KEY, id),
  );
const sqlOf = (answer: ModelTestsAnswer, id: string) =>
  testOf(answer, id)?.code;

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  seed = await seedModelTests(fixture);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T13:04:02.000Z",
    results: every(seed, "pass"),
    published: "2100-01-01T13:05:40.000Z",
  });
  await publishScope(fixture, seed, [fixture.sales, fixture.eu]);
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T14:03:11.000Z",
    results: seed.all.map((id) => [id, "fail", 37, `Got 37 results for ${id}`]),
  });
  const open = [fixture.sales, fixture.eu];
  await publishTestSql(fixture, seed.test.singular, {
    raw: `select id from {{ ref('${seed.model}') }} where amount < 0`,
    compiled: `select id from marts.${seed.model} where amount < 0`,
    datasets: open,
    reviewed: true,
  });
  await publishTestSql(fixture, seed.test.idUnique, {
    raw: `select id from {{ ref('${seed.model}') }} group by id having count(*) > 1`,
    datasets: open,
  });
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

it("shows each test's description at every level, the PII column's included", async () => {
  await describeTests(fixture, {
    [seed.test.singular]: "No order has a negative amount.",
    [seed.test.email]: "Every order names a contact address.",
  });
  for (const principal of [browser(["admin"]), browser(["viewer"])]) {
    const answer = await read(principal);
    expect(testOf(answer, seed.test.singular)?.description).toBe(
      "No order has a negative amount.",
    );
    // The test stays at status on the PII column; its words are its author's.
    expect(testOf(answer, seed.test.email)).toMatchObject({
      description: "Every order names a contact address.",
      arguments: null,
      latest: { failures: null, message: null },
    });
    expect(testOf(answer, seed.test.idNotNull)?.description).toBeNull();
  }
});

it("serves no SQL unless the project publishes model SQL", async () => {
  const off = await read(browser(["admin"]));
  expect(off.tests.every((test) => test.code === null)).toBe(true);
  expect(JSON.stringify(off)).not.toContain("amount < 0");
  const on = await read(browser(["admin"]), { publishSql: SQL_ON });
  expect(sqlOf(on, seed.test.singular)).toEqual({
    raw_code: `select id from {{ ref('${seed.model}') }} where amount < 0`,
    compiled_code: null,
  });
  expect(sqlOf(on, seed.test.idUnique)?.raw_code).toContain("having count(*)");
  // A test the catalog published nothing for has none.
  expect(sqlOf(on, seed.test.idNotNull)).toBeNull();
});

it("serves compiled SQL only when the project and the row both allow it", async () => {
  const compiled = { raw: true, compiled: true };
  const answer = await read(browser(["admin"]), { publishSql: compiled });
  expect(sqlOf(answer, seed.test.singular)?.compiled_code).toBe(
    `select id from marts.${seed.model} where amount < 0`,
  );
  await fixture.db.query(
    "update catalog_dbt_test_sql set compiled_reviewed = false, compiled_code = null where test_id = $1",
    [seed.test.singular],
  );
  const unreviewed = await read(browser(["admin"]), { publishSql: compiled });
  expect(sqlOf(unreviewed, seed.test.singular)?.compiled_code).toBeNull();
});

it("serves no SQL to MCP, service accounts, anonymous callers outside the demo, or impersonation", async () => {
  const mcp = await read(person(["admin"]), { publishSql: SQL_ON });
  expect(mcp.tests.every((test) => test.code === null)).toBe(true);
  const anonymous: Principal = {
    kind: "anonymous",
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  // The sample deployment serves only rows the catalog published for it.
  const demo = await read(anonymous, { publishSql: SQL_ON, publicDemo: true });
  expect(demo.tests.every((test) => test.code === null)).toBe(true);
  await fixture.db.query(
    "update catalog_dbt_test_sql set public_demo = true where test_id = $1",
    [seed.test.singular],
  );
  const sample = await read(anonymous, {
    publishSql: SQL_ON,
    publicDemo: true,
  });
  expect(sqlOf(sample, seed.test.singular)?.raw_code).toContain("amount < 0");
  expect(sqlOf(sample, seed.test.singular)?.compiled_code).toContain(
    `marts.${seed.model}`,
  );
  // A row the sample did not publish stays with signed-in readers.
  expect(sqlOf(sample, seed.test.idUnique)).toBeNull();
  const impersonated: Principal = {
    ...browser(["admin"]),
    impersonation: {
      id: randomUUID(),
      actor_person_id: randomUUID(),
      actor_session_id: randomUUID(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  await expect(read(impersonated, { publishSql: SQL_ON })).rejects.toThrow();
});

it("serves a test's SQL only to a reader who may describe every dataset it requires", async () => {
  await fixture.db.query(
    "update catalog_dbt_test_sql set required_datasets = $2 where test_id = $1",
    [seed.test.singular, [fixture.sales, fixture.eu, fixture.finance]],
  );
  const viewer = await read(browser(["viewer"]), { publishSql: SQL_ON });
  expect(sqlOf(viewer, seed.test.singular)).toBeNull();
  expect(sqlOf(viewer, seed.test.idUnique)?.raw_code).toContain("count(*)");
  const member = await read(browser(["viewer", "finance_viewer"]), {
    publishSql: SQL_ON,
  });
  expect(sqlOf(member, seed.test.singular)?.raw_code).toContain("amount < 0");
});

it("serves no SQL over a dataset with row rules, in the deployment or the catalog", async () => {
  const ruled = await read(browser(["admin"]), {
    publishSql: SQL_ON,
    catalog: {
      ...fixture.datasetCatalog,
      rowRules: (name) =>
        name === fixture.eu ? [{ field: "region", attribute: "region" }] : [],
    },
  });
  expect(ruled.tests.every((test) => test.code === null)).toBe(true);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"row_scoped\":true}' where id = $1",
    [`dataset:${fixture.eu}`],
  );
  const scoped = await read(browser(["admin"]), { publishSql: SQL_ON });
  expect(scoped.tests.every((test) => test.code === null)).toBe(true);
});

it("serves no SQL from another commit's catalog", async () => {
  await fixture.db.query(
    "update catalog_dbt_test_sql set git_sha = $2 where test_id = $1",
    [seed.test.singular, "f".repeat(40)],
  );
  const answer = await read(browser(["admin"]), { publishSql: SQL_ON });
  expect(sqlOf(answer, seed.test.singular)).toBeNull();
  const other = await read(browser(["admin"]), {
    publishSql: SQL_ON,
    gitSha: "e".repeat(40),
  });
  expect(other.tests.every((test) => test.code === null)).toBe(true);
});

it("keeps back SQL that names a PII, hidden or restricted column, or a PII model", async () => {
  const named = {
    pii: `select id from {{ ref('${seed.model}') }} where email = 'a@example.com'`,
    hidden: `select id from {{ ref('${seed.model}') }} where secret is null`,
    restricted: `select id from {{ ref('${seed.model}') }} where cost < 0`,
  };
  await fixture.db.query(
    "update catalog_dbt_test_sql set raw_code = $2 where test_id = $1",
    [seed.test.singular, named.pii],
  );
  const pii = await read(browser(["admin"]), { publishSql: SQL_ON });
  expect(sqlOf(pii, seed.test.singular)).toBeNull();
  expect(JSON.stringify(pii)).not.toContain("a@example.com");
  await fixture.db.query(
    "update catalog_dbt_test_sql set raw_code = $2 where test_id = $1",
    [seed.test.singular, named.hidden],
  );
  expect(
    sqlOf(
      await read(browser(["admin"]), { publishSql: SQL_ON }),
      seed.test.singular,
    ),
  ).toBeNull();
  await fixture.db.query(
    "update catalog_dbt_test_sql set raw_code = $2 where test_id = $1",
    [seed.test.singular, named.restricted],
  );
  expect(
    sqlOf(
      await read(browser(["viewer"]), { publishSql: SQL_ON }),
      seed.test.singular,
    ),
  ).toBeNull();
  expect(
    sqlOf(
      await read(browser(["viewer", "finance_viewer"]), { publishSql: SQL_ON }),
      seed.test.singular,
    )?.raw_code,
  ).toBe(named.restricted);
  // A model marked PII keeps back every SQL that names it.
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"pii\":true}' where id = $1",
    [`dbt_model:${seed.model}`],
  );
  const model = await read(browser(["admin"]), { publishSql: SQL_ON });
  expect(model.tests.every((test) => test.code === null)).toBe(true);
});

it("keeps back SQL that names a column the lineage check flags, for everyone", async () => {
  await fixture.db.query(
    "update catalog_dbt_test_sql set raw_code = $2 where test_id = $1",
    [
      seed.test.singular,
      `select id from {{ ref('${seed.model}') }} where status = 'refunded'`,
    ],
  );
  expect(
    sqlOf(
      await read(browser(["admin"]), { publishSql: SQL_ON }),
      seed.test.singular,
    )?.raw_code,
  ).toContain("refunded");
  await recordTestRun(fixture, seed, {
    at: "2100-01-01T15:04:02.000Z",
    results: every(seed, "pass"),
    published: "2100-01-01T15:05:40.000Z",
    lineage: {
      [`dbt_column:${seed.model}.status`]: {
        pii: {
          code: "policy_tags.lineage_untagged",
          origin: "shop.orders.email",
          suggestion: `mb tags apply pii ${seed.model}.status`,
        },
      },
    },
  });
  const flagged = await read(browser(["admin"]), { publishSql: SQL_ON });
  expect(sqlOf(flagged, seed.test.singular)).toBeNull();
  expect(JSON.stringify(flagged)).not.toContain("refunded");
  expect(flagged.withheld_fields?.map((field) => field.field)).toContain(
    "status",
  );
  // A test whose SQL names no flagged column keeps its SQL.
  expect(sqlOf(flagged, seed.test.idUnique)?.raw_code).toContain("count(*)");
});

/** The singular test's published SQL as a reader gets it, from `raw` alone. */
async function readsRaw(raw: string, roles = ["admin"]) {
  await fixture.db.query(
    "update catalog_dbt_test_sql set raw_code = $2, compiled_code = null, compiled_reviewed = false where test_id = $1",
    [seed.test.singular, raw],
  );
  const answer = await read(browser(roles), { publishSql: SQL_ON });
  return { answer, sql: sqlOf(answer, seed.test.singular) };
}

it("keeps back SQL over a source that names a PII, hidden, restricted or masked raw column", async () => {
  const schema = `raw_${fixture.prefix}`;
  const open = [fixture.sales, fixture.eu];
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'raw_table', 'raw', 'contacts', '{}', $2)`,
    [`raw_table:${schema}.contacts`, open],
  );
  for (const [column, attrs, datasets] of [
    ["person_id", {}, open],
    ["email", { pii: true }, open],
    ["tax_number", { hidden: true }, open],
    ["salary", {}, [fixture.finance]],
    ["phone", { policy_tags: ["undeclared"] }, open],
    ["Home Address", { pii: true }, open],
  ] as const)
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'raw_column', 'raw', $2, $3, $4)`,
      [
        `raw_column:${schema}.contacts.${column}`,
        column,
        JSON.stringify(attrs),
        datasets,
      ],
    );
  // A source() may name its table otherwise than the warehouse does.
  const over = (condition: string) =>
    `select 1 from {{ source('crm', 'people') }} where ${condition}`;
  const plain = over("person_id is null");
  expect((await readsRaw(plain)).sql?.raw_code).toBe(plain);
  for (const condition of [
    "email = 'a@example.com'",
    "tax_number is null",
    '"Home Address" is null',
  ]) {
    const { answer, sql } = await readsRaw(over(condition));
    expect(sql, condition).toBeNull();
    expect(JSON.stringify(answer)).not.toContain(condition);
  }
  expect((await readsRaw(plain, ["viewer"])).sql?.raw_code).toBe(plain);
  // A tag masked for the reader; nobody gave a viewer its unmask.
  expect((await readsRaw(over("phone is null"), ["viewer"])).sql).toBeNull();
  const salary = over("salary < 0");
  expect((await readsRaw(salary, ["viewer"])).sql).toBeNull();
  expect(
    (await readsRaw(salary, ["viewer", "finance_viewer"])).sql?.raw_code,
  ).toBe(salary);
  // The relation written out, with no source() call.
  expect(
    (await readsRaw(`select 1 from ${schema}.contacts where email is null`))
      .sql,
  ).toBeNull();
});

it("keeps back SQL that names a masked column, or one whose name is more than a word", async () => {
  const over = (condition: string) =>
    `select id from {{ ref('${seed.model}') }} where ${condition}`;
  const status = over("status is null");
  expect((await readsRaw(status, ["viewer"])).sql?.raw_code).toBe(status);
  await fixture.db.query(
    'update catalog_node set attrs = attrs || \'{"policy_tags":["undeclared"]}\' where id = $1',
    [`dbt_column:${seed.model}.status`],
  );
  expect((await readsRaw(status, ["viewer"])).sql).toBeNull();
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'e-mail address', '{"pii": true}', $2)`,
    [`dbt_column:${seed.model}.e-mail address`, [fixture.sales, fixture.eu]],
  );
  expect((await readsRaw(over('"E-Mail Address" is null'))).sql).toBeNull();
  const other = over("amount < 0");
  expect((await readsRaw(other)).sql?.raw_code).toBe(other);
});
