import { signInAudit } from "../../test/sign-in-audit.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  BASE,
  assertion,
  tokenRequest,
  body,
  from,
  keys,
  newKey,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import {
  app,
  auth,
  connect,
  json,
  mcp,
  pool,
  migrator,
  send,
  signIn as mcpSignIn,
} from "../../test/mcp-harness.js";

const routes = [
  ["GET", "/admin/people"],
  ["GET", "/admin/access/roles"],
  ["GET", "/admin/people/missing_person/access"],
  ["GET", "/admin/access/actions"],
  ["GET", "/admin/people/missing_person/actions"],
  ["GET", "/admin/assistants"],
  ["GET", "/admin/people/missing_person/assistants"],
  ["POST", "/admin/access-test"],
  ["GET", "/admin/service-accounts"],
  ["GET", "/admin/policy-tags/matrix_tag/people"],
  ["GET", "/me/connections"],
  ["DELETE", "/me/connections/consent_missing"],
  ["POST", "/me/sign-out-everywhere"],
] as const;
const ask = (
  target: typeof app,
  method: string,
  path: string,
  headers = {},
  payload: unknown = { email: "someone@example.com" },
) =>
  from(target, `/api/v1${path}`, {
    method,
    headers: { ...headers, origin: BASE, "content-type": "application/json" },
    ...(method === "POST" && { body: JSON.stringify(payload) }),
  });

it("checks every route for absent, viewer, non-admin, service account and admin credentials", async () => {
  const account = await withApiKeys({ roles: ["admin"] });
  const target = account.built.app;
  const service = { authorization: `Bearer ${(await account.make()).key}` };
  for (const [method, path] of routes) {
    expect((await ask(target, method, path)).status, path).toBe(401);
    expect(
      (await ask(target, method, path, { authorization: "Bearer invalid" }))
        .status,
      path,
    ).toBe(401);
    expect((await ask(target, method, path, service)).status, path).toBe(403);
    for (const roles of [["viewer"], ["sales_viewer"], ["admin"]]) {
      const cookie = await signIn(account.built, roles);
      const response = await ask(target, method, path, { cookie });
      expect(response.status, `${method} ${path} ${roles.join()}`).toBe(
        path.startsWith("/me/")
          ? method === "DELETE"
            ? 404
            : 200
          : roles.includes("admin")
            ? // No project declares this tag and nobody has this id: an admin
              // gets past the decision.
              /matrix_tag|missing_person/.test(path)
              ? 404
              : 200
            : 403,
      );
    }
  }
});

const listed = z.object({
  connections: z.array(
    z.object({
      id: z.string(),
      client: z.object({ id: z.string() }),
      expires_at: z.string().nullable(),
    }),
  ),
});
it("lists only own grants, hides another person's id and revokes a live token", async () => {
  const mine = await connect();
  const theirs = await connect();
  const read = async (cookie: string) =>
    listed.parse(
      await (await ask(app, "GET", "/me/connections", { cookie })).json(),
    ).connections;
  const own = await read(mine.cookie);
  expect(own.map((grant) => grant.client.id)).toEqual([mine.client]);
  expect(own[0]?.expires_at).toEqual(expect.any(String));
  const id = (await read(theirs.cookie))[0]?.id;
  const hidden = await ask(app, "DELETE", `/me/connections/${String(id)}`, {
    cookie: mine.cookie,
  });
  const missing = await ask(app, "DELETE", "/me/connections/consent_missing", {
    cookie: mine.cookie,
  });
  expect([hidden.status, await hidden.json()]).toEqual([
    missing.status,
    await missing.json(),
  ]);
  expect((await mcp(theirs.accessToken)).status).toBe(200);
  expect(
    (
      await ask(app, "DELETE", `/me/connections/${String(own[0]?.id)}`, {
        cookie: mine.cookie,
      })
    ).status,
  ).toBe(200);
  expect((await mcp(mine.accessToken)).status).toBe(401);
});

it("signs out every session and grant, including live access and refresh tokens", async () => {
  const grant = await connect();
  const second = await send("/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: grant.email }),
  });
  const cookie = second.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  expect((await mcp(grant.accessToken)).status).toBe(200);
  expect(
    (await ask(app, "POST", "/me/sign-out-everywhere", { cookie })).status,
  ).toBe(200);
  const remaining = await pool.query<{ count: number }>(
    'select count(*)::int as count from oauth_consent c join "user" u on u.id = c.user_id where u.email = $1',
    [grant.email],
  );
  expect(remaining.rows[0]?.count).toBe(0);
  for (const session of [cookie, grant.cookie])
    expect(
      (await ask(app, "GET", "/me/connections", { cookie: session })).status,
    ).toBe(401);
  expect((await mcp(grant.accessToken)).status).toBe(401);
  const refresh = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: grant.client,
      refresh_token: grant.refreshToken,
      resource: `${BASE}/api/mcp`,
    }),
  });
  expect(await json(refresh)).toMatchObject({ error: "invalid_grant" });
});

it.each([false, true])(
  "shows suspended=%s only to an admin in People",
  async (suspended) => {
    const admin = await mcpSignIn(["admin"]);
    const person = await mcpSignIn();
    expect(
      (await ask(app, "GET", "/admin/people", { cookie: person.cookie }))
        .status,
    ).toBe(403);
    try {
      await migrator.query(
        "update \"user\" set banned=$1,ban_reason=case when $1 then 'Test suspension' end where email=$2",
        [suspended, person.email],
      );
      const item = z.object({
        email: z.string(),
        suspended: z.boolean(),
        access_now: z.enum(["allow", "deny"]).nullable(),
        roles: z.array(z.string()),
      });
      const page = z.object({
        people: z.array(item),
        next_cursor: z.string().nullable(),
      });
      let cursor: string | null = null;
      let found: z.infer<typeof item> | undefined;
      do {
        const query = new URLSearchParams({ limit: "200" });
        if (cursor !== null) query.set("cursor", cursor);
        const response = await ask(
          app,
          "GET",
          `/admin/people?${query.toString()}`,
          {
            cookie: admin.cookie,
          },
        );
        expect(response.status).toBe(200);
        const result = page.parse(await response.json());
        found = result.people.find((row) => row.email === person.email);
        cursor = result.next_cursor;
      } while (found === undefined && cursor !== null);
      expect(found).toEqual({
        email: person.email,
        suspended,
        access_now: suspended ? "deny" : "allow",
        roles: suspended ? [] : ["viewer"],
      });
    } finally {
      await migrator.query(
        'update "user" set banned=false,ban_reason=null where email=$1',
        [person.email],
      );
    }
  },
);

it("shows no roles for a suspended person in People", async () => {
  const admin = await mcpSignIn(["admin"]);
  const person = await mcpSignIn();
  try {
    await migrator.query(
      `update "user" set banned=true,ban_reason='Test suspension' where email=$1`,
      [person.email],
    );
    const page = z.object({
      people: z.array(
        z.object({ email: z.string(), roles: z.array(z.string()) }),
      ),
      next_cursor: z.string().nullable(),
    });
    let cursor: string | null = null;
    let roles: string[] | undefined;
    // Full-suite sign-in history can place this person beyond the first page.
    do {
      const query = new URLSearchParams({ limit: "200" });
      if (cursor !== null) query.set("cursor", cursor);
      const response = await ask(
        app,
        "GET",
        `/admin/people?${query.toString()}`,
        {
          cookie: admin.cookie,
        },
      );
      expect(response.status).toBe(200);
      const result = page.parse(await response.json());
      roles = result.people.find((row) => row.email === person.email)?.roles;
      cursor = result.next_cursor;
    } while (roles === undefined && cursor !== null);
    expect(roles).toEqual([]);
  } finally {
    await migrator.query(
      'update "user" set banned=false,ban_reason=null where email=$1',
      [person.email],
    );
  }
});

it("records allowed and refused sign-ins with rules and roles, pages people, and filters audit by via", async () => {
  const admin = await mcpSignIn(["admin"]);
  const person = await mcpSignIn();
  const email = `${randomUUID()}@refused.example.com`;
  expect(
    (
      await send("/api/auth/dev/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      })
    ).status,
  ).toBe(403);
  const history = await pool.query<{
    principal_id: string;
    decision: string;
    reason: string;
  }>(
    "select principal_id, decision, reason from audit_event where action = 'sign_in' and principal_id = any($1)",
    [[email, person.email]],
  );
  expect(
    history.rows.map(({ principal_id, decision }) => ({
      principal_id,
      decision,
    })),
  ).toEqual(
    expect.arrayContaining([
      { principal_id: email, decision: "deny" },
      { principal_id: person.email, decision: "allow" },
    ]),
  );
  const matched = z
    .object({ rules: z.array(z.number()).min(1), roles: z.array(z.string()) })
    .parse(
      JSON.parse(
        history.rows.find((row) => row.principal_id === person.email)?.reason ??
          "null",
      ),
    );
  expect(matched.roles).toEqual(["viewer"]);
  const response = await ask(app, "GET", "/admin/people?limit=1", {
    cookie: admin.cookie,
  });
  expect(response.status).toBe(200);
  const page = z
    .object({
      people: z.array(
        z.object({
          email: z.string(),
          rules: z.array(z.number()),
          roles: z.array(z.string()),
          last_sign_in: z.string().nullable(),
        }),
      ),
      next_cursor: z.string(),
    })
    .parse(await response.json());
  expect(page.people).toHaveLength(1);
  const next = await body(
    await ask(
      app,
      "GET",
      `/admin/people?limit=1&cursor=${encodeURIComponent(page.next_cursor)}`,
      { cookie: admin.cookie },
    ),
  );
  expect(next.people).not.toEqual(page.people);
  const principal = await auth.api.getSession({
    headers: new Headers({ cookie: admin.cookie }),
  });
  await signInAudit.record({
    principal: {
      kind: "person",
      id: principal?.user.id ?? "missing",
      roles: ["admin"],
      attributes: {},
      via: "cli",
      client_id: null,
    },
    requestId: randomUUID(),
    action: "via_filter_fixture",
    resource: { kind: "admin", id: "via_filter_fixture" },
    decision: "allow",
    status: "ok",
  });
  const audit = await ask(app, "GET", "/admin/audit?via=browser", {
    cookie: admin.cookie,
  });
  expect(audit.status).toBe(200);
  expect(
    z
      .object({ events: z.array(z.object({ via: z.literal("browser") })) })
      .parse(await audit.json()).events.length,
  ).toBeGreaterThan(0);
});

it("audits and rate limits the access test without storing the tested address", async () => {
  const admin = await mcpSignIn(["admin"]);
  const email = `${randomUUID()}@private.example.com`;
  let response = await ask(
    app,
    "POST",
    "/admin/access-test",
    { cookie: admin.cookie },
    { email },
  );
  expect(response.status).toBe(200);
  const tested = z
    .object({
      definite: z.literal(true),
      summary: z.string().min(1),
      rules: z.array(z.unknown()),
    })
    .parse(await response.json());
  expect(tested.rules.length).toBeGreaterThan(0);
  const user = await auth.api.getSession({
    headers: new Headers({ cookie: admin.cookie }),
  });
  const events = await pool.query(
    "select to_jsonb(a)::text as row from audit_event a where action = 'test_access' and principal_id = $1",
    [user?.user.id],
  );
  expect(events.rows.length).toBe(2);
  expect(JSON.stringify(events.rows)).not.toContain(email);
  for (let attempt = 1; attempt <= 20; attempt++)
    response = await ask(
      app,
      "POST",
      "/admin/access-test",
      { cookie: admin.cookie },
      { email },
    );
  expect(response.status).toBe(429);
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
});

it("lists declarations and safe key metadata only", async () => {
  const account = await withApiKeys({
    roles: ["viewer"],
    credential_kinds: ["api_key", "key_pair"],
  });
  const made = await account.make();
  const pair = await newKey();
  expect(
    (
      await keys(account.built, account.cookie, account.name, "POST", {
        ...pair.jwk,
        kid: "rotation",
      })
    ).status,
  ).toBe(201);
  const tokens = z
    .object({ access_token: z.string() })
    .parse(
      await (
        await tokenRequest(
          account.built,
          await assertion(account.name, { ...pair, kid: "rotation" }),
        )
      ).json(),
    );
  expect(
    (
      await from(account.built.rest, "/api/v1/whoami", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      })
    ).status,
  ).toBe(200);
  await expect(
    pool.query(
      "insert into service_account_key (client_id, kid, slot, public_jwk, created_by, last_used_at) values ($1, $2, 2, $3, $4, clock_timestamp())",
      [
        `sa:${account.name}`,
        "forbidden",
        { ...pair.jwk, kid: "forbidden" },
        "test",
      ],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const cookie = await signIn(account.built, ["admin"]);
  const response = await ask(
    account.built.app,
    "GET",
    "/admin/service-accounts",
    { cookie },
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain(made.key);
  expect(text).not.toMatch(/public_jwk|public_key|private_key|digest|"key":/);
  const accounts = z
    .object({
      service_accounts: z.array(
        z.object({
          owner: z.string(),
          roles: z.array(z.string()),
          max_key_age_days: z.number(),
          keys: z.array(
            z.object({
              id: z.string(),
              fingerprint: z.string(),
              age_days: z.number(),
              rotation_due_days: z.number(),
              last_used_at: z.string().nullable(),
            }),
          ),
        }),
      ),
    })
    .parse(JSON.parse(text)).service_accounts;
  expect(accounts).toHaveLength(1);
  expect(accounts[0]).toMatchObject({
    owner: "owner@example.com",
    roles: ["viewer"],
    max_key_age_days: 90,
  });
  expect(accounts[0]?.keys).toHaveLength(2);
  expect(accounts[0]?.keys.find((key) => key.id === "rotation")).toMatchObject({
    fingerprint: pair.kid,
    age_days: 0,
  });
  expect(
    z.iso
      .datetime()
      .safeParse(
        accounts[0]?.keys.find((key) => key.id === "rotation")?.last_used_at,
      ).success,
  ).toBe(true);
  for (const key of accounts[0]?.keys ?? []) {
    expect(key.rotation_due_days).toBeGreaterThanOrEqual(89);
    expect(key.rotation_due_days).toBeLessThanOrEqual(90);
  }
});

it("documents every new operation, own-session credentials and people pagination", async () => {
  const { generateOpenApiDocument } = await import("../../scripts/openapi.js");
  const spec = await generateOpenApiDocument();
  for (const [method, path] of routes) {
    const resource =
      spec.paths[
        `/api/v1${path.replace(/consent_missing|missing_person/, "{id}").replace("matrix_tag", "{tag}")}`
      ];
    const operation =
      method === "GET"
        ? resource?.get
        : method === "POST"
          ? resource?.post
          : resource?.delete;
    expect(operation?.operationId).toBeDefined();
    if (path.startsWith("/me/"))
      expect(operation?.security).toEqual([{ sessionCookie: [] }]);
  }
  expect(spec.paths["/api/v1/admin/people"]?.get?.parameters).toEqual(
    expect.arrayContaining([
      {
        in: "query",
        name: "limit",
        schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      { in: "query", name: "cursor", schema: { type: "string" } },
    ]),
  );
});
