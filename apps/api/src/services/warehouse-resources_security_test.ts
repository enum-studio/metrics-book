import { createHmac, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuth, sessionCookieName } from "../auth/auth.js";
import { logger } from "../../test/log-sink.js";
import { createAuditLog } from "../audit/audit-log.js";
import { cloudQueryAdmission } from "./cloud-query-admission.js";
import {
  resourceWarehouses,
  warehouseResourceMetadata,
  type resourceUnits,
} from "./warehouse-resource-metadata.js";
import { createWarehouseResources } from "./warehouse-resources.js";

function warehouseFor(unit: (typeof resourceUnits)[number], supported = true) {
  const warehouse = resourceWarehouses.find((id) => {
    const metadata = warehouseResourceMetadata(id);
    return metadata.unit === unit && metadata.policy_supported === supported;
  });
  if (warehouse === undefined)
    throw new Error(`Missing ${unit} policy fixture`);
  return warehouse;
}

const byteWarehouse = warehouseFor("bytes");
const secondsWarehouse = warehouseFor("warehouse_seconds");

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let runner: pg.Pool;
let auditPool: pg.Pool;
let resources: ReturnType<typeof createWarehouseResources>;
const admin: Principal = {
  kind: "person",
  id: "resource-admin",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "resource-admin-session" },
};
const testPolicy = {
  profile_memory_mib: 64,
  profile_timeout_seconds: 30,
  profile_threads: 1,
  profile_max_bytes: 60,
  overall_daily_limit: 100,
  profile_daily_limit: 75,
  soft_percent: 80,
};

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  runner = new pg.Pool({ connectionString: isolated.url("jobs_rw") });
  auditPool = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
    ('resource-admin','Resource Admin','resource-admin@example.com','dev',true)`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('resource-admin@example.com','dev','{admin}','test','resource-admin',now())`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at) values
    ('resource-admin-session','resource-admin','synthetic-resource-admin',now()+interval '1 day',now())`);
  resources = createWarehouseResources({
    warehouse: byteWarehouse,
    pool,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    baseUrl: new URL("http://localhost:3000"),
  });
});

afterAll(async () => {
  await Promise.all([pool.end(), owner.end(), runner.end(), auditPool.end()]);
  await isolated.close();
});

async function reserve(profiling: boolean, amount: number, id = randomUUID()) {
  const { rows } = await runner.query<{ allowed: boolean }>(
    "select warehouse_resource_reserve($1,$2,$3,$4) as allowed",
    [byteWarehouse, profiling, amount, id],
  );
  return rows[0]?.allowed;
}

it.each([
  [warehouseFor("none"), "none", true, 5],
  [byteWarehouse, "bytes", true, 30],
  [secondsWarehouse, "warehouse_seconds", true, 30],
  [warehouseFor("none", false), "none", false, 5],
] as const)(
  "serves %s defaults and the existing ledger unit",
  async (warehouse, unit, supported, timeout) => {
    const service = createWarehouseResources({
      warehouse,
      pool,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, pool),
      baseUrl: new URL("http://localhost:3000"),
    });
    await expect(service.get(admin, randomUUID())).resolves.toMatchObject({
      warehouse,
      unit,
      configured: false,
      policy: { profile_timeout_seconds: timeout },
    });
    expect(cloudQueryAdmission(warehouse, pool) !== undefined).toBe(
      unit !== "none",
    );
    if (unit === "none" && supported)
      await expect(
        service.set(
          admin,
          randomUUID(),
          { ...testPolicy, profile_timeout_seconds: 31 },
          "0",
        ),
      ).rejects.toMatchObject({
        code: "invalid_body",
        message: `${warehouseResourceMetadata(warehouse).name} profiling can run for at most 30 seconds.`,
      });
    if (!supported)
      await expect(
        service.reset(admin, randomUUID(), "0"),
      ).rejects.toMatchObject({
        code: "warehouse_resources.unsupported",
      });
  },
);

it("atomically enforces both ceilings, records soft crossings and retains consumption across reset", async () => {
  expect(await resources.get(admin, randomUUID())).toMatchObject({
    warehouse: byteWarehouse,
    configured: false,
    unit: "bytes",
    usage: { overall: 0, profiling: 0 },
  });
  const admission = cloudQueryAdmission(byteWarehouse, pool);
  if (admission === undefined) throw new Error("Cloud admission missing");
  await expect(admission()).resolves.toBeUndefined();
  expect(await reserve(false, 100)).toBe(true);
  expect(await reserve(true, 1)).toBe(false);
  const oldKey = randomUUID();
  await owner.query(
    `insert into warehouse_resource_reservation
    (warehouse,reservation_id,day,profiling,units)
    values ($1,$2,(clock_timestamp() at time zone 'UTC')::date-31,false,1)`,
    [byteWarehouse, oldKey],
  );
  const requestId = randomUUID();
  const original = { ...testPolicy, soft_percent: 100 };
  expect(await resources.set(admin, requestId, original, "0")).toMatchObject({
    configured: true,
    revision: "1",
    policy: original,
  });
  await expect(admission()).rejects.toMatchObject({
    code: "warehouse_resources.unbounded",
  });
  const audit = await owner.query<{ after: unknown }>(
    `select "after" from audit_event where request_id=$1 and action='set_warehouse_resources' and status='ok'`,
    [requestId],
  );
  expect(audit.rows).toEqual([{ after: original }]);
  expect(await reserve(true, 61)).toBe(false);
  const identity = randomUUID();
  expect(await reserve(true, 60, identity)).toBe(true);
  expect(
    (
      await owner.query(
        "select 1 from warehouse_resource_reservation where reservation_id=$1",
        [oldKey],
      )
    ).rowCount,
  ).toBe(0);
  expect(await reserve(true, 60, identity)).toBe(true);
  expect(await reserve(false, 60, identity)).toBe(false);
  expect(await reserve(true, 16)).toBe(false);
  const concurrent = await Promise.all([
    reserve(false, 30),
    reserve(false, 30),
  ]);
  expect(concurrent.filter(Boolean)).toHaveLength(1);
  const warningSql =
    "select overall_warned,profiling_warned from warehouse_resource_usage where warehouse=$1";
  expect((await owner.query(warningSql, [byteWarehouse])).rows).toEqual([
    { overall_warned: false, profiling_warned: false },
  ]);
  await resources.set(admin, randomUUID(), testPolicy, "1");
  const thresholds = await owner.query<{
    overall_warned: boolean;
    profiling_warned: boolean;
  }>(warningSql, [byteWarehouse]);
  expect(thresholds.rows).toEqual([
    { overall_warned: true, profiling_warned: true },
  ]);
  expect(await resources.get(admin, randomUUID())).toMatchObject({
    usage: { overall: 90, profiling: 60 },
  });
  expect(await resources.reset(admin, randomUUID(), "2")).toMatchObject({
    configured: false,
    revision: "3",
    usage: { overall: 90, profiling: 60 },
  });
  expect(await reserve(true, 1)).toBe(false);
  await expect(admission()).resolves.toBeUndefined();
  await expect(
    resources.set(admin, randomUUID(), testPolicy, "0"),
  ).rejects.toMatchObject({
    status: 409,
    code: "warehouse_resources.changed",
  });
  await expect(resources.reset(admin, randomUUID(), "2")).rejects.toMatchObject(
    { status: 409 },
  );
  const edits = await Promise.allSettled([
    resources.set(admin, randomUUID(), testPolicy, "3"),
    resources.set(admin, randomUUID(), testPolicy, "3"),
  ]);
  expect(edits.filter((edit) => edit.status === "fulfilled")).toHaveLength(1);
  expect(await reserve(false, 11)).toBe(false);
  await resources.set(
    admin,
    randomUUID(),
    {
      ...testPolicy,
      overall_daily_limit: 0,
      profile_daily_limit: 0,
    },
    "4",
  );
  expect(await reserve(false, 0)).toBe(false);
});

it("refuses unprivileged credentials, stale admin sessions and direct policy changes", async () => {
  const viewer = { ...admin, roles: ["viewer"] };
  const service = { ...admin, kind: "service_account" as const };
  const stale = {
    ...admin,
    connection: { kind: "session" as const, id: "no-live-session" },
  };
  const now = Date.now();
  const cli = {
    ...admin,
    via: "api" as const,
    client_id: "mb-cli",
    scopes: ["metrics:read"],
    connection: {
      kind: "oauth" as const,
      id: "mb-cli",
      sessionId: "resource-admin-session",
      issuedAt: now - 1,
      expiresAt: now + 60_000,
    },
  };
  await expect(resources.get(viewer, randomUUID())).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    resources.reset(service, randomUUID(), "5"),
  ).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    resources.set(stale, randomUUID(), testPolicy, "5"),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    resources.set(cli, randomUUID(), testPolicy, "5"),
  ).rejects.toMatchObject({ status: 403, code: "access.scope_required" });
  await expect(
    resources.set(
      { ...cli, scopes: ["access:write"] },
      randomUUID(),
      testPolicy,
      "5",
    ),
  ).resolves.toMatchObject({ configured: true });
  await expect(
    resources.set(
      admin,
      randomUUID(),
      {
        ...testPolicy,
        profile_daily_limit: 101,
      },
      "6",
    ),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    pool.query("update warehouse_resource_policy set overall_daily_limit=0"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runner.query("delete from warehouse_resource_usage"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runner.query(
      "select warehouse_resource_apply(null,null,null,null,null,null,null,null)",
    ),
  ).rejects.toMatchObject({ code: "42501" });
});

it("requires a real browser credential and same-origin writes on the mounted REST route", async () => {
  const baseUrl = new URL("http://localhost:3000");
  const secret = "warehouse-resources-synthetic-test-secret";
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl,
    secret,
    devSignIn: true,
    trustedProxies: [],
    logger,
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
    providers: {},
  });
  const app = createApp({
    pool,
    auth,
    logger,
    gitSha: "a".repeat(40),
    warehouseResources: resources,
  });
  const path = "/api/v1/settings/warehouse-resources";
  const token = "synthetic-resource-admin";
  const signature = createHmac("sha256", secret).update(token).digest("base64");
  const cookie = `${sessionCookieName(auth)}=${encodeURIComponent(`${token}.${signature}`)}`;
  expect((await app.request(path)).status).toBe(401);
  expect((await app.request(path, { headers: { cookie } })).status).toBe(200);
  expect(
    (
      await app.request(path, {
        method: "DELETE",
        headers: { cookie, origin: "https://different.example.com" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app.request(`${path}?expected_revision=6`, {
        method: "DELETE",
        headers: {
          cookie,
          origin: baseUrl.origin,
          "sec-fetch-site": "same-origin",
        },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await app.request(path, {
        method: "DELETE",
        headers: { cookie, origin: baseUrl.origin },
      })
    ).status,
  ).toBe(400);
  await expect(
    pool.query("select warehouse_resource_reserve(null,null,null,null)"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("charges a monitored pipeline once per cumulative increment and holds work across hard stop and reset", async () => {
  const policy = createWarehouseResources({
    warehouse: secondsWarehouse,
    pool,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    baseUrl: new URL("http://localhost:3000"),
  });
  const start = async (invocation: string) =>
    (
      await runner.query<{ allowed: boolean }>(
        "select warehouse_resource_pipeline_start($1,$2) as allowed",
        [secondsWarehouse, invocation],
      )
    ).rows[0]?.allowed;
  const observe = async (invocation: string, units: number, finished = false) =>
    (
      await runner.query<{ allowed: boolean }>(
        "select warehouse_resource_pipeline_observe($1,$2,$3,$4) as allowed",
        [secondsWarehouse, invocation, units, finished],
      )
    ).rows[0]?.allowed;
  const pending = async () =>
    (
      await runner.query<{ invocation_id: string; observed_units: string }>(
        "select * from warehouse_resource_pipeline_pending($1)",
        [secondsWarehouse],
      )
    ).rows;
  const statement = async (units: number) =>
    (
      await runner.query<{ allowed: boolean }>(
        "select warehouse_resource_reserve($1,true,$2,$3) as allowed",
        [secondsWarehouse, units, randomUUID()],
      )
    ).rows[0]?.allowed;

  const legacy = randomUUID();
  expect(await start(legacy)).toBe(true);
  expect(await pending()).toEqual([]);
  await policy.set(admin, randomUUID(), testPolicy, "0");
  expect(await statement(20)).toBe(true);
  const invocations = [randomUUID(), randomUUID()];
  const launches = await Promise.all(invocations.map(start));
  expect(launches.filter(Boolean)).toHaveLength(1);
  const active = invocations[launches.indexOf(true)];
  if (active === undefined) throw new Error("No invocation admitted");
  const request = randomUUID().replaceAll("-", "");
  const query = randomUUID();
  const receipt = async (key: string, exact: string | null) =>
    (
      await runner.query<{ allowed: boolean }>(
        "select warehouse_resource_pipeline_submission($1,$2,$3,'','',$4) as allowed",
        [secondsWarehouse, active, key, exact],
      )
    ).rows[0]?.allowed;
  const receiptLookup =
    "select * from warehouse_resource_pipeline_submissions($1,$2)";
  await expect(
    pool.query(receiptLookup, [secondsWarehouse, active]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query(
      "select warehouse_resource_pipeline_submission($1,$2,$3,'','',null)",
      [secondsWarehouse, active, request],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runner.query("select * from warehouse_resource_pipeline_receipt"),
  ).rejects.toMatchObject({ code: "42501" });
  expect(await receipt(request, null)).toBe(true);
  expect(await receipt(request, null)).toBe(false);
  expect(
    (await runner.query(receiptLookup, [secondsWarehouse, active])).rows,
  ).toEqual([
    { submission_id: request, project: "", location: "", query_id: null },
  ]);
  expect(await statement(1)).toBe(false);
  expect(await observe(active, 65)).toBe(true);
  expect(await observe(active, 65)).toBe(true);
  expect(await policy.get(admin, randomUUID())).toMatchObject({
    usage: { overall: 85, profiling: 20 },
  });
  expect(await observe(active, 90)).toBe(false);
  expect(await receipt(randomUUID().replaceAll("-", ""), null)).toBe(false);
  expect(await receipt(request, query)).toBe(true);
  expect(await receipt(request, randomUUID())).toBe(false);
  expect(
    (await runner.query(receiptLookup, [secondsWarehouse, active])).rows,
  ).toEqual([
    { submission_id: request, project: "", location: "", query_id: query },
  ]);
  expect(await start(randomUUID())).toBe(false);
  expect(await observe(active, 89, true)).toBe(false);
  expect(await pending()).toMatchObject([
    { invocation_id: active, observed_units: "90" },
  ]);
  expect(await policy.get(admin, randomUUID())).toMatchObject({
    usage: { overall: 110, profiling: 20 },
  });
  await policy.reset(admin, randomUUID(), "1");
  expect(await start(randomUUID())).toBe(false);
  expect(await statement(1)).toBe(false);
  expect(await observe(active, 97, true)).toBe(false);
  expect(await observe(active, 97, true)).toBe(false);
  expect(await pending()).toEqual([]);
  await policy.set(admin, randomUUID(), testPolicy, "2");
  expect(await start(randomUUID())).toBe(false);
  expect(await policy.get(admin, randomUUID())).toMatchObject({
    usage: { overall: 117, profiling: 20 },
  });
  await policy.set(
    admin,
    randomUUID(),
    { ...testPolicy, overall_daily_limit: 200 },
    "3",
  );
  const priorDay = randomUUID();
  expect(await start(priorDay)).toBe(true);
  await owner.query(
    `update warehouse_resource_pipeline
    set day=day-1, started_at=started_at-interval '1 day'
    where warehouse=$1 and invocation_id=$2`,
    [secondsWarehouse, priorDay],
  );
  expect(await observe(priorDay, 4)).toBe(false);
  expect(await start(randomUUID())).toBe(false);
  expect(await observe(priorDay, 9, true)).toBe(false);
  expect(await pending()).toEqual([]);
  expect(
    (
      await owner.query<{ overall: string }>(
        `select overall::text
    from warehouse_resource_usage
    where warehouse=$1 and day=(clock_timestamp() at time zone 'UTC')::date-1`,
        [secondsWarehouse],
      )
    ).rows,
  ).toEqual([{ overall: "9" }]);
  expect(await policy.get(admin, randomUUID())).toMatchObject({
    usage: { overall: 117, profiling: 20 },
  });
  const huge = randomUUID();
  expect(await start(huge)).toBe(true);
  expect(await observe(huge, Number.MAX_SAFE_INTEGER, true)).toBe(false);
  expect(await policy.get(admin, randomUUID())).toMatchObject({
    usage: { overall_exact: "9007199254741108", profiling: 20 },
  });
  await expect(
    pool.query("select * from warehouse_resource_pipeline_pending($1)", [
      secondsWarehouse,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runner.query("select * from warehouse_resource_pipeline"),
  ).rejects.toMatchObject({ code: "42501" });
});
