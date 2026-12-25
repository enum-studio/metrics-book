import { createAuthorizer } from "../access/authorize.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { cerbosUrl } from "../../test/database.js";
import { createMetricOwners } from "../services/metric-owners.js";
import { grantAccess } from "../../test/database-grants.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  act,
  API,
  auth,
  assignments,
  BASE,
  connect,
  json,
  mcp,
  migrator,
  pool,
  resources,
  rest,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { logger } from "../../test/log-sink.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import type { Principal } from "../access/principal.js";
import { connectionRoutes } from "../admin/connections.js";
import { type AppEnv, crossSiteRefusal } from "../app.js";
import { CLI_CLIENT_ID } from "../auth/oauth.js";
import { createAdminPeople } from "../services/admin-people.js";
import {
  noAccessRoles,
  noAssistantRights,
} from "../../test/no-access-roles.js";
import { noActionRights } from "../../test/no-action-rights.js";
import { createAuditRead } from "../services/audit-read.js";
import { createConnections } from "../services/connections.js";
import { createAdminActions } from "../services/admin-action.js";
import { adminPeopleRoutes } from "./admin-people.js";

const routes = [
  ["GET", "/admin/people"],
  ["GET", "/admin/access/roles"],
  ["GET", "/admin/people/missing_person/access"],
  ["POST", "/admin/access-test"],
  ["GET", "/admin/service-accounts"],
  ["GET", "/admin/policy-tags/matrix_tag/people"],
  ["GET", "/me/connections"],
  ["DELETE", "/me/connections/consent_missing"],
  ["POST", "/me/sign-out-everywhere"],
] as const;
const ask = (
  method: string,
  path: string,
  headers = {},
  email = "someone@example.com",
) =>
  send(`/api/v1${path}`, {
    method,
    headers: { origin: BASE, "content-type": "application/json", ...headers },
    ...(method === "POST" && { body: JSON.stringify({ email }) }),
  });
const form = (path: string, body: Record<string, string>, cookie = "") =>
  send(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
      cookie,
    },
    body: new URLSearchParams(body),
  });
async function cli(cookie: string) {
  const device = await json(
    await form("/api/auth/device/code", {
      client_id: CLI_CLIENT_ID,
      resource: API,
      scope: "metrics:read offline_access",
    }),
  );
  await form("/device", { user_code: String(device.user_code) }, cookie);
  expect(
    (
      await form(
        "/device",
        { user_code: String(device.user_code), decision: "approve" },
        cookie,
      )
    ).status,
  ).toBe(200);
  const tokens = await form("/api/auth/oauth2/token", {
    client_id: CLI_CLIENT_ID,
    resource: API,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: String(device.device_code),
  });
  expect(tokens.status).toBe(200);
  return z.object({ access_token: z.string() }).parse(await tokens.json())
    .access_token;
}

it("refuses a live CLI token on each own route and audits it as session_required", async () => {
  const person = await signIn(["admin"]);
  const token = await cli(person.cookie);
  expect(
    (
      await rest.request("/api/v1/whoami", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status,
  ).toBe(200);
  for (const [method, path] of routes.filter(([, path]) =>
    path.startsWith("/me/"),
  ))
    expect(
      (await ask(method, path, { authorization: `Bearer ${token}` })).status,
      path,
    ).toBe(403);
  const personId = (
    await auth.api.getSession({
      headers: new Headers({ cookie: person.cookie }),
    })
  )?.user.id;
  const { rows } = await pool.query<{ reason: string }>(
    "select reason from audit_event where principal_id = $1 and decision = 'deny' and client_id = $2",
    [personId, CLI_CLIENT_ID],
  );
  expect(rows.map((row) => row.reason)).toEqual([
    "session_required",
    "session_required",
    "session_required",
  ]);
});

it("hides another person's CLI grant and leaves that live token usable", async () => {
  const owner = await signIn();
  const outsider = await signIn();
  const token = await cli(owner.cookie);
  const list = z
    .object({
      connections: z.array(z.object({ id: z.string(), kind: z.string() })),
    })
    .parse(
      await (
        await ask("GET", "/me/connections", { cookie: owner.cookie })
      ).json(),
    );
  const id = list.connections.find((grant) => grant.kind === "cli")?.id;
  expect(id).toBeDefined();
  const hidden = await ask("DELETE", `/me/connections/${String(id)}`, {
    cookie: outsider.cookie,
  });
  const missing = await ask("DELETE", `/me/connections/cli_${"0".repeat(32)}`, {
    cookie: outsider.cookie,
  });
  expect([hidden.status, await hidden.json()]).toEqual([
    missing.status,
    await missing.json(),
  ]);
  expect(hidden.status).toBe(404);
  expect(
    (
      await rest.request("/api/v1/whoami", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status,
  ).toBe(200);
});

async function adapters(
  anonymous: boolean,
  roles = ["admin"],
  over: Partial<Parameters<typeof createAdminPeople>[0]> = {},
) {
  const person = await signIn(roles);
  const id = (
    await auth.api.getSession({
      headers: new Headers({ cookie: person.cookie }),
    })
  )?.user.id;
  if (id === undefined) throw new Error("expected a live session");
  const principal: Principal = {
    kind: "person",
    id,
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
  };
  if (anonymous) {
    principal.kind = "anonymous";
  }
  const target = new Hono<AppEnv>();
  target.use(async (c, next) => {
    c.set("requestId", randomUUID());
    await next();
  });
  const deps = { pool, access: auth.access, act, logger, audit: signInAudit };
  const crossSite = (c: Parameters<typeof crossSiteRefusal>[0]) =>
    crossSiteRefusal(c, "An admin request can only be made");
  target.route(
    "/api/v1",
    adminPeopleRoutes(
      () => Promise.resolve(principal),
      resources.api,
      createAdminPeople({
        accessRoles: noAccessRoles,
        assistantRights: noAssistantRights,
        actionRights: noActionRights,
        authorizer: createAuthorizer(cerbosUrl()),
        ...deps,
        metricOwners: createMetricOwners({
          pool,
          logger,
          authorizer: createAuthorizer(cerbosUrl()),
          baseUrl: new URL("http://localhost:3000"),
          catalog: { names: () => [], attributes: () => Promise.resolve(null) },
        }),
        ...over,
      }),
      crossSite,
    ),
  );
  target.route(
    "/api/v1/admin",
    connectionRoutes(
      () => Promise.resolve(principal),
      resources.api,
      { connections: createConnections(deps), audit: createAuditRead(deps) },
      crossSite,
    ),
  );
  return target;
}

it.each(routes)(
  "the adapter refuses cross-site %s %s before work",
  async (method, path) => {
    const target = await adapters(false);
    const request = (site: string) =>
      target.request(`/api/v1${path}`, {
        method,
        headers: { "sec-fetch-site": site, "content-type": "application/json" },
        ...(method === "POST" && {
          body: JSON.stringify({ email: "test@example.com" }),
        }),
      });
    expect((await request("cross-site")).status).toBe(403);
    // No project declares matrix_tag, and nobody has the id missing_person.
    expect((await request("same-origin")).status).toBe(
      method === "DELETE" || /matrix_tag|missing_person/.test(path) ? 404 : 200,
    );
  },
);

it.each([
  ...routes,
  ["GET", "/admin/connections"],
  ["DELETE", "/admin/connections/consent_missing"],
  ["GET", "/admin/audit"],
] as const)(
  "the adapter gives an anonymous principal 401 on %s %s",
  async (method, path) => {
    const target = await adapters(true);
    const response = await target.request(`/api/v1${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(method === "POST" && {
        body: JSON.stringify({ email: "test@example.com" }),
      }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  },
);

it("tells how many actions, apps and connections there are only to who may read access", async () => {
  const policy = startCerbosPolicy({
    "admin.yaml": `
    - actions: [read_audit]
      effect: EFFECT_ALLOW
      roles: [log_reader]
`,
  });
  try {
    const authorizer = createAuthorizer(policy.url);
    const over = {
      authorizer,
      act: createAdminActions({
        baseUrl: new URL(BASE),
        authorizer,
        audit: signInAudit,
      }),
      pausable: 3,
    };
    const listed = async (role: string) => {
      const target = await adapters(false, [role], over);
      const response = await target.request("/api/v1/admin/people");
      expect(response.status).toBe(200);
      return json(response);
    };
    expect(await listed("admin")).toMatchObject({ actions: 0, pausable: 3 });
    const page = await listed("log_reader");
    expect(page).toHaveProperty("people");
    expect(page).not.toHaveProperty("actions");
    expect(page).not.toHaveProperty("pausable");
  } finally {
    policy.close();
  }
}, 120_000);

it("uses the assignment email pattern, bounds 320 characters, and explains first sign-in requirements", async () => {
  const person = await signIn(["admin"]);
  const domain = `${randomUUID()}.example.com`;
  const ampersand = `o&b@${domain}`;
  const maximum = `${"a".repeat(320 - domain.length - 1)}@${domain}`;
  assignments.push(
    { email: ampersand, roles: ["viewer"] },
    { email: maximum, roles: ["viewer"] },
    { email: `kate@${domain}`, roles: ["admin"] },
  );
  await grantAccess(assignments);
  for (const email of [ampersand, maximum]) {
    const response = await ask(
      "POST",
      "/admin/access-test",
      { cookie: person.cookie },
      email,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      first_sign_in_requires: ["email_verified"],
    });
  }
  expect(
    (
      await ask(
        "POST",
        "/admin/access-test",
        { cookie: person.cookie },
        `a${maximum}`,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await ask(
        "POST",
        "/admin/access-test",
        { cookie: person.cookie },
        "not-an-address",
      )
    ).status,
  ).toBe(400);
  const tested = await ask(
    "POST",
    "/admin/access-test",
    { cookie: person.cookie },
    `Kate@${domain}`,
  );
  expect(tested.status).toBe(200);
  expect(
    z
      .object({
        rules: z.array(
          z.object({
            matcher: z.record(z.string(), z.string()),
            outcome: z.string(),
          }),
        ),
      })
      .parse(await tested.json())
      .rules.find((rule) => rule.matcher.email === `kate@${domain}`)?.outcome,
  ).toBe("no_match");
});

it("pages people by address without repeats after an insert and returns ISO times", async () => {
  const admin = await signIn(["admin"]);
  const prefix = `keyset-${randomUUID()}-`;
  const emails = ["b", "c", "a"].map(
    (letter) => `${prefix}${letter}@example.com`,
  );
  const create = async (email: string) => {
    assignments.push({ email, roles: ["viewer"] });
    await grantAccess(assignments);
    expect(
      (
        await send("/api/auth/dev/sign-in", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email }),
        })
      ).status,
    ).toBe(200);
  };
  try {
    await create(emails[0] ?? "");
    await create(emails[1] ?? "");
    const read = async (cursor: string) => {
      const response = await ask(
        "GET",
        `/admin/people?limit=1&cursor=${cursor}`,
        { cookie: admin.cookie },
      );
      expect(response.status).toBe(200);
      return z
        .object({
          people: z.array(
            z.object({ email: z.string(), last_sign_in: z.iso.datetime() }),
          ),
          next_cursor: z.string().nullable(),
        })
        .parse(await response.json());
    };
    const first = await read(Buffer.from(prefix).toString("base64url"));
    expect(first.people[0]?.email).toBe(emails[0]);
    await create(emails[2] ?? "");
    if (first.next_cursor === null) throw new Error("expected a second page");
    const second = await read(first.next_cursor);
    expect(second.people[0]?.email).toBe(emails[1]);
  } finally {
    await migrator.query("delete from access_assignment where email=any($1)", [
      emails,
    ]);
    await migrator.query('delete from "user" where email = any($1)', [emails]);
  }
});

it("refuses an unknown audit via like an unknown decision", async () => {
  const admin = await signIn(["admin"]);
  const response = await ask("GET", "/admin/audit?via=garbage", {
    cookie: admin.cookie,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "invalid_via" });
});

it.each([1, 2])(
  "retries a forced deadlock once when signing out (%i failures)",
  async (failures) => {
    const grant = await connect();
    const userId = (
      await auth.api.getSession({
        headers: new Headers({ cookie: grant.cookie }),
      })
    )?.user.id;
    await migrator.query(
      "create table review_deadlock_target (id text, failures integer)",
    );
    await migrator.query("create sequence review_deadlock_attempts");
    await migrator.query("insert into review_deadlock_target values ($1, $2)", [
      userId,
      failures,
    ]);
    await migrator.query(`create function review_deadlock() returns trigger language plpgsql security definer set search_path = pg_catalog as $$ begin
    if NEW.user_id = (select id from public.review_deadlock_target) and nextval('public.review_deadlock_attempts') <= (select failures from public.review_deadlock_target) then
      raise exception 'forced racing refresh deadlock' using errcode = '40P01'; end if; return NEW; end $$`);
    await migrator.query(
      "create trigger review_deadlock before insert on oauth_revocation for each row when (new.client_id is not null) execute function review_deadlock()",
    );
    try {
      expect(
        (await ask("POST", "/me/sign-out-everywhere", { cookie: grant.cookie }))
          .status,
      ).toBe(failures === 1 ? 200 : 503);
      expect(
        (
          await migrator.query<{ last_value: string }>(
            "select last_value from review_deadlock_attempts",
          )
        ).rows[0]?.last_value,
      ).toBe("2");
      expect((await mcp(grant.accessToken)).status).toBe(
        failures === 1 ? 401 : 200,
      );
    } finally {
      await migrator.query("drop trigger review_deadlock on oauth_revocation");
      await migrator.query("drop function review_deadlock()");
      await migrator.query("drop table review_deadlock_target");
      await migrator.query("drop sequence review_deadlock_attempts");
    }
  },
);

it("refuses decoded NUL cursors and keeps legacy sign-in reasons readable without claiming verification", async () => {
  const person = await signIn(["admin"]);
  const bad = await ask(
    "GET",
    `/admin/people?cursor=${Buffer.from("bad\0cursor").toString("base64url")}`,
    { cookie: person.cookie },
  );
  expect(bad.status).toBe(400);
  const email = `000-${randomUUID()}@legacy.example.com`;
  const inserted = await migrator.query<{ id: string }>(
    `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,reason)
 values ('person',$1,'browser',gen_random_uuid(),'sign_in','person','sign_in','deny','refused','legacy plain reason') returning id::text`,
    [email],
  );
  try {
    const page = await ask("GET", "/admin/people?limit=200", {
      cookie: person.cookie,
    });
    expect(page.status).toBe(200);
    const parsed = z
      .object({
        people: z.array(
          z.object({
            email: z.string(),
            verified: z.boolean().nullable(),
            suspended: z.boolean(),
            access_now: z.enum(["allow", "deny"]).nullable(),
            rules: z.array(z.number()),
          }),
        ),
      })
      .parse(await page.json());
    expect(parsed.people.find((row) => row.email === email)).toEqual({
      email,
      verified: null,
      suspended: false,
      access_now: null,
      rules: [],
    });
  } finally {
    await migrator.query("delete from audit_event where id=$1", [
      inserted.rows[0]?.id,
    ]);
  }
});

it.each([
  ['{"rules":[3],"verified":false}', false, [3]],
  ['{"rules":"bad","verified":"claimed"}', null, []],
] as const)(
  "shows only recorded verification evidence from %s",
  async (reason, verified, rules) => {
    const person = await signIn(["admin"]);
    const email = `000-${randomUUID()}@evidence.example.com`;
    const inserted = await migrator.query<{ id: string }>(
      `insert into audit_event (principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,reason)
 values ('person',$1,'browser',gen_random_uuid(),'sign_in','person','sign_in','deny','refused',$2) returning id::text`,
      [email, reason],
    );
    try {
      const page = await ask("GET", "/admin/people?limit=200", {
        cookie: person.cookie,
      });
      expect(page.status).toBe(200);
      const parsed = z
        .object({
          people: z.array(
            z.object({
              email: z.string(),
              verified: z.boolean().nullable(),
              suspended: z.boolean(),
              rules: z.array(z.number()),
            }),
          ),
        })
        .parse(await page.json());
      expect(parsed.people.find((row) => row.email === email)).toEqual({
        email,
        verified,
        suspended: false,
        rules,
      });
    } finally {
      await migrator.query("delete from audit_event where id=$1", [
        inserted.rows[0]?.id,
      ]);
    }
  },
);
