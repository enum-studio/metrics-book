import { datasetAttributes } from "../../test/project-catalog.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { person } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createModelProfiles } from "./model-profiles.js";
import type { DatasetCatalog } from "./query.js";

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const sha = "9".repeat(40);
const run = randomUUID();
const sync = randomUUID();
const model = "profile_orders";
const demoModel = "profile_demo_orders";
const sales = "profile_sales";
const finance = "profile_finance";
const datasets = [sales, finance];
const columns = ["status"];
const measured = {
  row_count: 4,
  sample_limit: 10_000,
  sampled: false,
  columns: [
    { name: "status", null_count: 1, non_null_count: 3, distinct_count: 2 },
  ],
};
const catalog: DatasetCatalog = {
  names: () => datasets,
  rowRules: () => [],
  attributes: (name) =>
    Promise.resolve(
      datasetAttributes(
        name === finance ? ["domain:finance"] : ["domain:sales"],
      ),
    ),
};
const service = (allowAnonymous = true) =>
  createModelProfiles({
    pool: api,
    audit,
    gitSha: sha,
    authorizer,
    catalog,
    allowAnonymous,
  });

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
             ('dbt_column:'||$4::text||'.status','dbt_column','mart','status','{}')`,
    [model, sales, finance, demoModel],
  );
  await jobs.query(
    `insert into catalog_model_preview(model_id,sync_id,publication_run_id,datasets,synthetic,relation,body)
     values('dbt_model:'||$1,$2,$3,$4,false,'{}',$5),
     ('dbt_model:'||$6,$2,$3,$7,true,'{}',$8)`,
    [
      model,
      sync,
      run,
      datasets,
      { columns, rows: [["private value"]] },
      demoModel,
      [sales],
      { columns, rows: [] },
    ],
  );
});

afterAll(async () => {
  await Promise.all([owner.end(), api.end(), auditPool.end(), jobs.end()]);
});

it("reparses profile check constraints exactly as backup restore does", async () => {
  const connection = await owner.connect();
  const definitions = () =>
    connection.query<{ definition: string; rebuild: string }>(`
    select pg_get_constraintdef(oid) as definition,
           format('alter table %s drop constraint %I; alter table %s add constraint %I %s',
                  conrelid::regclass, conname, conrelid::regclass, conname, pg_get_constraintdef(oid)) as rebuild
      from pg_constraint
     where conrelid in (
       'public.catalog_demo_profile_binding'::regclass, 'public.catalog_model_profile'::regclass,
       'public.catalog_model_profile_history'::regclass, 'public.job_request'::regclass
     )
       and contype='c'
       and conname ~ '^(catalog_(demo_profile_binding|model_profile|model_profile_history)|job_request_model_profile)_'
     order by conname
  `);
  try {
    await connection.query("begin");
    const before = await definitions();
    expect(before.rows).toHaveLength(10);
    for (const { rebuild } of before.rows) await connection.query(rebuild);
    expect((await definitions()).rows).toEqual(before.rows);
  } finally {
    await connection.query("rollback");
    connection.release();
  }
});

it("serves every approved synthetic profile column, including raw tables, without granting row previews or write access", async () => {
  const rawTable = "raw_sample_ecommerce.profile_orders";
  const rawId = `raw_table:${rawTable}`;
  const otherRawTable = "raw_shop.profile_orders";
  const otherRawId = `raw_table:${otherRawTable}`;
  const wide = Array.from(
    { length: 14 },
    (_, index) => `column_${String(index)}`,
  );
  const body = {
    row_count: 3,
    sampled: false,
    sample_limit: 10_000,
    columns: wide.map((name, index) => ({
      name,
      null_count: 0,
      non_null_count: 3,
      distinct_count: 2,
      ...(index === 0
        ? {
            classification: {
              role: "float",
              reason: "physical_type",
              version: 2,
            },
            numeric_distribution: {
              min: "1",
              p25: "1",
              median: "1",
              p75: "2",
              max: "2",
              buckets: [
                { upper: "1", count: 2 },
                { upper: "2", count: 1 },
              ],
            },
          }
        : {}),
      ...(index === 1
        ? {
            classification: {
              role: "date",
              reason: "physical_type",
              version: 2,
            },
            temporal_distribution: {
              min: "2026-11-01",
              max: "2026-11-02",
              grain: "day",
              buckets: [
                { start: "2026-11-01", count: 2 },
                { start: "2026-11-02", count: 1 },
              ],
            },
          }
        : {}),
    })),
  };
  await owner.query(
    "insert into catalog_node(id,kind,layer,name,attrs) values($1,'raw_table','raw','profile_orders','{}'),($2,'raw_table','raw','profile_orders','{}')",
    [rawId, otherRawId],
  );
  for (const [index, name] of wide.entries()) {
    await owner.query(
      "insert into catalog_node(id,kind,layer,name,attrs) values($1,'raw_column','raw',$2,$3)",
      [
        `raw_column:${rawTable}.${name}`,
        name,
        { dlt_type: ["double", "date"][index] ?? "text" },
      ],
    );
  }
  const relation = {
    columns: wide,
    schema: "raw_sample_ecommerce",
    alias: "profile_orders",
    raw: true,
    mart: false,
    full_profile: true,
  };
  const bind = (id: string, descriptor: object) =>
    jobs.query(
      "insert into catalog_demo_profile_binding(model_id,sync_id,publication_run_id,datasets,columns,relation) values($1,$2,$3,$4,$5,$6)",
      [id, sync, run, datasets, wide, descriptor],
    );
  for (const mismatched of [
    { alias: "other_orders" },
    { schema: "raw_shop" },
    { raw: false },
    { mart: true },
    { raw: "true" },
    { mart: null },
  ]) {
    await expect(
      bind(rawId, { ...relation, ...mismatched }),
    ).rejects.toMatchObject({
      constraint: "catalog_demo_profile_binding_relation_check",
    });
  }
  await expect(bind(otherRawId, relation)).rejects.toMatchObject({
    constraint: "catalog_demo_profile_binding_model_check",
  });
  await bind(rawId, relation);
  const save = (id: string, synthetic: boolean) =>
    jobs.query(
      "insert into catalog_model_profile(model_id,publication_run_id,datasets,columns,body,synthetic) values($1,$2,$3,$4,$5,$6)",
      [id, run, datasets, wide, body, synthetic],
    );
  await expect(save("dbt_model:too_wide_private", false)).rejects.toMatchObject(
    {
      constraint: "catalog_model_profile_scope_check",
    },
  );
  await expect(save(rawId, false)).rejects.toMatchObject({
    constraint: "catalog_model_profile_model_check",
  });
  await expect(save(otherRawId, true)).rejects.toMatchObject({
    constraint: "catalog_model_profile_model_check",
  });
  await save(rawId, true);
  await expect(
    api.query("select relation from catalog_demo_profile_binding"),
  ).rejects.toMatchObject({
    code: "42501",
  });
  const rowPreview = await api.query(
    "select 1 from catalog_model_preview where model_id=$1",
    [rawId],
  );
  expect(rowPreview.rowCount).toBe(0);
  const member = person(["viewer", "finance_viewer"]);
  const viewer = person(["viewer"]);
  const demo = { ...member, id: "anonymous", kind: "anonymous" as const };
  const receipt = randomUUID();
  const profiles = service();
  await expect(
    profiles.get(demo, otherRawTable, randomUUID(), "raw_table"),
  ).rejects.toMatchObject({ status: 404 });
  for (const principal of [demo, member]) {
    const answer = await profiles.get(
      principal,
      rawTable,
      receipt,
      "raw_table",
    );
    expect(answer).toMatchObject({
      can_request: false,
      pending: false,
      status: "passed",
      profile: body,
    });
    expect(answer.profile?.columns[0]?.data_type).toBe("double");
    expect(answer.profile?.columns[1]?.data_type).toBe("date");
  }
  expect(
    (
      await owner.query<{ count: number }>(
        "select count(*)::int as count from audit_event where request_id=$1 and resource_id=$2",
        [receipt, `${rawId}:profile`],
      )
    ).rows[0]?.count,
  ).toBe(2);
  await expect(
    profiles.get(viewer, rawTable, randomUUID(), "raw_table"),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    service(false).get(member, rawTable, randomUUID(), "raw_table"),
  ).rejects.toMatchObject({ status: 404 });
  await owner.query(
    "update catalog_node set attrs='{\"pii\":true}' where id=$1",
    [`raw_column:${rawTable}.column_13`],
  );
  await expect(
    profiles.get(demo, rawTable, randomUUID(), "raw_table"),
  ).rejects.toMatchObject({ status: 404 });
});

it("authorizes the entire model, coalesces work and preserves counts after a failed refresh", async () => {
  const member = person(["viewer", "finance_viewer"]);
  const viewer = person(["viewer"]);
  const demo = { ...viewer, id: "anonymous", kind: "anonymous" as const };
  const profile = service();
  const receipt = randomUUID();
  const missing = { status: 404, code: "model_profile_not_found" };
  await expect(profile.get(viewer, model, randomUUID())).rejects.toMatchObject(
    missing,
  );
  await expect(
    profile.request(demo, demoModel, randomUUID()),
  ).rejects.toMatchObject(missing);
  await expect(profile.get(demo, model, randomUUID())).rejects.toMatchObject(
    missing,
  );
  expect(await profile.get(demo, demoModel, randomUUID())).toEqual({
    can_request: false,
    pending: false,
    status: "never",
    profile: null,
  });
  await expect(
    profile.get({ ...member, kind: "service_account" }, model, randomUUID()),
  ).rejects.toMatchObject(missing);
  await owner.query(
    'insert into "user"(id,name,email,provider) values($1,$2,$3,$4)',
    [member.id, "Profile tester", `${member.id}@test.invalid`, "test"],
  );
  await expect(
    profile.request(
      {
        ...member,
        kind: "service_account",
        via: "alert_test",
        alert_test: { actor: member, request_id: randomUUID() },
      },
      model,
      randomUUID(),
    ),
  ).rejects.toMatchObject(missing);
  const builder = await owner.connect();
  try {
    await builder.query(
      "select pg_advisory_lock_shared(hashtext('metrics_book.build'))",
    );
    expect(await profile.get(member, model, randomUUID())).toMatchObject({
      can_request: true,
    });
    await builder.query(
      "select pg_advisory_unlock_shared(hashtext('metrics_book.build'))",
    );
    await builder.query(
      "select pg_advisory_lock(hashtext('metrics_book.build'))",
    );
    await expect(
      profile.get(member, model, randomUUID()),
    ).rejects.toMatchObject({ status: 503, code: "model_material_busy" });
    await expect(
      profile.request(member, model, randomUUID()),
    ).rejects.toMatchObject({ status: 503, code: "model_material_busy" });
  } finally {
    await builder.query(
      "select pg_advisory_unlock(hashtext('metrics_book.build'))",
    );
    builder.release();
  }
  const asked = await profile.request(member, model, receipt);
  expect(asked).toEqual({ pending: true });
  expect(await profile.request(member, model, randomUUID())).toEqual(asked);
  const queued = await owner.query<{
    id: string;
    args: unknown;
    trigger: string;
  }>("select id,args,trigger from job_request where job='model_profiles'");
  expect(queued.rows).toEqual([
    {
      id: queued.rows[0]?.id,
      args: { model_name: model, publication_run_id: run, sync_id: sync },
      trigger: "manual",
    },
  ]);
  expect(await profile.get(member, model, randomUUID())).toEqual({
    can_request: true,
    pending: true,
    status: "pending",
    profile: null,
  });
  const recorded = await owner.query(
    "select action,decision,status from audit_event where request_id=$1",
    [receipt],
  );
  expect(recorded.rows).toEqual([
    { action: "query", decision: "allow", status: "queued" },
  ]);

  const failure = randomUUID();
  await owner.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'model_profiles','manual',$2,'failed')",
    [failure, sha],
  );
  await owner.query(
    "update job_request set run_id=$1,taken_at=now(),completed_at=now() where job='model_profiles'",
    [failure],
  );
  await jobs.query(
    `insert into catalog_model_profile(model_id,publication_run_id,datasets,columns,body,synthetic)
     values('dbt_model:'||$1,$2,$3,$4,$5,false),('dbt_model:'||$6,$2,$7,$4,$5,false)`,
    [model, run, datasets, columns, measured, demoModel, [sales]],
  );
  expect((await profile.get(demo, demoModel, randomUUID())).profile).toBeNull();
  await jobs.query(
    "update catalog_model_profile set synthetic=true where model_id='dbt_model:'||$1",
    [demoModel],
  );
  expect(
    (await profile.get(demo, demoModel, randomUUID())).profile,
  ).toMatchObject(measured);
  const answer = await profile.get(member, model, randomUUID());
  expect(answer).toMatchObject({
    can_request: true,
    pending: false,
    status: "failed",
    profile: measured,
  });
  expect(answer.profile?.measured_at).toMatch(/Z$/u);
  expect(JSON.stringify(answer)).not.toContain("private value");
  await expect(
    api.query(
      "insert into catalog_model_profile(model_id,publication_run_id,datasets,columns,body,synthetic) values('dbt_model:other',$1,$2,$3,$4,false)",
      [run, datasets, columns, measured],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});

it("only compares authorized predecessor publications and preserves rollback provenance", async () => {
  const member = person(["viewer", "finance_viewer"]);
  const viewer = person(["viewer"]);
  const profile = service();
  const typed = {
    ...measured,
    row_count: 21,
    columns: [
      {
        ...measured.columns[0],
        null_count: 0,
        non_null_count: 21,
        classification: {
          role: "category",
          reason: "low_cardinality",
          version: 1,
        },
      },
    ],
  };
  const earlier = randomUUID();
  const later = randomUUID();
  const precedingSample = randomUUID();
  const mismatchedScope = randomUUID();
  await owner.query(
    `insert into run(id,job,trigger,git_sha,status)
     select id,'chain','manual',$5,'passed'
     from unnest(array[$1,$2,$3,$4]::uuid[]) id`,
    [earlier, later, precedingSample, mismatchedScope, sha],
  );
  await owner.query(
    `insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail)
     select p.id,'publish','publish',r.started_at + p.minutes * interval '1 minute',0,'passed',
       jsonb_build_object('run_id',p.id::text)
     from run_step r cross join (values ($2::uuid,-3),($3::uuid,1),($4::uuid,-2),($5::uuid,-1)) p(id,minutes)
     where r.run_id=$1 and r.kind='publish'`,
    [run, earlier, later, precedingSample, mismatchedScope],
  );
  for (const [id, scope, body] of [
    [earlier, datasets, typed],
    [later, datasets, typed],
    [run, datasets, typed],
    [mismatchedScope, [sales], typed],
  ]) {
    await jobs.query(
      `insert into catalog_model_profile(model_id,publication_run_id,datasets,columns,body,synthetic)
       values('dbt_model:'||$1,$2,$3,$4,$5,false)
       on conflict(model_id) do update set
         publication_run_id=excluded.publication_run_id,datasets=excluded.datasets,body=excluded.body`,
      [model, id, scope, columns, body],
    );
  }
  await owner.query(
    `insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail)
     select $1,'rollback','rollback',started_at + interval '2 minutes',0,'passed',
       jsonb_build_object('run_id',$1::uuid::text)
     from run_step where run_id=$1 and kind='publish'`,
    [run],
  );
  expect(await profile.get(member, model, randomUUID())).toMatchObject({
    profile: { ...typed, publication_run_id: run },
    comparison: {
      status: "comparable",
      previous: { ...typed, publication_run_id: earlier },
    },
  });
  await jobs.query(
    `update catalog_model_profile
     set datasets=$2,publication_run_id=$3,body=$4 where model_id='dbt_model:'||$1`,
    [
      model,
      datasets,
      precedingSample,
      { ...typed, row_count: 10_000, sampled: true },
    ],
  );
  expect(await profile.get(member, model, randomUUID())).toMatchObject({
    profile: { publication_run_id: run },
    comparison: {
      status: "incomparable",
      previous: { publication_run_id: precedingSample },
    },
  });
  const sensitive = {
    ...typed,
    columns: [
      {
        ...typed.columns[0],
        classification: {
          role: "structured_text",
          reason: "structured_shape",
          version: 1,
        },
        metrics: { format_match_count: 20 },
      },
    ],
  };
  await jobs.query(
    "update catalog_model_profile set publication_run_id=$2,body=$3 where model_id='dbt_model:'||$1",
    [model, run, sensitive],
  );
  const protectedColumn = (await profile.get(member, model, randomUUID()))
    .profile?.columns[0];
  expect(protectedColumn).toMatchObject({ statistics_suppressed: true });
  expect(protectedColumn).not.toHaveProperty("classification");
  expect(protectedColumn).not.toHaveProperty("metrics");
  const wrongColumn = {
    ...typed,
    columns: [{ ...typed.columns[0], name: "unapproved" }],
  };
  for (const publication of [precedingSample, run]) {
    await jobs.query(
      "update catalog_model_profile set publication_run_id=$2,body=$3 where model_id='dbt_model:'||$1",
      [model, publication, wrongColumn],
    );
    await expect(
      profile.get(member, model, randomUUID()),
    ).rejects.toMatchObject({
      status: 503,
    });
  }
  await expect(profile.get(viewer, model, randomUUID())).rejects.toMatchObject({
    status: 404,
  });
});

it("uses current label approval for current and previous profiles and suppresses small category remainders", async () => {
  const viewer = person(["viewer", "finance_viewer"]);
  const profile = service();
  const category = {
    ...measured,
    row_count: 30,
    columns: [
      {
        name: "status",
        null_count: 0,
        non_null_count: 30,
        distinct_count: 3,
        classification: {
          role: "category",
          reason: "declared_role",
          version: 1,
        },
        category_frequencies: {
          buckets: [
            { label: "Ready", count: 15 },
            { label: "Shipped", count: 10 },
            { count: 5 },
          ],
          other_count: 0,
        },
      },
    ],
  };
  const status = category.columns[0];
  if (status === undefined) throw new Error("Missing test column");
  const labelId = `dbt_column:${model}.status`;
  await owner.query(
    `insert into catalog_node(id,kind,layer,name,attrs)
    values ($1,'dbt_column','mart','status',$2)
    on conflict(id) do update set attrs=excluded.attrs`,
    [
      labelId,
      { profile_role: "category", profile_categories: ["Ready", "Shipped"] },
    ],
  );
  const preceding = randomUUID();
  await owner.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$2,'passed')",
    [preceding, sha],
  );
  await owner.query(
    `insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail)
     select $2,'publish','publish',started_at-interval '1 second',0,'passed',
       jsonb_build_object('run_id',$2::uuid::text)
     from run_step where run_id=$1 and kind='publish'`,
    [run, preceding],
  );
  const save = async (publication: string, body: object) =>
    jobs.query(
      `insert into catalog_model_profile(model_id,publication_run_id,datasets,columns,body,synthetic)
       values('dbt_model:'||$1,$2,$3,$4,$5,false)
       on conflict(model_id) do update set publication_run_id=excluded.publication_run_id,body=excluded.body`,
      [model, publication, datasets, columns, body],
    );
  await save(preceding, category);
  await save(run, category);
  const current = () => profile.get(viewer, model, randomUUID());
  expect(await current()).toMatchObject({
    profile: { columns: [status] },
    comparison: { status: "comparable", previous: { columns: [status] } },
  });
  await owner.query("update catalog_node set attrs=$2 where id=$1", [
    labelId,
    { profile_role: "category", profile_categories: ["Ready"] },
  ]);
  const omitted = await current();
  expect(omitted.profile?.columns[0]).not.toHaveProperty(
    "category_frequencies",
  );
  expect(omitted.comparison?.previous?.columns[0]).not.toHaveProperty(
    "category_frequencies",
  );

  for (const frequencies of [
    { buckets: [{ label: "Ready", count: 29 }], other_count: 1 },
    { buckets: [{ label: "Ready", count: 25 }, { count: 4 }], other_count: 1 },
    { buckets: [{ label: "Ready", count: 24 }, { count: 5 }], other_count: 1 },
  ]) {
    await save(run, {
      ...category,
      columns: [{ ...status, category_frequencies: frequencies }],
    });
    const column = (await current()).profile?.columns[0];
    expect(column).not.toHaveProperty("category_frequencies");
    expect(column).toMatchObject({ statistics_suppressed: true });
  }
});

it("returns numeric bins only for the current numeric field and a disclosure-safe population", async () => {
  const member = person(["viewer", "finance_viewer"]);
  const get = async () =>
    (await service().get(member, model, randomUUID())).profile?.columns[0];
  const columnId = `dbt_column:${model}.status`;
  const setColumn = (attrs: object) =>
    owner.query(
      "insert into catalog_node(id,kind,layer,name,attrs) values ($1,'dbt_column','mart','status',$2) on conflict(id) do update set attrs=excluded.attrs",
      [columnId, attrs],
    );
  const distribution = {
    min: "0.01",
    p25: "0.01",
    median: "0.01",
    p75: "2.10",
    max: "2.10",
    buckets: [
      { upper: "0.01", count: 10 },
      { upper: "2.10", count: 10 },
    ],
  };
  const save = (counts: [number, number]) =>
    jobs.query(
      `insert into catalog_model_profile(model_id,publication_run_id,datasets,columns,body,synthetic)
      values('dbt_model:'||$1,$2,$3,$4,$5,false) on conflict(model_id) do update set publication_run_id=excluded.publication_run_id,body=excluded.body`,
      [
        model,
        run,
        datasets,
        columns,
        {
          ...measured,
          row_count: 20,
          columns: [
            {
              name: "status",
              null_count: 0,
              non_null_count: 20,
              distinct_count: 2,
              classification: {
                role: "decimal",
                reason: "declared_role",
                version: 1,
              },
              numeric_distribution: {
                ...distribution,
                buckets: distribution.buckets.map((bucket, index) => ({
                  ...bucket,
                  count: counts[index],
                })),
              },
            },
          ],
        },
      ],
    );
  await setColumn({ data_type: "DECIMAL(18,2)", profile_role: "decimal" });
  await save([10, 10]);
  expect(await get()).toHaveProperty("numeric_distribution", distribution);
  for (const attrs of [
    { data_type: "DECIMAL(18,2)", profile_role: "identifier" },
    { data_type: "VARCHAR" },
    { data_type: "DECIMAL(18,2)" },
  ]) {
    await setColumn(attrs);
    expect(await get()).not.toHaveProperty("numeric_distribution");
  }
  // A pii flag no pii tag stands for withholds the column: it is left out.
  await setColumn({ data_type: "DECIMAL(18,2)", pii: true });
  expect(await get()).toBeUndefined();
  await setColumn({ data_type: "DECIMAL(18,2)", profile_role: "decimal" });
  for (const counts of [
    [19, 1],
    [10, 9],
  ] as const) {
    await save([...counts]);
    expect(await get()).toMatchObject({ statistics_suppressed: true });
    expect(await get()).not.toHaveProperty("numeric_distribution");
  }
  await save([10, 10]);
  await setColumn({ data_type: "DECIMAL(18,2)" });
  await owner.query(
    "update catalog_model_preview set synthetic=true where model_id='dbt_model:'||$1",
    [model],
  );
  try {
    expect(
      (await service().get(member, model, randomUUID())).profile,
    ).toBeNull();
  } finally {
    await owner.query(
      "update catalog_model_preview set synthetic=false where model_id='dbt_model:'||$1",
      [model],
    );
  }
});
