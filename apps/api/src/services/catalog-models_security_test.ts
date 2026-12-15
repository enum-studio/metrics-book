import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { catalogRoutes } from "../rest/catalog.js";
import type { RestEnv } from "../rest/validation.js";
import { createCatalogService } from "./catalog.js";
import type { createSearchService } from "./search.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const cerbos = createAuthorizer(cerbosUrl());
const principals: string[] = [];
let fixture: Fixture;
let root: string;

/**
 * The fixture's three dbt models in a folder of their own: stg feeds every
 * dataset, fct_sales the sales datasets and fct_finance only finance. A
 * finance column of fct_sales carries a failing test only finance may count.
 */
beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  const { db, id, prefix } = fixture;
  root = `models/${prefix}`;
  for (const [model, path, unique] of [
    [id.stg, `${root}/staging/stg_orders.sql`, "stg"],
    [id.martSales, `${root}/marts/sales/fct_sales.sql`, "sales"],
    [id.martFinance, `${root}/marts/finance/fct_finance.sql`, "finance"],
  ] as const)
    await db.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('path', $2::text, 'unique_id', $3::text) where id = $1",
      [model, path, `model.${prefix}.${unique}`],
    );
  await db.query(
    "update catalog_node set description = 'Finance only margin rows.' where id = $1",
    [id.martFinance],
  );
  const secret = `${id.martSales.replace("dbt_model:", "dbt_column:")}.secret`;
  await db.query(
    "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'dbt_column', 'mart', 'secret', array[$2::text])",
    [secret, fixture.finance],
  );
  const run = (
    await db.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, started_at, status) values ('transform', 'manual', $1, '2100-01-01', 'passed') returning id",
      [fixture.gitSha],
    )
  ).rows[0]?.id;
  await db.query(
    `insert into run_step (run_id, name, kind, started_at, wall_ms, status)
     values ($1, 'dbt build', 'dbt_build', '2100-01-01T00:10:00Z', 1000, 'passed'),
            ($1, $2, 'dbt_model', '2100-01-01T00:01:00Z', 10, 'passed'),
            ($1, $3, 'dbt_model', '2100-01-01T00:02:00Z', 10, 'passed')`,
    [run, `model.${prefix}.sales`, `model.${prefix}.finance`],
  );
  for (const [test, model, column, status] of [
    [`test.${prefix}.sales_ok`, id.martSales, null, "pass"],
    [`test.${prefix}.sales_secret`, id.martSales, "secret", "fail"],
    [`test.${prefix}.finance_bad`, id.martFinance, null, "fail"],
  ] as const) {
    await db.query(
      "insert into catalog_dbt_test (id, model_id, column_name, test_name, kind, severity) values ($1, $2, $3, 'not_null', 'generic', 'error')",
      [test, model, column],
    );
    await db.query(
      "insert into dbt_test_result (run_id, test_id, model_id, status, execution_ms) values ($1, $2, $3, $4, 5)",
      [run, test, model, status],
    );
  }
});
afterEach(async () => {
  await migrator.query("delete from catalog_model_folder where path like $1", [
    `models/${fixture.prefix}%`,
  ]);
  await fixture.remove();
});
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end()]);
});

const service = (extra: { allowAnonymousModelPaths?: boolean } = {}) =>
  createCatalogService({
    ...extra,
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer: cerbos,
    catalog: fixture.datasetCatalog,
    audit: createAuditLog(auditPool, migrator),
  });
const caller = (roles: string[]) => {
  const principal = person(roles, "catalog-models-security-");
  principals.push(principal.id);
  return principal;
};
const folder = (principal: Principal, path: string) =>
  service().modelFolder(principal, { path, offset: 0, limit: 100 });
const list = (
  principal: Principal,
  input: { q?: string; only?: "failing" | "not_built" | "undocumented" },
) =>
  service().listModels(principal, {
    ...input,
    path: root,
    offset: 0,
    limit: 100,
  });

it("counts and lists only models the caller sees, in folders and search alike", async () => {
  const admin = caller(["admin"]);
  const sales = caller(["sales_viewer"]);

  const adminRoot = await folder(admin, root);
  expect(adminRoot.model_count).toBe(3);
  expect(adminRoot.failing_count).toBe(2);
  expect(adminRoot.folders.map((child) => child.path)).toEqual([
    `${root}/marts`,
    `${root}/staging`,
  ]);
  const adminMarts = await folder(admin, `${root}/marts`);
  expect(adminMarts.folders.map((child) => child.name)).toEqual([
    "finance",
    "sales",
  ]);
  const adminSales = await folder(admin, `${root}/marts/sales`);
  expect(adminSales.models[0]).toMatchObject({
    tests: { passed: 1, failed: 1 },
    failing: true,
    not_built: false,
  });

  // stg feeds finance too, so its file is not the sales viewer's; fct_finance
  // is not theirs at all. Neither is counted in any folder.
  const salesRoot = await folder(sales, root);
  expect(salesRoot).toMatchObject({
    model_count: 1,
    failing_count: 0,
    folders: [{ path: `${root}/marts`, model_count: 1, failing_count: 0 }],
  });
  const salesMarts = await folder(sales, `${root}/marts`);
  expect(salesMarts.folders.map((child) => child.name)).toEqual(["sales"]);
  const salesSales = await folder(sales, `${root}/marts/sales`);
  // The failing test reads a finance column: it is not the sales viewer's to count.
  expect(salesSales.models[0]).toMatchObject({
    tests: { passed: 1, failed: 0 },
    failing: false,
  });
  // The whole tree in one answer names exactly the folders the one-at-a-time answers do.
  const salesTree = await service().modelFolder(sales, {
    path: root,
    offset: 0,
    limit: 100,
    descendants: true,
  });
  expect(salesTree.descendants?.map((each) => each.path)).toEqual([
    `${root}/marts`,
    `${root}/marts/sales`,
  ]);
  const adminTree = await service().modelFolder(admin, {
    path: root,
    offset: 0,
    limit: 100,
    descendants: true,
  });
  expect(adminTree.descendants?.map((each) => each.path)).toEqual([
    `${root}/marts`,
    `${root}/marts/finance`,
    `${root}/marts/sales`,
    `${root}/staging`,
  ]);
  const text = JSON.stringify([salesRoot, salesMarts, salesSales, salesTree]);
  for (const hidden of ["fct_finance", "finance", "stg_orders", "staging"])
    expect(text).not.toContain(hidden);

  // A folder holding only hidden models answers exactly like a missing one.
  const strip = (answer: Awaited<ReturnType<typeof folder>>) => ({
    ...answer,
    path: "",
  });
  expect(strip(await folder(sales, `${root}/marts/finance`))).toEqual(
    strip(await folder(sales, `${root}/marts/nowhere`)),
  );
  expect(strip(await folder(sales, `${root}/staging`))).toEqual(
    strip(await folder(sales, `${root}/nowhere`)),
  );

  for (const q of ["finance", "margin", "fct", "stg_orders"]) {
    const found = await list(sales, { q });
    expect(found.models.map((model) => model.id)).toEqual(
      q === "fct" ? [fixture.id.martSales] : [],
    );
    expect(found.total).toBe(q === "fct" ? 1 : 0);
  }
  expect((await list(sales, { only: "failing" })).total).toBe(0);
  expect((await list(admin, { only: "failing" })).total).toBe(2);
  expect((await list(admin, { q: "margin" })).models[0]?.id).toBe(
    fixture.id.martFinance,
  );
});

it("shows a folder's README only to a caller who sees a model in it", async () => {
  await migrator.query(
    `insert into catalog_model_folder (path, readme, summary) values
       ($1, '# marts\n\nEvery mart.', 'Every mart.'),
       ($2, '# sales\n\nSales rows.', 'Sales rows.'),
       ($3, '# finance\n\nMargin by ledger.', 'Margin by ledger.'),
       ($4, '# staging\n\nRaw orders.', 'Raw orders.')`,
    [
      `${root}/marts`,
      `${root}/marts/sales`,
      `${root}/marts/finance`,
      `${root}/staging`,
    ],
  );
  const admin = caller(["admin"]);
  const sales = caller(["sales_viewer"]);

  const adminMarts = await folder(admin, `${root}/marts`);
  expect(adminMarts.readme).toBe("# marts\n\nEvery mart.");
  expect(
    adminMarts.folders.map((child) => [child.name, child.description]),
  ).toEqual([
    ["finance", "Margin by ledger."],
    ["sales", "Sales rows."],
  ]);
  expect((await folder(admin, `${root}/staging`)).readme).toBe(
    "# staging\n\nRaw orders.",
  );
  // Only the first page of a folder's models carries its README.
  const later = await service().modelFolder(admin, {
    path: `${root}/marts`,
    offset: 1,
    limit: 100,
  });
  expect(later.readme).toBeNull();

  const salesMarts = await folder(sales, `${root}/marts`);
  expect(salesMarts.readme).toBe("# marts\n\nEvery mart.");
  expect(
    salesMarts.folders.map((child) => [child.name, child.description]),
  ).toEqual([["sales", "Sales rows."]]);
  const salesTree = await service().modelFolder(sales, {
    path: root,
    offset: 0,
    limit: 100,
    descendants: true,
  });
  // The finance and staging folders hold no model the sales viewer sees.
  for (const path of [`${root}/marts/finance`, `${root}/staging`])
    expect((await folder(sales, path)).readme).toBeNull();
  const text = JSON.stringify([salesMarts, salesTree]);
  for (const hidden of ["Margin by ledger", "Raw orders"])
    expect(text).not.toContain(hidden);

  // A caller who may not see model files gets no README at all.
  const service_account = { ...admin, kind: "service_account" as const };
  expect((await folder(service_account, `${root}/marts`)).readme).toBeNull();
});

it("places no model for a caller who may not see model files", async () => {
  const admin = caller(["admin"]);
  for (const principal of [
    { ...admin, kind: "service_account" as const },
    { ...admin, kind: "anonymous" as const },
  ]) {
    const answer = await folder(principal, root);
    expect(answer).toMatchObject({ model_count: 0, folders: [], models: [] });
    expect(answer.project.unplaced_count).toBeGreaterThanOrEqual(3);
    expect(answer.project.last_run_at).toBeNull();
    // The path the caller asked for comes back as given; nothing else names the project.
    expect(answer.path).toBe(root);
    expect(JSON.stringify({ ...answer, path: undefined })).not.toContain(
      fixture.prefix,
    );
    expect((await list(principal, { q: "fct" })).total).toBe(0);
  }
});

it("refuses traversal and odd input before reading the catalog", async () => {
  const principal = caller(["admin"]);
  let reads = 0;
  const catalog = service();
  const counted = {
    ...catalog,
    modelFolder: (...input: Parameters<typeof catalog.modelFolder>) => {
      reads++;
      return catalog.modelFolder(...input);
    },
    listModels: (...input: Parameters<typeof catalog.listModels>) => {
      reads++;
      return catalog.listModels(...input);
    },
  };
  const app = new Hono<RestEnv>().route(
    "/api/v1",
    catalogRoutes(
      (c) => {
        if (c.req.header("authorization") !== "Bearer test")
          throw new HTTPException(401, {
            res: Response.json({ error: "unauthorized" }, { status: 401 }),
          });
        return Promise.resolve(principal);
      },
      {
        url: "http://test/api",
        via: "api",
        sessionCookie: false,
        metadataUrl: null,
        scope: "",
      },
      counted,
      {} as ReturnType<typeof createSearchService>,
    ),
  );
  const get = (path: string, signed = true) =>
    app.request(
      `/api/v1${path}`,
      signed ? { headers: { authorization: "Bearer test" } } : {},
    );
  for (const path of [
    "/catalog/models/folders?path=../etc",
    "/catalog/models/folders?path=models/../secret",
    "/catalog/models/folders?path=/models",
    "/catalog/models/folders?path=models/",
    "/catalog/models/folders?path=models//staging",
    "/catalog/models/folders?path=models/.hidden",
    "/catalog/models/folders?path=models%2F..%2Fx",
    "/catalog/models/folders?path=models/%00",
    "/catalog/models/folders?limit=201",
    "/catalog/models/folders?offset=-1",
    "/catalog/models/folders?extra=1",
    "/catalog/models/folders?descendants=yes",
    "/catalog/models?only=everything",
    "/catalog/models?q=",
    "/catalog/models?q=a%07b",
    `/catalog/models?q=${"x".repeat(201)}`,
    "/catalog/models?path=..",
  ]) {
    const response = await get(path);
    expect(response.status, path).toBe(400);
    const refusal = (await response.json()) as { error?: unknown };
    expect(typeof refusal.error, path).toBe("string");
  }
  expect(reads).toBe(0);
  const ok = await get(`/catalog/models/folders?path=${root}`);
  expect(ok.status).toBe(200);
  expect(reads).toBe(1);
  const unsigned = await get(`/catalog/models?q=fct`, false);
  expect(unsigned.status).toBe(401);
  expect(reads).toBe(1);
});

it("gives the public demo placed models and build fields only for its datasets", async () => {
  const sales = caller(["sales_viewer"]);
  const anonymous = { ...sales, kind: "anonymous" as const };
  const demo = service({ allowAnonymousModelPaths: true });
  const ask = (path: string) =>
    demo.modelFolder(anonymous, { path, offset: 0, limit: 100 });
  // Only fct_sales is the demo's: stg feeds finance and fct_finance is finance's.
  const answer = await ask(root);
  expect(answer.model_count).toBe(1);
  expect(answer.project.unplaced_count).toBeGreaterThanOrEqual(1);
  const found = await ask(`${root}/marts/sales`);
  expect(found.models).toHaveLength(1);
  expect(found.models[0]).toMatchObject({
    id: fixture.id.martSales,
    built_in_last_run: true,
    tests: { passed: 1, failed: 0 },
  });
  expect(found.models[0]?.last_built_at).not.toBeNull();
  expect(found.project.last_run_at).not.toBeNull();
  const tree = await demo.modelFolder(anonymous, {
    path: root,
    offset: 0,
    limit: 100,
    descendants: true,
  });
  expect(tree.descendants?.map((each) => each.path)).toEqual([
    `${root}/marts`,
    `${root}/marts/sales`,
  ]);
  const text = JSON.stringify([answer, tree]);
  for (const hidden of ["fct_finance", "stg_orders", "staging", "finance"])
    expect(text).not.toContain(hidden);
  const listed = await demo.listModels(anonymous, {
    q: "fct",
    path: root,
    offset: 0,
    limit: 100,
  });
  expect(listed.models.map((model) => model.id)).toEqual([
    fixture.id.martSales,
  ]);
  // Without the deployment's switch the same visitor places nothing and sees no build.
  const closed = await service().modelFolder(anonymous, {
    path: root,
    offset: 0,
    limit: 100,
  });
  expect(closed.model_count).toBe(0);
  expect(closed.project.last_run_at).toBeNull();
});

it("counts only argument-free tests on visible columns", async () => {
  const admin = caller(["admin"]);
  const { db, id, prefix } = fixture;
  const run = (
    await db.query<{ id: string }>(
      "select id from run where git_sha = $1 and trigger = 'manual'",
      [fixture.gitSha],
    )
  ).rows[0]?.id;
  for (const [test, column] of [
    [`test.${prefix}.rel_model`, null],
    [`test.${prefix}.rel_secret`, "secret"],
  ] as const) {
    await db.query(
      `insert into catalog_dbt_test (id, model_id, column_name, test_name, kind, severity, arguments)
       values ($1, $2, $3, 'relationships', 'generic', 'error', '{"to": "ref(''x'')", "field": "secret"}'::jsonb)`,
      [test, id.martSales, column],
    );
    await db.query(
      "insert into dbt_test_result (run_id, test_id, model_id, status, execution_ms) values ($1, $2, $3, 'fail', 5)",
      [run, test, id.martSales],
    );
  }
  const sales = await folder(admin, `${root}/marts/sales`);
  expect(sales.models[0]?.tests).toEqual({ passed: 1, failed: 1 });
});

it("ignores a bench run for the last run and for built", async () => {
  const admin = caller(["admin"]);
  const { db, id, prefix } = fixture;
  const before = await folder(admin, root);
  const run = (
    await db.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, started_at, status, scale) values ('bench', 'bench', $1, '2200-01-01', 'passed', 1) returning id",
      [fixture.gitSha],
    )
  ).rows[0]?.id;
  await db.query(
    `insert into run_step (run_id, name, kind, started_at, wall_ms, status)
     values ($1, 'dbt build', 'dbt_build', '2200-01-01T00:10:00Z', 1000, 'passed'),
            ($1, $2, 'dbt_model', '2200-01-01T00:01:00Z', 10, 'passed')`,
    [run, `model.${prefix}.stg`],
  );
  const after = await folder(admin, root);
  expect(after.project.last_run_at).toBe(before.project.last_run_at);
  const staging = await folder(admin, `${root}/staging`);
  expect(staging.models[0]).toMatchObject({
    id: id.stg,
    last_built_at: null,
    built_in_last_run: false,
    not_built: true,
  });
  expect(after.not_built_count).toBe(before.not_built_count);
});

it("counts a model a later run failed or skipped as not built, never one it left alone", async () => {
  const admin = caller(["admin"]);
  const { db, prefix } = fixture;
  const before = await folder(admin, root);
  const run = (
    await db.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, started_at, status) values ('transform', 'manual', $1, '2200-01-01', 'failed') returning id",
      [fixture.gitSha],
    )
  ).rows[0]?.id;
  const step = (name: string, kind: string, status: string, detail: string) =>
    db.query(
      "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1, $2, $3, '2200-01-01T00:01:00Z', 10, $4, $5::jsonb)",
      [run, name, kind, status, detail],
    );
  await step("dbt build", "dbt_build", "failed", "{}");
  const state = async (path: string) =>
    (await folder(admin, `${root}/marts/${path}`)).models[0];
  // The run built neither mart: both keep their last build and its tests.
  for (const path of ["sales", "finance"])
    expect(await state(path)).toMatchObject({
      built_in_last_run: false,
      not_built: false,
      failing: true,
    });
  expect((await folder(admin, root)).not_built_count).toBe(
    before.not_built_count,
  );
  const sales = `model.${prefix}.sales`;
  await step(sales, "dbt_model", "failed", '{"dbt_status": "error"}');
  await step(
    `model.${prefix}.finance`,
    "dbt_model",
    "skipped",
    '{"dbt_status": "skipped"}',
  );
  for (const path of ["sales", "finance"])
    expect(await state(path)).toMatchObject({
      built_in_last_run: false,
      not_built: true,
    });
  expect((await folder(admin, root)).not_built_count).toBe(
    before.not_built_count + 2,
  );
});

it("counts neither an AML-hidden model nor an AML-hidden metric", async () => {
  const admin = caller(["admin"]);
  const { db, id } = fixture;
  const sales = () => folder(admin, `${root}/marts/sales`);
  const before = (await sales()).models[0]?.metric_count ?? 0;
  expect(before).toBeGreaterThanOrEqual(1);
  await db.query(
    `update catalog_node set attrs = coalesce(attrs, '{}'::jsonb) || '{"hidden": true}'::jsonb where id = $1`,
    [id.netSales],
  );
  expect((await sales()).models[0]?.metric_count).toBeLessThan(before);

  expect((await folder(admin, root)).model_count).toBe(3);
  await db.query(
    `update catalog_node set attrs = attrs || '{"hidden": true}'::jsonb where id = $1`,
    [id.martFinance],
  );
  const hidden = await folder(admin, root);
  expect(hidden.model_count).toBe(2);
  expect(JSON.stringify(hidden)).not.toContain("fct_finance");
  expect((await list(admin, { q: "fct_finance" })).total).toBe(0);
});

it("writes one audit row for each models request", async () => {
  const admin = caller(["admin"]);
  await folder(admin, root);
  await list(admin, { q: "fct" });
  const { rows } = await migrator.query(
    "select action, decision, resource_kind || ':' || resource_id as resource from audit_event where principal_id = $1 order by id",
    [admin.id],
  );
  expect(rows).toEqual([
    { action: "describe", decision: "allow", resource: "catalog:models" },
    { action: "describe", decision: "allow", resource: "catalog:models" },
  ]);
});
