import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createModelSqlService } from "../services/model-sql.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const requests: string[] = [];
let fixture: Fixture;

function requestId() {
  const id = randomUUID();
  requests.push(id);
  return id;
}

function service(
  options: Partial<Parameters<typeof createModelSqlService>[0]> = {},
) {
  return createModelSqlService({
    pool: fixture.db,
    datasets: fixture.datasetCatalog,
    authorizer,
    audit,
    gitSha: fixture.gitSha,
    privateEnabled: true,
    privateCompiledEnabled: true,
    publicDemo: false,
    ...options,
  });
}

function name() {
  return fixture.id.martSales.slice("dbt_model:".length);
}

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"row_scoped\":false}' where id = any($1::text[])",
    [
      [
        `dataset:${fixture.sales}`,
        `dataset:${fixture.finance}`,
        `dataset:${fixture.eu}`,
      ],
    ],
  );
  await fixture.db.query(
    "insert into catalog_model_sql (model_id, git_sha, required_datasets, public_demo, compiled_reviewed, raw_code, compiled_code) values ($1,$2,$3,false,true,'raw sentinel','compiled sentinel')",
    [fixture.id.martSales, fixture.gitSha, [fixture.sales, fixture.finance]],
  );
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

it("requires full contributor describe authority and audits protected reads", async () => {
  const allowed = requestId();
  const denied = requestId();
  const load = service();
  await expect(
    load(person(["sales_viewer"]), name(), denied),
  ).rejects.toMatchObject({
    code: "node_not_found",
  });
  await expect(load(person(["admin"]), name(), allowed)).resolves.toEqual({
    name: name(),
    git_sha: fixture.gitSha,
    raw_code: "raw sentinel",
    compiled_code: "compiled sentinel",
  });
  await expect(
    service({ privateCompiledEnabled: false })(
      person(["admin"]),
      name(),
      requestId(),
    ),
  ).resolves.toMatchObject({ raw_code: "raw sentinel", compiled_code: null });
  const { rows } = await migrator.query(
    "select request_id, decision, resource_kind from audit_event where request_id = any($1::uuid[])",
    [[allowed, denied]],
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      { request_id: allowed, decision: "allow", resource_kind: "model_sql" },
      { request_id: denied, decision: "deny", resource_kind: "model_sql" },
    ]),
  );
});

it("masks unproven or row-scoped catalog state and requires both public demo locks", async () => {
  const admin = person(["admin"]);
  const anonymous = { ...admin, kind: "anonymous" as const, id: "anonymous" };
  const denied = { code: "node_not_found" };
  const disablePrivate = { privateEnabled: false };
  await expect(
    service(disablePrivate)(admin, name(), requestId()),
  ).rejects.toMatchObject(denied);
  await expect(
    service({ gitSha: "0".repeat(40) })(admin, name(), requestId()),
  ).rejects.toMatchObject(denied);
  await expect(
    service({ datasets: { ...fixture.datasetCatalog, rowRules: undefined } })(
      admin,
      name(),
      requestId(),
    ),
  ).rejects.toMatchObject(denied);
  await expect(
    service({ publicDemo: true })(anonymous, name(), requestId()),
  ).rejects.toMatchObject(denied);
  await fixture.db.query(
    "update catalog_model_sql set public_demo = true, compiled_reviewed = false where model_id = $1",
    [fixture.id.martSales],
  );
  await expect(service()(anonymous, name(), requestId())).rejects.toMatchObject(
    denied,
  );
  await expect(
    service({ publicDemo: true })(anonymous, name(), requestId()),
  ).resolves.toMatchObject({
    raw_code: "raw sentinel",
    compiled_code: "compiled sentinel",
  });
  for (const attributes of [
    {},
    { row_scoped: true },
    { row_scoped: false, hidden: true },
  ]) {
    await fixture.db.query("update catalog_node set attrs = $2 where id = $1", [
      `dataset:${fixture.finance}`,
      attributes,
    ]);
    await expect(service()(admin, name(), requestId())).rejects.toMatchObject(
      denied,
    );
  }
});
