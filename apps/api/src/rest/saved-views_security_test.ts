import pg from "pg";
import { z } from "zod";
import { afterAll, expect, it } from "vitest";
import {
  BASE,
  build,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import type { Principal } from "../access/principal.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { invalidName } from "../services/audit-name.js";
import { createSavedViews } from "../services/saved-views.js";

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const savedViews = createSavedViews({ pool, audit });
const built = build([]);
const application = (auth = built.auth) =>
  createApp({
    pool,
    auth,
    logger,
    gitSha: "saved-views",
    savedViews,
    apiKeys: apiKeyRuntime(pool),
  });
const app = application();
afterAll(async () => {
  await auditPool.end();
});

const route = "/api/v1/me/views";
const view = {
  page_path: "sales/overview",
  name: "Nordics",
  search_params: { country: ["DK", "SE"], period: "last_90_days" },
};
const viewShape = z.object({
  id: z.uuid(),
  page_path: z.string(),
  name: z.string(),
  search_params: z.record(z.string(), z.unknown()),
  created_at: z.string(),
});
function post(cookie: string, body: unknown, origin = BASE) {
  return from(app, route, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
function remove(cookie: string, id: string, origin = BASE) {
  return from(app, `${route}/${id}`, {
    method: "DELETE",
    headers: { cookie, origin },
  });
}
async function list(cookie: string, page?: string) {
  const response = await from(
    app,
    page === undefined ? route : `${route}?page=${encodeURIComponent(page)}`,
    { headers: { cookie } },
  );
  expect(response.status).toBe(200);
  return z.object({ views: z.array(viewShape) }).parse(await response.json())
    .views;
}
async function refusal(response: Response) {
  return z
    .object({ error: z.string(), field: z.string().nullable() })
    .parse(await response.json());
}

it("requires a credential to list, create and delete views", async () => {
  expect((await from(app, route)).status).toBe(401);
  expect(
    (
      await from(app, route, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify(view),
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await from(app, `${route}/7ca1354f-579a-4a72-9802-a2747c12a4c2`, {
        method: "DELETE",
        headers: { origin: BASE },
      })
    ).status,
  ).toBe(401);
});

it("lists and deletes only the signed-in person's own views", async () => {
  const owner = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const created = await post(owner, { ...view, name: "  Nordics  " });
  const body: unknown = await created.json();
  expect(created.status, JSON.stringify(body)).toBe(200);
  const saved = viewShape.parse(body);
  expect(saved).toMatchObject({ ...view, name: "Nordics" });
  await post(owner, { ...view, page_path: "finance/margins", name: "EU" });

  expect((await list(owner)).map(({ name }) => name).sort()).toEqual([
    "EU",
    "Nordics",
  ]);
  expect(await list(owner, "sales/overview")).toEqual([saved]);
  expect(await list(other)).toEqual([]);
  expect(await list(other, "sales/overview")).toEqual([]);

  // The same name on the other person's account is theirs, not a conflict.
  expect((await post(other, view)).status).toBe(200);
  expect((await list(owner, "sales/overview")).map(({ id }) => id)).toEqual([
    saved.id,
  ]);

  // Another person's view answers exactly like a missing one.
  const foreign = await remove(other, saved.id);
  const missing = await remove(other, "7ca1354f-579a-4a72-9802-a2747c12a4c2");
  expect(foreign.status).toBe(404);
  expect(await foreign.text()).toBe(await missing.text());
  expect(await list(owner, "sales/overview")).toEqual([saved]);

  expect(
    (await remove(owner, saved.id, "https://attacker.example")).status,
  ).toBe(403);
  expect((await post(owner, view, "https://attacker.example")).status).toBe(
    403,
  );
  expect(
    (
      await from(app, `${route}?user_id=someone_else`, {
        headers: { cookie: owner },
      })
    ).status,
  ).toBe(400);
  expect((await post(owner, { ...view, user_id: "someone" })).status).toBe(400);

  expect(await (await remove(owner, saved.id)).json()).toEqual({
    removed: true,
  });
  expect(await list(owner, "sales/overview")).toEqual([]);
  expect((await remove(owner, saved.id)).status).toBe(404);
});

it("refuses a duplicate name, a bad name, oversized and non-string params", async () => {
  const owner = await signIn(built, ["viewer"]);
  expect((await post(owner, view)).status).toBe(200);
  const duplicate = await post(owner, { ...view, name: " Nordics " });
  expect(duplicate.status).toBe(409);
  expect(await refusal(duplicate)).toMatchObject({
    error: "views.name_exists",
    field: "name",
  });

  const oversized = await post(owner, {
    ...view,
    name: "Big",
    search_params: { country: "x".repeat(4096) },
  });
  expect(oversized.status).toBe(400);
  expect(await refusal(oversized)).toMatchObject({
    error: "invalid_body",
    field: "search_params",
  });
  for (const [name, search_params] of [
    ["", view.search_params],
    ["   ", view.search_params],
    ["x".repeat(61), view.search_params],
    ["Nested", { country: [["DK"]] }],
    ["Number", { limit: 5 }],
    ["Null", { country: null }],
  ] as const) {
    const refused = await post(owner, { ...view, name, search_params });
    expect(refused.status, name).toBe(400);
    expect(["invalid_body", "invalid_input"], name).toContain(
      (await refusal(refused)).error,
    );
  }
  expect((await post(owner, { ...view, name: "x".repeat(60) })).status).toBe(
    200,
  );
  for (const page_path of ["", "../admin", "sales//overview", "a\\b"]) {
    const refused = await post(owner, { ...view, name: "Path", page_path });
    expect(refused.status, page_path).toBe(400);
    expect((await refusal(refused)).field, page_path).toBe("page_path");
  }
  expect(
    (await list(owner))
      .map(({ name }) => name.length)
      .sort((left, right) => left - right),
  ).toEqual([7, 60]);
});

it("refuses a service account and records the denial", async () => {
  const account = await withApiKeys();
  const { key } = await account.make();
  const keyed = application(account.built.auth);
  const headers = { authorization: `Bearer ${key}` };
  for (const response of [
    await from(keyed, route, { headers }),
    await from(keyed, route, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(view),
    }),
    await from(keyed, `${route}/7ca1354f-579a-4a72-9802-a2747c12a4c2`, {
      method: "DELETE",
      headers,
    }),
  ]) {
    expect(response.status).toBe(403);
    expect((await refusal(response)).error).toBe("views.person_required");
  }
  const denied = await pool.query<{ action: string }>(
    "select action from audit_event where resource_kind='saved_view' and principal_kind='service_account' and decision='deny' and status='views.person_required' order by id desc limit 3",
  );
  expect(denied.rows.map(({ action }) => action).sort()).toEqual([
    "create",
    "list",
    "remove",
  ]);
});

it("refuses a person's view routes during a real impersonation", async () => {
  const admin = await signIn(built, ["admin"]);
  const targetCookie = await signIn(built, ["viewer"]);
  const target = await built.auth.api.getSession({
    headers: new Headers({ cookie: targetCookie }),
  });
  if (!target) throw new Error("Missing target");
  const own = await post(targetCookie, { ...view, name: "Target's own" });
  expect(own.status).toBe(200);
  const ownId = viewShape.parse(await own.json()).id;
  const started = await from(app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: admin,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: target.user.id }),
  });
  expect(started.status).toBe(200);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  // Through the app the impersonation guard refuses before the route.
  for (const response of [
    await from(app, route, { headers: { cookie } }),
    await post(cookie, { ...view, name: "Impersonated" }),
    await remove(cookie, ownId),
  ]) {
    expect(response.status).toBe(403);
    const body = z
      .object({ error: z.string(), code: z.string().optional() })
      .parse(await response.json());
    expect(body.code ?? body.error).toBe("access.impersonation_read_only");
  }
  // The service sees the lease the route started, as the guard would pass it on.
  const lease = await migrator.query<{
    id: string;
    actor_person_id: string;
    actor_session_id: string;
    target_session_id: string;
    expires_at: Date;
  }>(
    "select id,actor_person_id,actor_session_id,target_session_id,expires_at from access_impersonation where target_person_id=$1 and ended_at is null",
    [target.user.id],
  );
  const [startedLease] = lease.rows;
  if (!startedLease) throw new Error("Missing impersonation lease");
  const impersonated: Principal = {
    kind: "person",
    id: target.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: startedLease.target_session_id },
    impersonation: {
      id: startedLease.id,
      actor_person_id: startedLease.actor_person_id,
      actor_session_id: startedLease.actor_session_id,
      expires_at: startedLease.expires_at.toISOString(),
    },
  };
  for (const attempt of [
    () => savedViews.list(impersonated, crypto.randomUUID()),
    () => savedViews.create(impersonated, crypto.randomUUID(), view),
    () => savedViews.remove(impersonated, crypto.randomUUID(), { id: ownId }),
  ])
    // At the service the refusal is views.person_required, before any read or
    // write; the guard above has already recorded the deny.
    await expect(attempt()).rejects.toMatchObject({
      status: 403,
      code: "views.person_required",
    });
  // The impersonated person's views are exactly as they left them.
  expect((await list(targetCookie)).map(({ id }) => id)).toEqual([ownId]);
});

it("refuses a page export renderer and an MCP token of a real person", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  const person: Principal = {
    kind: "person",
    id: session.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  // The same person in their own browser may list views: only the credential differs.
  await expect(savedViews.list(person, crypto.randomUUID())).resolves.toEqual({
    views: [],
  });
  const renderer: Principal = {
    ...person,
    page_export: {
      id: crypto.randomUUID(),
      catalog_datasets: [],
      query_datasets: [],
      row_scopes: {},
      alert_sources: {},
      record_sources: {},
      alert_rules: [],
      reference_date: "2026-11-30",
      conditions: [],
      format: "pdf",
      filters: [],
    },
  };
  const mcp: Principal = {
    ...person,
    via: "mcp",
    client_id: "mb-cli",
    sid: session.session.id,
  };
  for (const principal of [renderer, mcp]) {
    const requestId = crypto.randomUUID();
    for (const attempt of [
      () => savedViews.list(principal, requestId),
      () => savedViews.create(principal, requestId, view),
      () =>
        savedViews.remove(principal, requestId, {
          id: "7ca1354f-579a-4a72-9802-a2747c12a4c2",
        }),
    ])
      await expect(attempt()).rejects.toMatchObject({
        status: 403,
        code: "views.person_required",
      });
    const denied = await pool.query<{ action: string }>(
      "select action from audit_event where request_id=$1 and resource_kind='saved_view' and decision='deny' and status='views.person_required'",
      [requestId],
    );
    expect(denied.rows.map(({ action }) => action).sort()).toEqual([
      "create",
      "list",
      "remove",
    ]);
  }
  expect(await list(cookie)).toEqual([]);
});

it("refuses an anonymous demo visitor, a service account and another app", async () => {
  const base: Principal = {
    kind: "person",
    id: "saved-views-principal",
    roles: ["viewer"],
    attributes: {},
    via: "api",
    client_id: "another-app",
  };
  for (const principal of [
    {
      ...base,
      kind: "anonymous" as const,
      id: "anonymous",
      via: "browser" as const,
      client_id: null,
    },
    base,
    { ...base, kind: "service_account" as const, via: "browser" as const },
  ])
    await expect(
      savedViews.list(principal, crypto.randomUUID()),
    ).rejects.toMatchObject({ status: 403, code: "views.person_required" });
});

it("lets the database refuse a bad row and any change to a saved view", async () => {
  const owner = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie: owner }),
  });
  if (!session) throw new Error("Missing person");
  const insert = (name: string, searchParams: string) =>
    pool
      .query(
        "insert into saved_view(user_id,page_path,name,search_params) values($1,'p',$2,$3::jsonb)",
        [session.user.id, name, searchParams],
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
  expect(await insert("ok", '{"a":["b"]}')).toBeNull();
  for (const [name, searchParams, constraint] of [
    ["ok", "{}", "saved_view_owner_page_name"],
    [" padded", "{}", "saved_view_name"],
    ["list", "[]", "saved_view_search_params"],
    ["deep", '{"a":{"b":"c"}}', "saved_view_search_params"],
    [
      "big",
      JSON.stringify({ a: "x".repeat(4100) }),
      "saved_view_search_params",
    ],
  ] as const)
    expect(await insert(name, searchParams), name).toMatchObject({
      constraint,
    });
  await expect(
    pool.query(
      "insert into saved_view(page_path,name,search_params) values('p','n','{}')",
    ),
  ).rejects.toMatchObject({ code: "23502" });
  await expect(
    pool.query("update saved_view set name='renamed' where user_id=$1", [
      session.user.id,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query(
      "insert into saved_view(id,user_id,page_path,name,search_params) values(gen_random_uuid(),$1,'p','id','{}')",
      [session.user.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await migrator.query("delete from saved_view where user_id=$1", [
    session.user.id,
  ]);
});

it("records the created view's id and audits before the change commits", async () => {
  const owner = await signIn(built, ["viewer"]);
  const created = await post(owner, { ...view, name: "Audited" });
  expect(created.status).toBe(200);
  const saved = viewShape.parse(await created.json());
  const allowed = async () =>
    (
      await pool.query<{ action: string }>(
        "select action from audit_event where resource_kind='saved_view' and resource_id=$1 and decision='allow' order by id",
        [saved.id],
      )
    ).rows.map(({ action }) => action);
  expect(await allowed()).toEqual(["create"]);
  expect((await remove(owner, saved.id)).status).toBe(200);
  expect(await allowed()).toEqual(["create", "remove"]);

  // When the audit row cannot be written, neither change lands.
  const failing = createSavedViews({
    pool,
    audit: { ...audit, record: () => Promise.reject(new Error("audit down")) },
  });
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie: owner }),
  });
  if (!session) throw new Error("Missing person");
  const person: Principal = {
    kind: "person",
    id: session.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  await expect(
    failing.create(person, crypto.randomUUID(), { ...view, name: "Lost" }),
  ).rejects.toMatchObject({ code: "unavailable" });
  const kept = await post(owner, { ...view, name: "Kept" });
  const keptId = viewShape.parse(await kept.json()).id;
  await expect(
    failing.remove(person, crypto.randomUUID(), { id: keptId }),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect((await list(owner)).map(({ name }) => name)).toEqual(["Kept"]);
});

it("refuses a page filter that is not a page path and records only its digest", async () => {
  const owner = await signIn(built, ["viewer"]);
  for (const [page, encoded] of [
    ["\u0000", "%00"],
    ["../admin", "..%2Fadmin"],
    ["a\\b", "a%5Cb"],
  ] as const) {
    const response = await from(app, `${route}?page=${encoded}`, {
      headers: { cookie: owner },
    });
    expect(response.status, page).toBe(400);
    expect(await refusal(response), page).toMatchObject({
      error: "invalid_body",
      field: "page",
    });
    expect(
      (
        await pool.query(
          "select 1 from audit_event where resource_kind='saved_view' and action='list' and decision='deny' and status='invalid_body' and resource_id=$1",
          [invalidName(page)],
        )
      ).rowCount,
      page,
    ).toBe(1);
  }
  expect(
    (
      await pool.query(
        "select 1 from audit_event where resource_kind='saved_view' and resource_id like '%admin%'",
      )
    ).rowCount,
  ).toBe(0);
});

it("caps a person's views at 100 in the database and answers views.limit_reached", async () => {
  const owner = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie: owner }),
  });
  if (!session) throw new Error("Missing person");
  await pool.query(
    "insert into saved_view(user_id,page_path,name,search_params) select $1,'sales/overview','View '||g,'{}' from generate_series(1,100) g",
    [session.user.id],
  );
  const refused = await post(owner, { ...view, name: "One too many" });
  expect(refused.status).toBe(409);
  z.object({
    error: z.literal("views.limit_reached"),
    field: z.literal("views"),
    value: z.literal(100),
    rule: z.string().min(1),
    suggestion: z.string().min(1),
  }).parse(await refused.json());
  await expect(
    pool.query(
      "insert into saved_view(user_id,page_path,name,search_params) values($1,'p','direct','{}')",
      [session.user.id],
    ),
  ).rejects.toMatchObject({ code: "23514", constraint: "saved_view_limit" });
  // The cap is per person: someone else still saves.
  expect((await post(other, view)).status).toBe(200);
  await migrator.query("delete from saved_view where user_id=$1", [
    session.user.id,
  ]);
  expect((await post(owner, view)).status).toBe(200);
});
