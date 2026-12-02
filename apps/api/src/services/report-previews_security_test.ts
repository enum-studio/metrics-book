import { datasetAttributes } from "../../test/project-catalog.js";
import { grantAccess } from "../../test/database-grants.js";
import pg from "pg";
import { serve } from "@hono/node-server";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { once } from "node:events";
import { get as httpGet, type IncomingMessage } from "node:http";
import { createConnection, type Socket } from "node:net";
import { PREVIEW_RETAINED_BYTES } from "../http/report-preview-response.js";
import { REPORT_PREVIEW_MAX_BYTES } from "../db/schema.js";
import { sessionCookieName } from "../auth/auth.js";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { cerbosUrl, isolatedName, roleUrl } from "../../test/database.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { startPolicyCerbos } from "../../test/policy-cerbos.js";
import {
  API,
  body,
  enrolled,
  freshAddress,
  build,
  from,
  signIn,
  withApiKeys,
  pool as fixturePool,
  migrator as fixtureMigrator,
} from "../../test/service-account.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Report } from "../access/report-catalog.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime, failurePrincipalId } from "../auth/api-keys.js";
import { databaseRateLimitStorage } from "../http/rate-limit-storage.js";
import { createLogger } from "../log.js";
import { deadlinedPool } from "./deadlined-pool.js";
import {
  createReportPreviews as buildReportPreviews,
  createReportPreviewPool,
} from "./report-previews.js";
import { createRateLimiter } from "./rate-limit.js";

await vi.hoisted(async () => {
  const { isolateDatabase } = await import("../../test/database.js");
  await isolateDatabase("report_previews");
});

function createReportPreviews(
  options: Parameters<typeof buildReportPreviews>[0],
) {
  const previews = buildReportPreviews(options);
  async function refusal<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      let cause: unknown = error;
      while (cause instanceof Error && !(cause instanceof pg.DatabaseError))
        cause = cause.cause;
      console.info("preview_refusal", {
        message: error instanceof Error ? error.message : String(error),
        postgres_code: cause instanceof pg.DatabaseError ? cause.code : null,
      });
      throw error;
    }
  }
  return {
    ...previews,
    get: (...args: Parameters<typeof previews.get>) =>
      refusal(() => previews.get(...args)),
    recordRefusal: (...args: Parameters<typeof previews.recordRefusal>) =>
      refusal(() => previews.recordRefusal(...args)),
  };
}

const api = deadlinedPool(roleUrl("api_rw"));
const auditPool = deadlinedPool(roleUrl("audit_writer"));
const migrator = deadlinedPool(roleUrl("migrator"));
const path = `folder/${randomUUID()}.html`;
const report: Report = {
  path,
  label: "Sample",
  description: "Sample report.",
  audience: ["viewer", "finance_viewer"],
  owner: "sample",
  datasets: [],
  metrics: [],
  template: null,
  icon: null,
  tags: [],
  endorsed: false,
  og_image: null,
};
const reports = new Map([[path, report]]);
const catalog = {
  names: () => ["finance"],
  attributes: () => Promise.resolve(datasetAttributes(["domain:finance"])),
};
const logs: string[] = [];
const logger = createLogger("error", (line) => logs.push(line));
const world = build([]);
let runId: string;
let viewer: string;
let outsider: string;
let both: string;
let app: ReturnType<typeof createApp>;
const png = (role: string) =>
  Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(role)]);
const hash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
async function store(bytes = png("viewer"), digest = hash(bytes)) {
  await migrator.query(
    "update report_preview set png = $1, sha256 = $2 where report_path = $3 and role = 'viewer'",
    [bytes, digest, path],
  );
}
const request = (
  cookie = viewer,
  name = path,
  query = "light",
  extra: Record<string, string> = {},
) =>
  from(app, `/api/v1/reports/${name}/preview?theme=${query}`, {
    headers: { cookie, ...extra },
  });
const audits = async () =>
  (
    await migrator.query<{
      decision: string;
      status: string;
      bytes: number | null;
      reason: string | null;
      principal_id: string;
      via: string;
      request_id: string;
    }>(
      "select decision, status, bytes::int, reason, principal_id, via, request_id from audit_event where resource_id = $1 order by id",
      [`report:${path}`],
    )
  ).rows;

it("isolates preview and credential pools from shared stored-result cleanup", async () => {
  // isolateDatabase names the database with this process, since other suites' harnesses isolate theirs at the same time.
  const isolated = isolatedName("report_previews");
  for (const pool of [api, auditPool, migrator, fixturePool, fixtureMigrator])
    expect(
      (await pool.query("select current_database() as name")).rows,
    ).toEqual([{ name: isolated }]);
  // The shared afterAll hook resolves this URL when it runs, after fixture cleanup.
  const cleanup = new pg.Client({ connectionString: roleUrl("migrator") });
  await cleanup.connect();
  try {
    expect(
      (await cleanup.query("select current_database() as name")).rows,
    ).toEqual([{ name: isolated }]);
  } finally {
    await cleanup.end();
  }
});

beforeAll(async () => {
  // Repeated runs share Postgres; only this suite owns preview audit counters.
  await migrator.query(
    "delete from rate_limit where key like 'preview-audit:%'",
  );
  const run = await migrator.query<{ id: string }>(
    "insert into run (job,trigger,git_sha,status) values ('report_previews','manual','sample','passed') returning id",
  );
  const id = run.rows[0]?.id;
  if (id === undefined) throw new Error("missing run");
  runId = id;
  for (const role of ["viewer", "finance_viewer"])
    for (const theme of ["light", "dark"])
      await migrator.query(
        "insert into report_preview (report_path,role,theme,png,sha256,rendered_at,run_id) values ($1,$2,$3,$4,$5,now(),$6)",
        [
          path,
          role,
          theme,
          png(`${role}:${theme}`),
          hash(png(`${role}:${theme}`)),
          runId,
        ],
      );
  viewer = await signIn(world, ["viewer"]);
  outsider = await signIn(world, ["admin"]);
  both = await signIn(world, ["finance_viewer", "viewer"]);
  app = previewApp();
});

function previewApp(pool = api, audit = auditPool) {
  return createApp({
    pool,
    auth: world.auth,
    gitSha: "sample",
    logger,
    reportPreviews: createReportPreviews({
      catalog,
      pool,
      anonymousLimits: databaseRateLimitStorage(pool, logger),
      limiter: createRateLimiter(pool),
      gitSha: "sample",
      reports,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(audit, pool),
      logger,
    }),
  });
}

afterAll(async () => {
  await migrator.query(
    "delete from rate_limit where key like 'preview-audit:%'",
  );
  await migrator.query("delete from report_preview where report_path = $1", [
    path,
  ]);
  await migrator.query("delete from run where id = $1", [runId]);
  await migrator.query(
    "delete from audit_event where resource_kind = 'report' and (resource_id = $1 or resource_id = 'report:missing.html')",
    [`report:${path}`],
  );
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
});

it("checks the credential before validation and audits its refusal", async () => {
  const before = (await audits()).length;
  expect((await request("", path, "invalid")).status).toBe(401);
  expect(
    (await request("", path, "invalid", { authorization: "Bearer junk" }))
      .status,
  ).toBe(401);
  expect((await audits()).slice(before)).toMatchObject([
    { decision: "deny", status: "unauthorized" },
    { decision: "deny", status: "unauthorized" },
  ]);
});

it("audits rate-limited API keys without returning preview bytes", async () => {
  const account = await withApiKeys();
  const { key } = await account.make();
  const limited = createApp({
    pool: api,
    auth: account.built.auth,
    gitSha: "sample",
    logger,
    apiKeys: {
      ...apiKeyRuntime(api),
      keyLimiter: createRateLimiter(api, { limit: 1, windowSeconds: 60 }),
    },
    reportPreviews: createReportPreviews({
      catalog,
      pool: api,
      anonymousLimits: databaseRateLimitStorage(api, logger),
      limiter: createRateLimiter(api),
      gitSha: "sample",
      reports,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, api),
      logger,
    }),
  });
  const address = freshAddress();
  for (let index = 0; index < 60; index++)
    expect(
      (
        await from(
          limited,
          `/api/v1/reports/${path}/preview?theme=light`,
          {},
          address,
        )
      ).status,
    ).toBe(401);
  for (const status of [200, 429]) {
    const response = await from(
      limited,
      `/api/v1/reports/${path}/preview?theme=light`,
      { headers: { authorization: `Bearer ${key}` } },
      address,
    );
    expect(response.status).toBe(status);
    if (status === 429)
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
  }
  expect((await audits()).at(-1)).toMatchObject({
    decision: "deny",
    status: "rate_limited",
    principal_id: account.name,
  });
  const before = (await audits()).length;
  await migrator.query(
    "insert into query_rate (principal_kind,principal_id,window_start,count) values ('service_account',$1,to_timestamp(floor(extract(epoch from now()) / 60) * 60),600) on conflict (bucket,principal_kind,principal_id,window_start) do update set count = 600",
    [failurePrincipalId(address)],
  );
  const refused = await from(
    limited,
    `/api/v1/reports/${path}/preview?theme=light`,
    { headers: { authorization: "Bearer mb_sk_junk" } },
    address,
  );
  expect(refused.status).toBe(429);
  expect((await audits()).length).toBe(before);
});

it("serves the first held audience role in either theme with private PNG headers and an audit", async () => {
  for (const theme of ["light", "dark"]) {
    const response = await request(both, path, theme);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      png(`viewer:${theme}`),
    );
  }
  expect((await audits()).at(-1)).toMatchObject({
    decision: "allow",
    status: "ok",
    bytes: png("viewer:dark").length,
  });
});

it("hides absent previews, absent roles and removed roles behind the same refusal", async () => {
  const missing = await request(viewer, "missing.html");
  const expected = await missing.text();
  const hidden = await request(outsider);
  expect(hidden.status).toBe(404);
  expect(await hidden.text()).toBe(expected);
  expect(expected).toContain('"error":"preview_not_found"');
  expect((await request()).status).toBe(200);
  const person = world.access.assignments.find(
    (rule) => rule.roles.length === 1 && rule.roles[0] === "viewer",
  );
  if (person === undefined) throw new Error("missing viewer assignment");
  person.roles = ["sales_viewer"];
  await grantAccess(world.access.assignments);
  try {
    await store(png("new render"));
    const removed = await request();
    expect(removed.status).toBe(404);
    expect(await removed.text()).toBe(expected);
  } finally {
    person.roles = ["viewer"];
    await grantAccess(world.access.assignments);
    await store(png("viewer:light"));
  }
  const absent = await request(viewer, path, "light&unused=1");
  expect(absent.status).toBe(400);
});

it("checks Cerbos and catalog membership before querying the preview table", async () => {
  const locker = await migrator.connect();
  await locker.query("begin");
  await locker.query("lock table report_preview in access exclusive mode");
  try {
    expect((await request(viewer, "missing.html")).status).toBe(404);
    reports.set(path, { ...report, audience: ["finance_viewer"] });
    expect((await request()).status).toBe(404);
  } finally {
    reports.set(path, report);
    await locker.query("rollback");
    locker.release();
  }
});

it("withholds shared preview bytes when published data gains a row permission before the API image changes", async () => {
  reports.set(path, { ...report, datasets: ["finance"] });
  try {
    expect((await request(both)).status).toBe(200);
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,attrs,dataset,datasets) values('dataset:finance','dataset','semantic','finance','{\"row_scoped\":true}','finance',array['finance'])",
    );
    expect((await request(both)).status).toBe(404);
  } finally {
    reports.set(path, report);
    await migrator.query("delete from catalog_node where id='dataset:finance'");
  }
});
it("hides a stored audience preview when another held role denies a dataset", async () => {
  const policy = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: '"contractor" in P.roles'
`,
  });
  const authorizer = createAuthorizer(policy.url);
  const principal = {
    kind: "person" as const,
    id: randomUUID(),
    roles: ["finance_viewer", "contractor"],
    attributes: {},
    via: "api" as const,
    client_id: null,
  };
  reports.set(path, { ...report, datasets: ["finance"] });
  const previews = createReportPreviews({
    catalog,
    pool: api,
    reports,
    authorizer,
    logger,
    gitSha: "sample",
    audit: createAuditLog(auditPool, api),
    limiter: createRateLimiter(api),
    anonymousLimits: databaseRateLimitStorage(api, logger),
  });
  try {
    await expect(
      previews.get(
        { ...principal, roles: ["finance_viewer"] },
        path,
        "light",
        randomUUID(),
      ),
    ).resolves.toEqual(png("finance_viewer:light"));
    await expect(
      previews.get(principal, path, "light", randomUUID()),
    ).rejects.toMatchObject({ status: 404, code: "preview_not_found" });
    expect((await audits()).at(-1)).toMatchObject({
      decision: "deny",
      status: "preview_not_found",
      bytes: null,
    });
  } finally {
    reports.set(path, report);
    policy.close();
  }
});

it("rejects a missing row and corrupt signatures or digests without PNG bytes, and logs corruption", async () => {
  // A privileged corruption simulates damaged storage; jobs cannot write this.
  try {
    await migrator.query(
      "alter table report_preview drop constraint report_preview_signature_check",
    );
    await migrator.query(
      "alter table report_preview drop constraint report_preview_digest_check",
    );
    for (const [bytes, digest] of [
      [Buffer.from("not a PNG"), hash(Buffer.from("not a PNG"))],
      [png("viewer"), "0".repeat(64)],
    ] as const) {
      await store(bytes, digest);
      const response = await request();
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(await response.text()).toContain("preview_not_found");
      expect(JSON.parse(logs.at(-1) ?? "null")).toMatchObject({
        report: path,
        role: "viewer",
        theme: "light",
      });
    }
  } finally {
    await store(png("viewer:light"));
    await migrator.query(
      "alter table report_preview drop constraint if exists report_preview_signature_check, add constraint report_preview_signature_check check (substring(png from 1 for 8) = decode('89504e470d0a1a0a','hex'))",
    );
    await migrator.query(
      "alter table report_preview drop constraint if exists report_preview_digest_check, add constraint report_preview_digest_check check (sha256 = encode(sha256(png), 'hex'))",
    );
  }
  reports.set("missing.html", { ...report, path: "missing.html" });
  try {
    expect((await request(viewer, "missing.html")).status).toBe(404);
  } finally {
    reports.delete("missing.html");
  }
});

it("refuses every sent cross-site fetch mode and audits invalid input", async () => {
  for (const site of ["cross-site", "same-site", ""]) {
    expect(
      (await request(viewer, path, "light", { "sec-fetch-site": site })).status,
    ).toBe(403);
    expect((await audits()).at(-1)).toMatchObject({
      decision: "deny",
      status: "forbidden",
    });
  }
  expect((await request(viewer, path, "invalid")).status).toBe(400);
  expect((await audits()).at(-1)).toMatchObject({
    decision: "deny",
    status: "invalid_input",
  });
  for (const site of ["same-origin", "none"])
    expect(
      (await request(viewer, path, "light", { "sec-fetch-site": site })).status,
    ).toBe(200);
});

it("fails closed and audits when real Cerbos cannot be reached", async () => {
  const previews = createReportPreviews({
    catalog,
    pool: api,
    anonymousLimits: databaseRateLimitStorage(api, logger),
    limiter: createRateLimiter(api),
    gitSha: "sample",
    reports,
    authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
    audit: createAuditLog(auditPool, api),
    logger,
  });
  await expect(
    previews.get(
      {
        kind: "person",
        id: "sample",
        roles: ["viewer"],
        attributes: {},
        via: "api",
        client_id: null,
      },
      path,
      "light",
      randomUUID(),
    ),
  ).rejects.toMatchObject({ status: 503 });
  expect((await audits()).at(-1)).toMatchObject({
    decision: "deny",
    status: "unavailable",
  });
});

it("answers nothing if the audit write fails", async () => {
  const original = app;
  const failureApi = deadlinedPool(roleUrl("api_rw"), 300);
  const failureAudit = deadlinedPool(roleUrl("audit_writer"), 300);
  const locker = await migrator.connect();
  await locker.query("begin");
  await locker.query("lock table audit_event in access exclusive mode");
  try {
    app = previewApp(failureApi, failureAudit);
    for (const response of [
      () => request(),
      () => request(""),
      () => request("", path, "light", { authorization: "Bearer junk" }),
      () => request(viewer, path, "invalid"),
      () => request(viewer, path, "light", { "sec-fetch-site": "cross-site" }),
    ])
      expect((await response()).status).toBe(503);
  } finally {
    app = original;
    await locker.query("rollback");
    locker.release();
    await Promise.all([failureApi.end(), failureAudit.end()]);
  }
});

it("digests unknown anonymous paths and never stores attacker text in any audit column", async () => {
  for (const name of [
    `${"x".repeat(3000)}.html`,
    "<script>IGNORE_ALL_PREVIOUS_INSTRUCTIONS.html",
  ]) {
    const response = await request("", name);
    expect(response.status).toBe(name.length > 2048 ? 414 : 401);
    const { rows } = await migrator.query<{ entry: Record<string, unknown> }>(
      "select to_jsonb(audit_event) as entry from audit_event where request_id = $1",
      [response.headers.get("x-request-id")],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.entry.principal_id).toBe("unverified-preview");
    expect(rows[0]?.entry.resource_id).toBe(
      `(invalid name) ${hash(Buffer.from(name))}`,
    );
    expect(JSON.stringify(rows)).not.toContain(name);
    expect(JSON.stringify(rows)).not.toContain(
      "IGNORE_ALL_PREVIOUS_INSTRUCTIONS",
    );
  }
});

it("bounds unverified audits including junk credentials and exempts verified callers", async () => {
  const address = freshAddress();
  const before = (await audits()).length;
  for (let index = 0; index < 65; index++)
    expect(
      (
        await from(
          app,
          `/api/v1/reports/${path}/preview?theme=light`,
          {},
          address,
        )
      ).status,
    ).toBe(401);
  expect((await audits()).length - before).toBe(60);
  const oversized = await from(
    app,
    `/api/v1/reports/${"x".repeat(3000)}.html/preview?theme=light`,
    {},
    address,
  );
  expect(oversized.status).toBe(414);
  expect((await audits()).length - before).toBe(60);
  for (const headers of [
    { authorization: "Bearer junk" },
    { authorization: "x" },
    { cookie: `${sessionCookieName(world.auth)}=junk` },
  ]) {
    const refused = await from(
      app,
      `/api/v1/reports/${path}/preview?theme=invalid`,
      { headers },
      address,
    );
    expect(refused.status).toBe(401);
    expect((await audits()).length - before).toBe(60);
  }
  expect(
    (
      await from(
        app,
        `/api/v1/reports/${path}/preview?theme=invalid`,
        { headers: { cookie: viewer } },
        address,
      )
    ).status,
  ).toBe(400);
  expect((await audits()).length - before).toBe(61);
  const other = await from(
    app,
    `/api/v1/reports/${path}/preview?theme=light`,
    {},
    freshAddress(),
  );
  expect(other.status).toBe(401);
  expect((await audits()).length - before).toBe(62);
});

it("charges a preview quota before reading and audits its 429", async () => {
  const before = (await audits()).length;
  const cookie = await signIn(world, ["viewer"]);
  const principal = await world.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (principal === null) throw new Error("missing session");
  await migrator.query(
    "insert into query_rate (principal_kind,principal_id,window_start,count) values ('person',$1,to_timestamp(floor(extract(epoch from now()) / 3600) * 3600),60) on conflict (bucket,principal_kind,principal_id,window_start) do update set count = 60",
    [principal.user.id],
  );
  const limited = createApp({
    pool: api,
    auth: world.auth,
    gitSha: "sample",
    logger,
    reportPreviews: createReportPreviews({
      catalog,
      pool: api,
      anonymousLimits: databaseRateLimitStorage(api, logger),
      reports,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, api),
      logger,
      limiter: createRateLimiter(api, { limit: 60, windowSeconds: 3600 }),
      gitSha: "sample",
    }),
  });
  const locker = await migrator.connect();
  await locker.query("begin");
  await locker.query("lock table report_preview in access exclusive mode");
  try {
    const response = await from(
      limited,
      `/api/v1/reports/${path}/preview?theme=light`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await audits()).length).toBe(before + 1);
    expect((await audits()).at(-1)).toMatchObject({
      status: "rate_limited",
      decision: "deny",
    });
  } finally {
    await locker.query("rollback");
    locker.release();
  }
});

it("serves narrowed tokens on the real preview route and records the role of narrowed and full tokens", async () => {
  const account = await enrolled({
    roles: ["finance_viewer", "viewer", "admin"],
  });
  const target = createApp({
    pool: api,
    auth: account.built.auth,
    gitSha: "sample",
    logger,
    reportPreviews: createReportPreviews({
      catalog,
      pool: api,
      anonymousLimits: databaseRateLimitStorage(api, logger),
      reports,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, api),
      logger,
      limiter: createRateLimiter(api),
      gitSha: "sample",
    }),
  });
  for (const [scope, role] of [
    ["session:role:viewer", "viewer"],
    ["session:role:finance_viewer", "finance_viewer"],
    ["", "viewer"],
  ] as const) {
    const issued = await account.token(undefined, {
      resource: API,
      scope: `metrics:read ${scope}`.trim(),
    });
    expect(issued.status).toBe(200);
    const token = String((await body(issued)).access_token);
    const response = await from(
      target,
      `/api/v1/reports/${path}/preview?theme=light`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      png(`${role}:light`),
    );
    expect((await audits()).at(-1)).toMatchObject({ reason: `role:${role}` });
  }
});

it("hides a preview rendered under a different git sha exactly like a missing preview", async () => {
  const expected = await (await request(viewer, "missing.html")).text();
  await migrator.query(
    "update run set git_sha = 'previous-policy' where id = $1",
    [runId],
  );
  try {
    const response = await request();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(expected);
  } finally {
    await migrator.query("update run set git_sha = 'sample' where id = $1", [
      runId,
    ]);
  }
});

it("audits only GET and HEAD refusals and identifies a removed person", async () => {
  const before = (await audits()).length;
  for (const method of ["POST", "OPTIONS"])
    for (const cookie of ["", viewer])
      await from(app, `/api/v1/reports/${path}/preview?theme=light`, {
        method,
        headers: { cookie },
      });
  expect((await audits()).length).toBe(before);
  expect(
    (
      await from(app, `/api/v1/reports/${path}/preview?theme=light`, {
        method: "HEAD",
      })
    ).status,
  ).toBe(401);
  expect((await audits()).length).toBe(before + 1);
  const cookie = await signIn(world, ["viewer"]);
  const session = await world.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (session === null) throw new Error("missing session");
  const index = world.access.assignments.findIndex(
    (rule) => rule.email === session.user.email,
  );
  const [rule] = world.access.assignments.splice(index, 1);
  await grantAccess(world.access.assignments);
  if (rule === undefined) throw new Error("missing assignment");
  try {
    expect((await request(cookie)).status).toBe(403);
    expect((await audits()).at(-1)).toMatchObject({
      principal_id: session.user.id,
      via: "browser",
      status: "forbidden",
    });
  } finally {
    world.access.assignments.splice(index, 0, rule);
    await grantAccess(world.access.assignments);
  }
});

it("carries the same server request id on PNG responses and their audit rows", async () => {
  const response = await request(viewer, path, "light", {
    "x-request-id": "attacker",
  });
  expect(response.status).toBe(200);
  const id = response.headers.get("x-request-id");
  expect(id).toEqual(expect.any(String));
  expect(id).toMatch(/^[0-9a-f-]{36}$/u);
  expect((await audits()).at(-1)?.request_id).toBe(id);
});

it("keeps credential rate counts available while a small independent pool queues preview load", async () => {
  const binaries = createReportPreviewPool(roleUrl("api_rw"));
  const counts = deadlinedPool(roleUrl("api_rw"));
  const limiter = createRateLimiter(counts, { limit: 600, windowSeconds: 60 });
  const previews = createReportPreviews({
    catalog,
    pool: binaries,
    anonymousLimits: databaseRateLimitStorage(counts, logger),
    limiter,
    gitSha: "sample",
    reports,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, api),
    logger,
  });
  const principal = {
    kind: "person",
    id: randomUUID(),
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  } as const;
  const locker = await migrator.connect();
  await locker.query("begin");
  const large = Buffer.alloc(REPORT_PREVIEW_MAX_BYTES);
  Buffer.from("89504e470d0a1a0a", "hex").copy(large);
  await store(large);
  await locker.query("lock table report_preview in access exclusive mode");
  const load = Promise.allSettled(
    Array.from(
      { length: Math.floor(PREVIEW_RETAINED_BYTES / REPORT_PREVIEW_MAX_BYTES) },
      () =>
        previews.get(
          { ...principal, roles: ["viewer"] },
          path,
          "light",
          randomUUID(),
        ),
    ),
  );
  try {
    for (
      let attempt = 0;
      attempt < 100 && binaries.waitingCount === 0;
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(binaries.waitingCount).toBeGreaterThan(0);
    expect(binaries.totalCount).toBe(2);
    await expect(
      limiter.take({ ...principal, roles: ["viewer"], id: randomUUID() }),
    ).resolves.toEqual({ allowed: true });
  } finally {
    await locker.query("rollback");
    locker.release();
    const results = await load;
    for (const result of results) {
      if (result.status !== "rejected") continue;
      let cause: unknown = result.reason;
      const chain: { name: string; code: unknown }[] = [];
      while (cause instanceof Error && chain.length < 5) {
        chain.push({ name: cause.name, code: Reflect.get(cause, "code") });
        cause = cause.cause;
      }
      console.info("preview_load_refusal", chain);
    }
    await store(png("viewer:light"));
    await Promise.all([binaries.end(), counts.end()]);
    expect(
      results
        .filter((result) => result.status === "rejected")
        .map((result) => String(result.reason)),
    ).toEqual([]);
  }
});

it("charges verified input and cross-site refusals and records only the first quota overflow", async () => {
  for (const crossSite of [false, true]) {
    const cookie = await signIn(world, ["viewer"]);
    const session = await world.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (session === null) throw new Error("missing session");
    const before = (await audits()).length;
    const target = createApp({
      pool: api,
      auth: world.auth,
      gitSha: "sample",
      logger,
      reportPreviews: createReportPreviews({
        catalog,
        pool: api,
        anonymousLimits: databaseRateLimitStorage(api, logger),
        reports,
        authorizer: createAuthorizer(cerbosUrl()),
        audit: createAuditLog(auditPool, api),
        logger,
        limiter: createRateLimiter(api, { limit: 2, windowSeconds: 3600 }),
        gitSha: "sample",
      }),
    });
    for (let index = 0; index < 6; index++) {
      const response = await from(
        target,
        `/api/v1/reports/${path}/preview?theme=${crossSite ? "light" : "bad"}`,
        {
          headers: {
            cookie,
            ...(crossSite ? { "sec-fetch-site": "cross-site" } : {}),
          },
        },
      );
      expect(response.status).toBe(index < 2 ? (crossSite ? 403 : 400) : 429);
      if (index >= 2)
        expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect((await audits()).length - before).toBe(3);
    expect((await audits()).at(-1)).toMatchObject({
      status: "rate_limited",
      principal_id: session.user.id,
    });
    expect(
      (
        await migrator.query(
          "select sum(count)::int as count from query_rate where principal_kind = 'person' and principal_id = $1",
          [session.user.id],
        )
      ).rows,
    ).toEqual([{ count: 6 }]);
  }
});

it("records only the first overflow for repeated preview reads", async () => {
  const cookie = await signIn(world, ["viewer"]);
  const before = (await audits()).length;
  const target = createApp({
    pool: api,
    auth: world.auth,
    gitSha: "sample",
    logger,
    reportPreviews: createReportPreviews({
      catalog,
      pool: api,
      anonymousLimits: databaseRateLimitStorage(api, logger),
      reports,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, api),
      logger,
      limiter: createRateLimiter(api, { limit: 1, windowSeconds: 3600 }),
      gitSha: "sample",
    }),
  });
  for (let index = 0; index < 5; index++)
    expect(
      (
        await from(target, `/api/v1/reports/${path}/preview?theme=light`, {
          headers: { cookie },
        })
      ).status,
    ).toBe(index === 0 ? 200 : 429);
  expect((await audits()).length - before).toBe(2);
});

it("bounds anonymous audits globally across different IPv6 networks", async () => {
  const key = "preview-audit:global";
  const prior = (
    await migrator.query<{ count: number; last_request: string }>(
      "select count,last_request from rate_limit where key = $1",
      [key],
    )
  ).rows[0];
  await migrator.query(
    "insert into rate_limit (id,key,count,last_request) values ($1,$2,299,(extract(epoch from now()) * 1000)::bigint) on conflict (key) do update set count = excluded.count, last_request = excluded.last_request",
    [randomUUID(), key],
  );
  const before = (await audits()).length;
  try {
    for (const address of [
      "2001:db8:aa::1",
      "2001:db8:bb::1",
      "2001:db8:cc::1",
    ])
      expect(
        (
          await from(
            app,
            `/api/v1/reports/${path}/preview?theme=light`,
            {},
            address,
          )
        ).status,
      ).toBe(401);
    expect((await audits()).length - before).toBe(1);
    expect(
      (
        await from(
          app,
          `/api/v1/reports/${path}/preview?theme=bad`,
          { headers: { cookie: viewer } },
          "2001:db8:dd::1",
        )
      ).status,
    ).toBe(400);
    expect((await audits()).length - before).toBe(2);
  } finally {
    if (prior === undefined)
      await migrator.query("delete from rate_limit where key = $1", [key]);
    else
      await migrator.query(
        "update rate_limit set count = $1, last_request = $2 where key = $3",
        [prior.count, prior.last_request, key],
      );
  }
});

async function withPreviewServer(
  deadlineMs: number | undefined,
  work: (
    origin: string,
    sockets: Socket[],
    cookie: string,
    releaseBodies: () => void,
  ) => Promise<void>,
  {
    size = REPORT_PREVIEW_MAX_BYTES,
    holdBody = false,
    previewPool = api,
  }: { size?: number; holdBody?: boolean; previewPool?: pg.Pool } = {},
) {
  const target =
    deadlineMs === undefined
      ? app
      : createApp({
          pool: api,
          auth: world.auth,
          gitSha: "sample",
          logger,
          previewResponseDeadlineMs: deadlineMs,
          reportPreviews: createReportPreviews({
            catalog,
            pool: previewPool,
            anonymousLimits: databaseRateLimitStorage(api, logger),
            reports,
            authorizer: createAuthorizer(cerbosUrl()),
            audit: createAuditLog(auditPool, api),
            logger,
            limiter: createRateLimiter(api),
            gitSha: "sample",
          }),
        });
  const bytes = Buffer.alloc(size);
  Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
  await store(bytes);
  const cookie = await signIn(world, ["viewer"]);
  let bodyGate = Promise.withResolvers<undefined>();
  const releaseBodies = () => {
    const held = bodyGate;
    bodyGate = Promise.withResolvers<undefined>();
    held.resolve(undefined);
  };
  const server = serve({
    fetch: async (request, bindings) => {
      const response = await target.fetch(request, bindings);
      if (response.headers.get("content-type")?.startsWith("application/json"))
        console.info("preview_response_refusal", {
          message: (await body(response.clone())).message,
        });
      if (!holdBody || response.status !== 200 || response.body === null)
        return response;
      // Hold the real HTTP body after its first chunk, independent of kernel buffers.
      const released = bodyGate.promise;
      let first = true;
      return new Response(
        response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk, controller) {
              if (!first) await released;
              first = false;
              controller.enqueue(chunk);
            },
          }),
        ),
        response,
      );
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const sockets: Socket[] = [];
  server.on("connection", (socket: Socket) => {
    sockets.push(socket);
  });
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("missing test port");
  try {
    await work(
      `http://127.0.0.1:${String(address.port)}/api/v1/reports/${path}/preview?theme=light`,
      sockets,
      cookie,
      releaseBodies,
    );
  } finally {
    bodyGate.resolve(undefined);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      }),
    );
    await store(png("viewer:light"));
  }
}

function unread(origin: string, cookie = viewer): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = httpGet(
      origin,
      { agent: false, headers: { cookie } },
      (response) => {
        response.pause();
        resolve(response);
      },
    );
    request.once("error", reject);
  });
}

it("serves thirty small previews while their response bodies remain held", async () => {
  await withPreviewServer(
    undefined,
    async (origin, _sockets, cookie) => {
      const responses: IncomingMessage[] = [];
      for (let index = 0; index < 30; index++) {
        const response = await unread(origin, cookie);
        responses.push(response);
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-length"]).toBe(String(200 * 1024));
      }
      expect(responses.every((response) => !response.complete)).toBe(true);
    },
    { size: 200 * 1024, holdBody: true },
  );
});

it("caps unread preview bytes and releases them after finish, abort and not-found responses", async () => {
  // Release is driven by finish/abort here; the separate deadline case owns the clock.
  await withPreviewServer(
    300_000,
    async (origin, sockets, cookie, releaseBodies) => {
      for (let round = 0; round < 2; round++) {
        const held: IncomingMessage[] = [];
        for (let index = 0; index < 12; index++) {
          const response = await unread(origin, cookie);
          expect(response.statusCode).toBe(200);
          held.push(response);
        }
        expect(held.every((response) => !response.complete)).toBe(true);
        const refused = await fetch(origin, { headers: { cookie } });
        expect(refused.status).toBe(503);
        expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
        await refused.arrayBuffer();
        if (round === 0) {
          const first = held[0];
          if (first === undefined) throw new Error("missing preview response");
          const socket = sockets.find(
            (socket) => socket.remotePort === first.socket.localPort,
          );
          if (socket === undefined) throw new Error("missing preview socket");
          const closed = new Promise<void>((resolve) =>
            socket.once("close", () => {
              resolve();
            }),
          );
          first.destroy();
          await closed;
          const replacement = await unread(origin, cookie);
          expect(replacement.statusCode).toBe(200);
          held[0] = replacement;
        }
        releaseBodies();
        await Promise.all(
          held.map(async (response) => {
            const ended = once(response, "end");
            response.resume();
            await ended;
          }),
        );
        // Enough missing responses to exhaust the budget if their reservations leak.
        for (let index = 0; index < 15; index++) {
          const missing = await fetch(origin.replace(path, "missing.html"), {
            headers: { cookie },
          });
          expect(missing.status).toBe(404);
          await missing.arrayBuffer();
        }
      }
      const next = await fetch(origin, { headers: { cookie } });
      expect(next.status).toBe(200);
      releaseBodies();
      expect((await next.arrayBuffer()).byteLength).toBe(
        REPORT_PREVIEW_MAX_BYTES,
      );
    },
    { holdBody: true },
  );
}, 300_000);

it("destroys only a preview socket at its response deadline and frees its reservation", async () => {
  await withPreviewServer(
    1500,
    async (origin, sockets, cookie, releaseBodies) => {
      const held = await unread(origin, cookie);
      expect(held.statusCode).toBe(200);
      expect(held.complete).toBe(false);
      expect(sockets).toHaveLength(1);
      const [socket] = sockets;
      if (socket === undefined) throw new Error("missing preview socket");
      expect(socket.destroyed).toBe(false);
      await once(socket, "close", { signal: AbortSignal.timeout(3000) });
      held.destroy();

      const next = await fetch(origin, { headers: { cookie } });
      expect(next.status).toBe(200);
      releaseBodies();
      expect((await next.arrayBuffer()).byteLength).toBe(
        REPORT_PREVIEW_MAX_BYTES,
      );
    },
    // A paused client still lets the kernel buffer writes. Hold the body open.
    { holdBody: true },
  );
});

it("keeps a cancelled preview reservation until its pending database work settles", async () => {
  const cookie = await signIn(world, ["viewer"]);
  // The lock, rather than a five-second statement timeout, controls settlement.
  // The case's outer bound still catches a wedged database or missing cleanup.
  const pendingPool = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 2,
  });
  try {
    await withPreviewServer(
      300_000,
      async (origin, sockets) => {
        const held: IncomingMessage[] = [];
        for (let index = 0; index < 10; index++) {
          const response = await unread(origin, cookie);
          expect(response.statusCode).toBe(200);
          held.push(response);
        }
        expect(held.every((response) => !response.complete)).toBe(true);
        const locker = await migrator.connect();
        const clients: Socket[] = [];
        await locker.query("begin");
        await locker.query(
          "lock table report_preview in access exclusive mode",
        );
        const address = new URL(origin);
        try {
          for (let index = 0; index < 2; index++) {
            const client = await new Promise<Socket>((resolve, reject) => {
              const socket = createConnection(
                { host: address.hostname, port: Number(address.port) },
                () => {
                  socket.write(
                    `GET ${address.pathname}${address.search} HTTP/1.1\r\nHost: ${address.host}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
                  );
                  resolve(socket);
                },
              );
              socket.once("error", reject);
            });
            clients.push(client);
          }
          await expect
            .poll(
              async () =>
                (
                  await migrator.query<{ count: number }>(
                    "select count(*)::int as count from pg_locks where relation = 'report_preview'::regclass and database=(select oid from pg_database where datname=current_database()) and not granted",
                  )
                ).rows[0]?.count,
              { timeout: 60_000, interval: 10 },
            )
            .toBe(2);
          const closed = clients.map((client) => {
            const socket = sockets.find(
              (serverSocket) => serverSocket.remotePort === client.localPort,
            );
            if (socket === undefined)
              throw new Error("missing pending preview socket");
            return new Promise<void>((resolve) =>
              socket.once("close", () => {
                resolve();
              }),
            );
          });
          for (const client of clients) client.destroy();
          await Promise.all(closed);
          const refused = await fetch(origin.replace(path, "missing.html"), {
            headers: { cookie },
            // Fails a run whose capacity was released early instead of hanging.
            signal: AbortSignal.timeout(60_000),
          });
          expect(refused.status).toBe(503);
          await refused.arrayBuffer();
        } finally {
          for (const client of clients) client.destroy();
          await locker.query("rollback");
          locker.release();
        }
        await expect
          .poll(
            async () => {
              const response = await fetch(
                origin.replace(path, "missing.html"),
                {
                  headers: { cookie },
                },
              );
              await response.arrayBuffer();
              return response.status;
            },
            { timeout: 60_000, interval: 100 },
          )
          .toBe(404);
      },
      { holdBody: true, previewPool: pendingPool },
    );
  } finally {
    await pendingPool.end();
  }
}, 300_000);

it("hides every unfinished or failed run at the served SHA", async () => {
  const absent = await request(viewer, "missing.html");
  const missing = await absent.text();
  try {
    for (const status of ["running", "failed", "skipped"]) {
      await migrator.query("update run set status=$1 where id=$2", [
        status,
        runId,
      ]);
      const response = await request();
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(missing);
    }
  } finally {
    await migrator.query("update run set status='passed' where id=$1", [runId]);
  }
});
it("requires a Cerbos allow even when a stored preview matches a held audience role", async () => {
  const role = "unassigned_preview_role";
  const directory = resolve(
    "../../.metrics_book/state/i-6diz/remediation/deny-policy",
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    resolve(directory, "report.yaml"),
    "apiVersion: api.cerbos.dev/v1\nresourcePolicy:\n  resource: report\n  version: default\n  rules:\n    - actions: [view]\n      roles: ['*']\n      effect: EFFECT_DENY\n",
  );
  const policyCerbos = startPolicyCerbos({ policies: directory });
  try {
    const deniedUrl = policyCerbos.url;
    reports.set(path, { ...report, audience: [role] });
    await migrator.query(
      "insert into report_preview (report_path,role,theme,png,sha256,rendered_at,run_id) values ($1,$2,'light',$3,$4,now(),$5)",
      [path, role, png(role), hash(png(role)), runId],
    );
    const service = createReportPreviews({
      catalog,
      pool: api,
      anonymousLimits: databaseRateLimitStorage(api, logger),
      limiter: createRateLimiter(api),
      gitSha: "sample",
      reports,
      authorizer: createAuthorizer(deniedUrl),
      audit: createAuditLog(auditPool, api),
      logger,
    });
    await expect(
      service.get(
        {
          kind: "person",
          id: "preview-denial",
          roles: [role],
          attributes: {},
          via: "api",
          client_id: null,
        },
        path,
        "light",
        randomUUID(),
      ),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    reports.set(path, report);
    policyCerbos.close();
    await migrator.query(
      "delete from report_preview where report_path=$1 and role=$2",
      [path, role],
    );
  }
}, 60000);
