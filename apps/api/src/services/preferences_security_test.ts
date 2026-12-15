import { grantAccess } from "../../test/database-grants.js";
import { channel } from "node:diagnostics_channel";
import { decodeJwt } from "jose";
import { connect, forge, auth as oauthAuth } from "../../test/mcp-harness.js";
import { startPolicyCerbos } from "../../test/policy-cerbos.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { AuthorizerUnavailable } from "../access/authorize.js";
import { shapeKey } from "../access/reader-shape.js";
import { afterAll, expect, it } from "vitest";
import {
  BASE,
  authorizer,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
  enrolled,
  MCP,
} from "../../test/service-account.js";
import { roleUrl, withLockWait } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createAuthorizer } from "../access/authorize.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createPreferences, requireSession } from "./preferences.js";

const built = build([]);
const auditPool = deadlinedPool(withLockWait(roleUrl("audit_writer"), 100));
afterAll(() => auditPool.end());
const request = (
  cookie: string,
  theme?: unknown,
  extra: Record<string, string> = {},
) =>
  from(built.app, `/api/v1/me${theme === undefined ? "" : "/preferences"}`, {
    method: theme === undefined ? "GET" : "PUT",
    headers: {
      cookie,
      origin: BASE,
      "content-type": "application/json",
      ...extra,
    },
    ...(theme !== undefined && { body: JSON.stringify({ theme }) }),
  });

it("returns only the person's profile with system default and Cerbos's admin decision", async () => {
  for (const [roles, may_admin] of [
    [[], false],
    [["viewer"], false],
    [["admin"], true],
    [["ops_reader"], true],
  ] as const) {
    const cookie = await signIn(built, [...roles]);
    const response = await request(cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (session === null) throw new Error("No test session");
    expect(await body(response)).toEqual({
      kind: "person",
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      theme: "system",
      may_admin,
      // Admins alone, until the project's own policy says otherwise.
      may_open_secrets: roles.some((role) => role === "admin"),
      // The reader's shape, as the answer warm-up keys it.
      access_version: shapeKey({
        roles: roles.length === 0 ? ["no_permissions"] : [...roles],
        attributes: {},
      }),
    });
  }
});

it("reports an access version that changes with the roles and the attributes row rules and masking read", async () => {
  const version = async (
    roles: string[],
    attributes?: Record<string, string[]>,
  ) =>
    (await body(await request(await signIn(built, roles, attributes))))
      .access_version;
  const viewer = await version(["viewer"], { region: ["eu"] });
  expect(viewer).toMatch(/^[0-9a-f]{16}$/);
  // Another person of the same shape shares it, so it names no one.
  expect(await version(["viewer"], { region: ["eu"] })).toBe(viewer);
  expect(await version(["viewer"], { region: ["us"] })).not.toBe(viewer);
  expect(await version(["viewer", "admin"], { region: ["eu"] })).not.toBe(
    viewer,
  );
});

it("persists every theme on the caller's row only, including a person whose only role grants nothing", async () => {
  const first = await signIn(built, []);
  const second = await signIn(built, ["viewer"]);
  const untouched = await body(await request(second));
  for (const theme of ["dark", "light", "system"]) {
    expect((await request(first, theme)).status).toBe(200);
    expect(await body(await request(first))).toMatchObject({ theme });
    expect(await body(await request(second))).toEqual(untouched);
  }
});

it("requires a session before parsing and refuses service accounts and cross-site writes", async () => {
  const account = await withApiKeys({ roles: ["admin"] });
  const authorization = `Bearer ${(await account.make()).key}`;
  const cookie = await signIn(built, ["viewer"]);
  for (const path of ["/me", "/me/preferences"]) {
    for (const [headers, status] of [
      [{}, 401],
      [{ authorization }, 403],
    ] as const) {
      const response = await from(account.built.app, `/api/v1${path}`, {
        method: path.endsWith("preferences") ? "PUT" : "GET",
        headers: { ...headers, "content-type": "application/json" },
        body: path.endsWith("preferences") ? "{" : undefined,
      });
      expect(response.status).toBe(status);
    }
  }
  expect(
    (await request(cookie, "dark", { origin: "https://other.example" })).status,
  ).toBe(403);
  expect(
    (await request(cookie, "dark", { "sec-fetch-site": "cross-site" })).status,
  ).toBe(403);
  expect(await body(await request(cookie))).toMatchObject({ theme: "system" });
});

it("maps database theme refusals to actionable errors without changing the stored theme", async () => {
  const cookie = await signIn(built, ["viewer"]);
  for (const theme of [
    "sepia",
    "",
    null,
    42,
    {},
    ["dark"],
    "\0",
    "dark\0",
    'dark" onload="alert(1)',
    "x".repeat(200),
  ]) {
    const response = await request(cookie, theme);
    expect(response.status).toBe(400);
    const refusal = await body(response);
    expect(refusal.field).toBe("theme");
    expect(refusal.value).toBe(
      (typeof theme === "string" ? theme : JSON.stringify(theme)).slice(0, 120),
    );
    expect(refusal.rule).toContain("user_theme_check");
    expect(refusal.suggestion).toContain('"theme":"system"');
  }
  expect(await body(await request(cookie))).toMatchObject({ theme: "system" });
  const response = await from(built.app, "/api/v1/me/preferences", {
    method: "PUT",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ theme: "dark", id: "someone-else" }),
  });
  expect(response.status).toBe(400);
  for (const malformed of ["{", ""]) {
    const response = await from(built.app, "/api/v1/me/preferences", {
      method: "PUT",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: malformed,
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await body(response)).toMatchObject({
      error: "invalid_input",
      field: "body",
    });
  }
});

it("records both profile reads and preference writes in the audit log", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const read = await request(cookie);
  const write = await request(cookie, "dark");
  const { rows } = await migrator.query(
    "select action, decision from audit_event where request_id = any($1::uuid[]) order by action",
    [[read.headers.get("x-request-id"), write.headers.get("x-request-id")]],
  );
  expect(rows).toEqual([
    { action: "get_me", decision: "allow" },
    { action: "get_me", decision: "allow" },
    { action: "set_preferences", decision: "allow" },
    { action: "set_preferences", decision: "allow" },
  ]);
});

it("refuses a person's delegated credential at the service boundary", () => {
  expect(() => {
    requireSession({
      kind: "person",
      id: "delegated",
      roles: ["admin"],
      attributes: {},
      via: "api",
      client_id: "client",
    });
  }).toThrow(expect.objectContaining({ status: 403 }));
});

it("fails closed before changing preferences when Cerbos or the audit database cannot answer", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const locker = await migrator.connect();
  try {
    await locker.query("begin");
    for (const decision of [
      createAuthorizer(new URL("http://127.0.0.1:1")),
      authorizer,
    ]) {
      if (decision === authorizer)
        await locker.query("lock table audit_event in access exclusive mode");
      const app = createApp({
        pool,
        auth: built.auth,
        gitSha: "preferences",
        logger,
        preferences: createPreferences({
          pool,
          authorizer: decision,
          audit: createAuditLog(auditPool, pool),
        }),
      });
      for (const method of ["GET", "PUT"]) {
        const response = await from(
          app,
          `/api/v1/me${method === "GET" ? "" : "/preferences"}`,
          {
            method,
            headers: {
              cookie,
              origin: BASE,
              "content-type": "application/json",
            },
            ...(method === "PUT" && {
              body: JSON.stringify({ theme: "dark" }),
            }),
          },
        );
        expect(response.status).toBe(503);
      }
    }
  } finally {
    await locker.query("rollback");
    locker.release();
  }
  expect(await body(await request(cookie))).toMatchObject({ theme: "system" });
});

it("gives missing and non-JSON themes a complete suggestion that passes", async () => {
  const cookie = await signIn(built, ["viewer"]);
  for (const [payload, type] of [
    ["{}", "application/json"],
    ['{"theme":"dark"}', "text/plain"],
  ]) {
    const response = await from(built.app, "/api/v1/me/preferences", {
      method: "PUT",
      headers: { cookie, origin: BASE, "content-type": type },
      body: payload,
    });
    expect(response.status).toBe(400);
    const refusal = await body(response);
    expect(refusal.value).toBe("");
    expect(refusal.suggestion).toContain('{"theme":"system"}');
    expect(refusal.suggestion).toContain("application/json");
    expect((await request(cookie, "system")).status).toBe(200);
  }
});

it("moves updated_at when a theme write succeeds", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const me = await body(await request(cookie));
  await migrator.query(
    "update \"user\" set updated_at = '2000-01-01' where id = $1",
    [me.id],
  );
  expect((await request(cookie, "dark")).status).toBe(200);
  const { rows } = await migrator.query<{ moved: boolean }>(
    "select updated_at > '2000-01-01'::timestamp as moved from \"user\" where id = $1",
    [me.id],
  );
  expect(rows).toEqual([{ moved: true }]);
});

it("caps an unknown preference field at 120 characters", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const response = await from(built.app, "/api/v1/me/preferences", {
    method: "PUT",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ ["x".repeat(10_000)]: "dark" }),
  });
  expect(response.status).toBe(400);
  expect((await body(response)).field).toBe("x".repeat(120));
});

it.each([
  ["an unknown key", { unexpected: true }],
  ["an array", []],
])("gives %s a theme suggestion whose JSON passes", async (_, input) => {
  const cookie = await signIn(built, ["viewer"]);
  const headers = { cookie, origin: BASE, "content-type": "application/json" };
  const response = await from(built.app, "/api/v1/me/preferences", {
    method: "PUT",
    headers,
    body: JSON.stringify(input),
  });
  expect(response.status).toBe(400);
  const suggestion = String((await body(response)).suggestion);
  expect(suggestion).toContain("application/json");
  const payload = suggestion.match(/\{"theme":"(?:system|light|dark)"\}/u)?.[0];
  expect(payload).toBeDefined();
  expect(
    (
      await from(built.app, "/api/v1/me/preferences", {
        method: "PUT",
        headers,
        body: payload,
      })
    ).status,
  ).toBe(200);
});

it("audits success, database refusal, forbidden credentials and Cerbos failure distinctly", async () => {
  const account = await withApiKeys({ roles: ["admin"] });
  const cookie = await signIn(built, ["viewer"]);
  const responses = [
    await request(cookie, "dark"),
    await request(cookie, "sepia"),
    await from(account.built.app, "/api/v1/me/preferences", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${(await account.make()).key}`,
        "content-type": "application/json",
      },
      body: "{",
    }),
  ];
  const offline = createApp({
    pool,
    auth: built.auth,
    gitSha: "preferences",
    logger,
    preferences: createPreferences({
      pool,
      authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
      audit: createAuditLog(auditPool, pool),
    }),
  });
  responses.push(await from(offline, "/api/v1/me", { headers: { cookie } }));
  expect(responses.map((response) => response.status)).toEqual([
    200, 400, 403, 503,
  ]);
  const { rows } = await migrator.query<{ decision: string; status: string }>(
    "select decision, status from audit_event where request_id = any($1::uuid[]) order by id",
    [responses.map((response) => response.headers.get("x-request-id"))],
  );
  expect(rows).toEqual([
    { decision: "allow", status: "decided" },
    { decision: "allow", status: "ok" },
    { decision: "allow", status: "decided" },
    { decision: "allow", status: "invalid_body" },
    { decision: "deny", status: "forbidden" },
    { decision: "deny", status: "unavailable" },
  ]);
});

it("refuses MCP-audience and key-pair tokens, dead cookies and removed people at both routes", async () => {
  const account = await enrolled({ roles: ["admin"] });
  const apiToken = await body(await account.token());
  const mcpToken = await body(
    await account.token(undefined, { resource: MCP }),
  );
  expect(decodeJwt(String(mcpToken.access_token)).aud).toBe(MCP);
  const removed = await signIn(built, ["viewer"]);
  const person = await body(await request(removed));
  const index = built.access.assignments.findIndex(
    (rule) => rule.email === person.email,
  );
  expect(index).toBeGreaterThanOrEqual(0);
  built.access.assignments.splice(index, 1);
  await grantAccess(built.access.assignments);
  const dead = await signIn(built, ["viewer"]);
  await from(built.app, "/api/auth/sign-out", {
    method: "POST",
    headers: { cookie: dead, origin: BASE, "content-type": "application/json" },
    body: "{}",
  });
  for (const path of ["/me", "/me/preferences"]) {
    for (const [credential, status] of [
      [{ authorization: `Bearer ${String(mcpToken.access_token)}` }, 401],
      [{ authorization: `Bearer ${String(apiToken.access_token)}` }, 403],
      [{ cookie: removed }, 403],
      [{ cookie: dead }, 401],
    ] as const) {
      const response = await from(account.built.app, `/api/v1${path}`, {
        method: path.endsWith("preferences") ? "PUT" : "GET",
        headers: {
          ...credential,
          origin: BASE,
          "content-type": "application/json",
        },
        ...(path.endsWith("preferences") && { body: "{" }),
      });
      expect(response.status).toBe(status);
    }
  }
});

it("shows Admin for each separately allowed admin action through one real Cerbos decision", async () => {
  const directory = resolve(
    "../../.metrics_book/state",
    `preferences-policy-${randomUUID()}`,
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    `${directory}/admin.yaml`,
    `apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: admin
  version: default
  rules:
    - actions: [manage_credentials]
      effect: EFFECT_ALLOW
      roles: [credentials_only]
    - actions: [revoke_connection]
      effect: EFFECT_ALLOW
      roles: [connections_only]
    - actions: [read_audit]
      effect: EFFECT_ALLOW
      roles: [audit_only]
    - actions: [test_alerts]
      effect: EFFECT_ALLOW
      roles: [alerts_only]
`,
  );
  const policyCerbos = startPolicyCerbos({ policies: directory });
  try {
    const port = policyCerbos.url.port;
    const split = createAuthorizer(new URL(`http://127.0.0.1:${port}`));
    const principal = {
      kind: "person" as const,
      id: "ready",
      roles: ["audit_only"],
      attributes: {},
      via: "browser" as const,
      client_id: null,
    };
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await split.authorize(principal, "read_audit", [
          { kind: "admin", id: "preferences", attr: {} },
        ]);
        break;
      } catch (error) {
        if (!(error instanceof AuthorizerUnavailable) || Date.now() > deadline)
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const app = createApp({
      pool,
      auth: built.auth,
      gitSha: "preferences",
      logger,
      preferences: createPreferences({
        pool,
        authorizer: split,
        audit: createAuditLog(auditPool, pool),
      }),
    });
    let requests = 0;
    const transport = channel("undici:request:create");
    const observe = (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "request" in message &&
        typeof message.request === "object" &&
        message.request !== null &&
        "origin" in message.request &&
        message.request.origin === `http://127.0.0.1:${port}`
      )
        requests++;
    };
    transport.subscribe(observe);
    try {
      for (const role of [
        "credentials_only",
        "connections_only",
        "audit_only",
        "alerts_only",
        "viewer",
      ]) {
        const cookie = await signIn(built, [role]);
        const before = requests;
        const response = await from(app, "/api/v1/me", { headers: { cookie } });
        expect(response.status).toBe(200);
        expect((await body(response)).may_admin).toBe(role !== "viewer");
        expect(requests - before).toBe(1);
      }
    } finally {
      transport.unsubscribe(observe);
    }
  } finally {
    policyCerbos.close();
    rmSync(directory, { recursive: true });
  }
}, 30_000);

it("refuses a person's MCP token and delegated API token even beside a good cookie", async () => {
  const connection = await connect();
  const apiToken = await forge(connection, { aud: `${BASE}/api/v1` });
  const app = createApp({
    pool,
    auth: oauthAuth,
    gitSha: "preferences",
    logger,
    preferences: createPreferences({
      pool,
      authorizer,
      audit: createAuditLog(auditPool, pool),
    }),
  });
  for (const path of ["/me", "/me/preferences"]) {
    for (const [token, status] of [
      [connection.accessToken, 401],
      [apiToken, 403],
      ["junk", 401],
    ] as const) {
      const response = await from(app, `/api/v1${path}`, {
        method: path.endsWith("preferences") ? "PUT" : "GET",
        headers: {
          cookie: connection.cookie,
          authorization: `Bearer ${token}`,
          origin: BASE,
          "content-type": "application/json",
        },
        ...(path.endsWith("preferences") && { body: "{" }),
      });
      expect(response.status).toBe(status);
    }
  }
});

it("uses the project default until a person explicitly chooses system", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const { user } =
    (await built.auth.api.getSession({ headers: new Headers({ cookie }) })) ??
    {};
  if (user === undefined) throw new Error("No session");
  const preferences = createPreferences({
    pool,
    authorizer,
    audit: createAuditLog(auditPool, pool),
    defaultTheme: "dark",
  });
  const principal = {
    kind: "person" as const,
    id: user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser" as const,
    client_id: null,
  };
  expect((await preferences(principal, randomUUID())).theme).toBe("dark");
  expect(
    (await preferences(principal, randomUUID(), { theme: "system" })).theme,
  ).toBe("system");
  expect((await preferences(principal, randomUUID())).theme).toBe("system");
});
