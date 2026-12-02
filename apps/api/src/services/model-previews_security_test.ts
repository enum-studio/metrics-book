import { datasetAttributes } from "../../test/project-catalog.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { person } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createModelPreviews } from "./model-previews.js";
import type { DatasetCatalog } from "./query.js";

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const sha = "2".repeat(40);
const run = randomUUID();
const sync = randomUUID();
const model = "preview_orders";
const sample = "preview_sample_orders";
const sales = "preview_sales";
const finance = "preview_finance";
const catalog: DatasetCatalog = {
  names: () => [sales, finance],
  rowRules: () => [],
  attributes: (name) =>
    Promise.resolve(
      datasetAttributes(
        name === finance ? ["domain:finance"] : ["domain:sales"],
      ),
    ),
};
const privateResponse = {
  columns: ["status", "value"],
  rows: [["pending", null]],
};

beforeAll(async () => {
  await owner.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$2,'passed')",
    [run, sha],
  );
  await owner.query(
    `insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail)
     values($1::uuid,'publish','publish',now(),0,'passed',jsonb_build_object('run_id',$1::uuid::text))`,
    [run],
  );
  await owner.query(
    "insert into catalog_sync(id,run_id,git_sha,status,finished_at) values($1,$2,$3,'passed',now())",
    [sync, run, sha],
  );
  await owner.query(
    `insert into catalog_node(id,kind,layer,name,attrs)
       values('dbt_model:'||$1::text,'dbt_model','mart',$1::text,'{}'),
             ('dataset:'||$2::text,'dataset','semantic',$2::text,'{"row_scoped":false}'),
             ('dataset:'||$3::text,'dataset','semantic',$3::text,'{"row_scoped":false}'),
             ('dbt_model:'||$4::text,'dbt_model','mart',$4::text,'{}'),
             -- A stored column with no catalog node is withheld, so each has one.
             ('dbt_column:'||$1::text||'.status','dbt_column','mart','status','{}'),
             ('dbt_column:'||$1::text||'.value','dbt_column','mart','value','{}'),
             ('dbt_column:'||$4::text||'.status','dbt_column','mart','status','{}')`,
    [model, sales, finance, sample],
  );
  await jobs.query(
    `insert into catalog_model_preview(model_id,sync_id,publication_run_id,datasets,synthetic,relation,body)
     values('dbt_model:'||$1,$2,$3,$4,false,'{}',$5)`,
    [model, sync, run, [sales, finance], privateResponse],
  );
  await jobs.query(
    `insert into catalog_model_preview(model_id,sync_id,publication_run_id,datasets,synthetic,relation,body)
     values('dbt_model:'||$1,$2,$3,$4,true,'{}',$5)`,
    [sample, sync, run, [sales], { columns: ["status"], rows: [] }],
  );
});

it("serves an approved raw table against its complete dataset scope", async () => {
  const table = "raw_shop.orders";
  await owner.query(
    `insert into catalog_node(id,kind,layer,name,attrs)
       values($1,'raw_table','raw','orders','{}'),
             ('raw_column:'||$2||'.status','raw_column','raw','status','{}'),
             ('raw_column:'||$2||'.value','raw_column','raw','value','{}')`,
    [`raw_table:${table}`, table],
  );
  await jobs.query(
    `insert into catalog_model_preview(model_id,sync_id,publication_run_id,datasets,synthetic,relation,body)
     values($1,$2,$3,$4,true,'{"raw":true}',$5)`,
    [`raw_table:${table}`, sync, run, [sales, finance], privateResponse],
  );
  const reader = person(["viewer", "finance_viewer"]);
  const request = randomUUID();
  const service = previews();
  expect(await service.get(reader, table, request, "raw_table")).toMatchObject(
    privateResponse,
  );
  expect(
    (
      await owner.query(
        "select resource_id,decision from audit_event where request_id=$1",
        [request],
      )
    ).rows,
  ).toEqual([{ resource_id: `raw_table:${table}:preview`, decision: "allow" }]);
  await expect(
    service.get(person(["viewer"]), table, randomUUID(), "raw_table"),
  ).rejects.toMatchObject({ status: 404 });
  await expect(service.get(reader, table, randomUUID())).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    previews({ allowAnonymous: false }).get(
      { ...reader, kind: "anonymous" },
      table,
      randomUUID(),
      "raw_table",
    ),
  ).rejects.toMatchObject({ status: 404 });
  await owner.query(
    `update catalog_node set attrs='{"hidden":true}' where id=$1`,
    [`raw_table:${table}`],
  );
  await expect(
    service.get(reader, table, randomUUID(), "raw_table"),
  ).rejects.toMatchObject({ status: 404 });
});

afterAll(async () => {
  await Promise.all([owner.end(), api.end(), auditPool.end(), jobs.end()]);
});

function previews(
  options: Partial<Parameters<typeof createModelPreviews>[0]> = {},
) {
  return createModelPreviews({
    pool: api,
    audit,
    gitSha: sha,
    authorizer,
    catalog,
    allowAnonymous: true,
    ...options,
  });
}

it("requires every contributing dataset, writes audit and keeps payload private from jobs", async () => {
  const reader = person(["viewer", "finance_viewer"]);
  const request = randomUUID();
  const service = previews();
  expect(await service.get(reader, model, request)).toMatchObject(
    privateResponse,
  );
  const { rows } = await owner.query(
    "select action,decision,status,rows::int from audit_event where request_id=$1",
    [request],
  );
  expect(rows).toEqual([
    { action: "query", decision: "allow", status: "passed", rows: 1 },
  ]);
  const viewer = person(["viewer"]);
  for (const requested of [model, "not_present"]) {
    await expect(
      service.get(viewer, requested, randomUUID()),
    ).rejects.toMatchObject({
      status: 404,
      code: "model_preview_not_found",
    });
  }
  await expect(
    jobs.query("select body from catalog_model_preview"),
  ).rejects.toMatchObject({
    code: "42501",
  });
});

it("fails closed for row scope, a different catalog, active publication or anonymous private rows", async () => {
  const reader = person(["viewer", "finance_viewer"]);
  const absent = { status: 404, code: "model_preview_not_found" };
  const scoped: DatasetCatalog = {
    ...catalog,
    rowRules: () => [{ field: "orders.country", attribute: "countries" }],
  };
  await expect(
    previews({ catalog: scoped }).get(reader, model, randomUUID()),
  ).rejects.toMatchObject(absent);
  await expect(
    previews({ gitSha: "3".repeat(40) }).get(reader, model, randomUUID()),
  ).rejects.toMatchObject(absent);
  await expect(
    previews().get({ ...reader, kind: "anonymous" }, model, randomUUID()),
  ).rejects.toMatchObject(absent);
  expect(
    await previews().get(
      { ...reader, kind: "anonymous" },
      sample,
      randomUUID(),
    ),
  ).toMatchObject({ columns: ["status"], rows: [] });

  const builder = await owner.connect();
  try {
    await builder.query(
      "select pg_advisory_lock_shared(hashtext('metrics_book.build'))",
    );
    expect(await previews().get(reader, model, randomUUID())).toMatchObject(
      privateResponse,
    );
    await builder.query(
      "select pg_advisory_unlock_shared(hashtext('metrics_book.build'))",
    );
    await builder.query(
      "select pg_advisory_lock(hashtext('metrics_book.build'))",
    );
    await expect(
      previews().get(reader, model, randomUUID()),
    ).rejects.toMatchObject({
      status: 503,
      code: "model_material_busy",
      retryAfter: 1,
    });
  } finally {
    await builder.query(
      "select pg_advisory_unlock(hashtext('metrics_book.build'))",
    );
    builder.release();
  }
});

it("exposes no model data when the audit write fails", async () => {
  const broken = previews({
    audit: { record: () => Promise.reject(new Error("unavailable")) },
  });
  await expect(
    broken.get(person(["viewer", "finance_viewer"]), model, randomUUID()),
  ).rejects.toMatchObject({
    status: 503,
    code: "unavailable",
  });
});

it("refuses cached rows when the serving run and current catalog have different source SHAs", async () => {
  await owner.query("update run set git_sha=$2 where id=$1", [
    run,
    "3".repeat(40),
  ]);
  try {
    await expect(
      previews().get(person(["viewer", "finance_viewer"]), model, randomUUID()),
    ).rejects.toMatchObject({ status: 404, code: "model_preview_not_found" });
  } finally {
    await owner.query("update run set git_sha=$2 where id=$1", [run, sha]);
  }
});
