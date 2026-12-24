import { createMetricOwners } from "./metric-owners.js";
import { databaseRolesForUser } from "../access/database-access.js";
import { accessTestResult, createAdminPeople } from "./admin-people.js";
import {
  noAccessRoles,
  noAssistantRights,
} from "../../test/no-access-roles.js";
import { noActionRights } from "../../test/no-action-rights.js";
import { createAdminActions } from "./admin-action.js";
import { z } from "zod";
import {
  sessionPerson,
  createAuthenticate,
  resourcesFor,
} from "../auth/authenticate.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import { createAuditLog } from "../audit/audit-log.js";
import { logger } from "../../test/log-sink.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCliDatabase, cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAccessManagement } from "./access-management.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let service: ReturnType<typeof createAccessManagement>;
const actor: Principal = {
  kind: "person",
  id: "admin",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "admin-session" },
};
beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw"), max: 1 });
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
    ('admin','Admin','admin@example.com','dev',true),('target','Target','target@example.com','dev',true)`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at) values
    ('admin-session','admin','synthetic-test-session',now()+interval '1 day',now()),
    ('target-session','target','synthetic-target-session',now()+interval '1 day',now())`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
    values('admin@example.com','dev','{admin}','test','admin',now())`);
  service = createAccessManagement({
    pool,
    authorizer: createAuthorizer(cerbosUrl()),
    baseUrl: new URL("http://localhost:3000"),
  });
});
afterAll(async () => {
  await Promise.all([pool.end(), owner.end()]);
  await isolated.close();
});
const apply = (change: unknown, principal = actor) =>
  service.change(principal, randomUUID(), change);
const invite = (email = `${randomUUID()}@example.com`) => ({
  kind: "create",
  email,
  provider: "dev",
  roles: ["viewer"],
  attributes: { region: [] },
});

it("creates manual invitations and atomically records server-derived actor and channel", async () => {
  const requestId = randomUUID();
  const result = await service.change(actor, requestId, invite());
  expect(result).toMatchObject({
    assignment: { state: "pending", revision: "1" },
    email_sent: false,
    delivery: "manual",
    sign_in_url: "http://localhost:3000/sign-in",
  });
  expect(
    (
      await owner.query(
        'select actor_person_id,actor_session_id,via,decision,"before","after"->>\'state\' as state from audit_event where request_id=$1',
        [requestId],
      )
    ).rows,
  ).toEqual([
    {
      actor_person_id: "admin",
      actor_session_id: "admin-session",
      via: "web",
      decision: "allow",
      before: null,
      state: "pending",
    },
  ]);
});
it("refuses duplicates and stale edits, and repeats revocation without changing its revision", async () => {
  const change = invite();
  const created = await apply(change);
  await expect(apply(change)).rejects.toMatchObject({
    code: "access.assignment_exists",
  });
  const id = created.assignment?.id;
  const edited = await apply({
    kind: "update",
    id,
    revision: "1",
    roles: ["editor"],
    attributes: {},
  });
  expect(edited.assignment).toMatchObject({ revision: "2", roles: ["editor"] });
  await expect(
    apply({
      kind: "update",
      id,
      revision: "1",
      roles: ["admin"],
      attributes: {},
    }),
  ).rejects.toMatchObject({ code: "access.stale_revision" });
  const revoked = await apply({ kind: "revoke", id, revision: "2" });
  expect(revoked.assignment).toMatchObject({ state: "revoked", revision: "3" });
  expect(
    (await apply({ kind: "revoke", id, revision: "2" })).assignment,
  ).toEqual(revoked.assignment);
});
it("checks credential and scope before hidden or missing targets, and audits refusal", async () => {
  const refused: Principal[] = [
    { ...actor, kind: "service_account" },
    { ...actor, via: "mcp" },
    {
      ...actor,
      via: "api",
      client_id: "other",
      connection: {
        kind: "oauth",
        id: "other",
        sessionId: "admin-session",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 3600000,
      },
    },
    ...[[], ["metrics:read"], ["metrics:read", "ops:write"]].map((scopes) => ({
      ...actor,
      via: "api" as const,
      client_id: "mb-cli",
      scopes,
      connection: {
        kind: "oauth" as const,
        id: "mb-cli",
        sessionId: "admin-session",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 3600000,
      },
    })),
  ];
  for (const principal of refused) {
    const requestIds = [randomUUID(), randomUUID()];
    const errors = await Promise.allSettled(
      ["target", "missing"].map((person_id, index) =>
        service.change(principal, requestIds[index] ?? "missing", {
          kind: "suspend",
          person_id,
          reason: "test",
        }),
      ),
    );
    const events = await owner.query(
      "select principal_kind,principal_id,actor_person_id,decision,status,resource_id from audit_event where request_id=any($1) order by id",
      [requestIds],
    );
    expect(events.rows).toEqual(
      requestIds.map(() => ({
        principal_kind: principal.kind,
        principal_id: principal.id,
        actor_person_id: principal.kind === "person" ? principal.id : null,
        decision: "deny",
        status:
          principal.client_id === "mb-cli"
            ? "access.scope_required"
            : "forbidden",
        resource_id: "change",
      })),
    );
    expect(errors.every((result) => result.status === "rejected")).toBe(true);
    const reasons = errors.map((result) =>
      result.status === "rejected"
        ? z
            .object({ code: z.string(), message: z.string() })
            .parse(result.reason)
        : null,
    );
    expect(reasons[0]).toMatchObject({
      code:
        principal.client_id === "mb-cli"
          ? "access.scope_required"
          : "forbidden",
    });
    expect(reasons[1]).toEqual(reasons[0]);
  }
});
for (const channel of ["browser", "cli"]) {
  for (const self of [true, false]) {
    it(`enforces suspension guards for ${self ? "self" : "last direct admin"} through ${channel}`, async () => {
      const application = reviewApplication();
      await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
        values('target@example.com','dev','{admin}','test','target',now())`);
      if (!self) {
        // Domain admins may manage access but do not count as recovery anchors.
        await owner.query(`insert into access_assignment(domain,provider,roles,created_by)
          values('example.com','dev','{admin}','test')`);
        await owner.query(
          "update access_assignment set roles='{viewer}' where accepted_user_id='admin'",
        );
        await owner.query(
          "update \"user\" set domain_verified=true where id='admin'",
        );
      }
      try {
        const signedIn = await application.signIn("admin@example.com");
        expect(signedIn.status).toBe(200);
        const cookie = signedIn.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
        let headers: Record<string, string> = { cookie };
        if (channel === "cli") {
          const post = (
            path: string,
            fields: Record<string, string>,
            browser = false,
          ) =>
            application.app.request(path, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                origin: "http://localhost:3000",
                ...(browser ? { cookie } : {}),
              },
              body: new URLSearchParams(fields),
            });
          const grant = z
            .object({ device_code: z.string(), user_code: z.string() })
            .parse(
              await (
                await post("/api/auth/device/code", {
                  client_id: "mb-cli",
                  resource: "http://localhost:3000/api/v1",
                  scope: "access:write",
                })
              ).json(),
            );
          expect(
            (await post("/device", { user_code: grant.user_code }, true))
              .status,
          ).toBe(200);
          expect(
            (
              await post(
                "/device",
                { user_code: grant.user_code, decision: "approve" },
                true,
              )
            ).status,
          ).toBe(200);
          const token = z
            .object({
              access_token: z.string(),
              scope: z.literal("metrics:read access:write"),
              refresh_token: z.never().optional(),
            })
            .parse(
              await (
                await post("/api/auth/oauth2/token", {
                  client_id: "mb-cli",
                  resource: "http://localhost:3000/api/v1",
                  grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                  device_code: grant.device_code,
                })
              ).json(),
            );
          headers = { authorization: `Bearer ${token.access_token}` };
        }
        const response = await application.app.request(
          "/api/v1/admin/access/changes",
          {
            method: "POST",
            headers: {
              ...headers,
              origin: "http://localhost:3000",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              kind: "suspend",
              person_id: self ? "admin" : "target",
              reason: "test",
            }),
          },
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          error: self ? "access.self_suspend" : "access.last_admin",
        });
        expect(
          (
            await owner.query(
              "select id,banned,ban_reason from \"user\" where id in ('admin','target') order by id",
            )
          ).rows,
        ).toEqual([
          { id: "admin", banned: false, ban_reason: null },
          { id: "target", banned: false, ban_reason: null },
        ]);
        expect(
          (await owner.query("select id from session where id='admin-session'"))
            .rowCount,
        ).toBe(1);
        expect(
          (
            await owner.query(
              "select id from audit_event where action='access_suspend' and request_id=$1",
              [z.uuid().parse(response.headers.get("x-request-id"))],
            )
          ).rows,
        ).toEqual([]);
      } finally {
        await owner.query(
          "update \"user\" set banned=false,ban_reason=null where id in ('admin','target')",
        );
        await owner.query(
          "update access_assignment set roles='{admin}' where accepted_user_id='admin'",
        );
        await owner.query(
          "delete from access_assignment where accepted_user_id='target' or domain='example.com'",
        );
        await owner.query(`insert into session(id,user_id,token,expires_at,updated_at)
          values('admin-session','admin','synthetic-test-session',now()+interval '1 day',now()) on conflict do nothing`);
        await application.close();
      }
    });
  }
}

it("maps an empty suspension reason to a correction the database accepts", async () => {
  await expect(
    apply({ kind: "suspend", person_id: "target", reason: "" }),
  ).rejects.toMatchObject({
    status: 400,
    code: "invalid_body",
    field: "reason",
    rule: "user_ban_reason_check",
    suggestion:
      'Supply a nonempty suspension reason, for example "Access review".',
  });
  expect(
    (
      await owner.query(
        "select banned,ban_reason from \"user\" where id='target'",
      )
    ).rows,
  ).toEqual([{ banned: false, ban_reason: null }]);
  try {
    expect(
      await apply({
        kind: "suspend",
        person_id: "target",
        reason: "Access review",
      }),
    ).toMatchObject({ person: { banned: true } });
  } finally {
    await apply({ kind: "unsuspend", person_id: "target" });
  }
});
it("suspends repeatably, removes credentials, and never restores sessions on unsuspend", async () => {
  expect(
    await apply({ kind: "suspend", person_id: "target", reason: "test" }),
  ).toMatchObject({ person: { banned: true } });
  expect(
    await apply({ kind: "suspend", person_id: "target", reason: "test" }),
  ).toMatchObject({ person: { banned: true } });
  expect(
    (await owner.query("select id from session where user_id='target'")).rows,
  ).toEqual([]);
  expect(await apply({ kind: "unsuspend", person_id: "target" })).toMatchObject(
    { person: { banned: false } },
  );
  expect(
    (await owner.query("select id from session where user_id='target'")).rows,
  ).toEqual([]);
  await expect(
    apply({ kind: "suspend", person_id: "admin", reason: "test" }),
  ).rejects.toMatchObject({ code: "access.last_admin" });
});
it("rolls back the change when audit insertion fails and refuses direct and forged writes", async () => {
  await owner.query("revoke insert on audit_event from access_owner");
  const change = invite();
  try {
    await expect(apply(change)).rejects.toMatchObject({ status: 503 });
  } finally {
    await owner.query("grant insert on audit_event to access_owner");
  }
  expect(
    (
      await owner.query("select id from access_assignment where email=$1", [
        change.email,
      ])
    ).rows,
  ).toEqual([]);
  await expect(
    pool.query("update access_assignment set roles='{admin}'"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query(
      "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision) values('person','admin','cli',$1,'access_create','person','target','allow')",
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
it("rereads the actor under the state lock and refuses a stale allow", async () => {
  const stale: Principal = {
    ...actor,
    id: "target",
    connection: { kind: "session", id: "target-session" },
  };
  await expect(apply(invite(), stale)).rejects.toMatchObject({
    code: "forbidden",
  });
});

it("accepts a pending invitation through real sign-in and loses access immediately on revocation", async () => {
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: createAuditLog(auditPool, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "synthetic-access-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
  });
  const app = createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    accessManagement: service,
    adminPeople: createAdminPeople({
      accessRoles: noAccessRoles,
      assistantRights: noAssistantRights,
      actionRights: noActionRights,
      authorizer: createAuthorizer(cerbosUrl()),
      metricOwners: createMetricOwners({
        pool,
        logger,
        authorizer: createAuthorizer(cerbosUrl()),
        baseUrl: new URL("http://localhost:3000"),
        catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      }),
      pool,
      access: auth.access,
      logger,
      audit: createAuditLog(auditPool, pool),
      act: createAdminActions({
        baseUrl: auth.baseUrl,
        authorizer: createAuthorizer(cerbosUrl()),
        audit: createAuditLog(auditPool, pool),
      }),
    }),
  });
  const authenticate = createAuthenticate(auth, null);
  app.get("/probe", async (c) =>
    c.json(await authenticate(c, resourcesFor(auth.baseUrl).api)),
  );
  const change = invite();
  const created = await apply(change);
  try {
    const signedIn = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify({ email: change.email }),
    });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const who = () => app.request("/probe", { headers: { cookie } });
    expect((await who()).status).toBe(200);
    expect(await sessionPerson(auth, new Headers({ cookie }))).toMatchObject({
      roles: ["viewer"],
    });
    expect(
      (
        await owner.query(
          "select state,revision from access_assignment where id=$1",
          [created.assignment?.id],
        )
      ).rows,
    ).toEqual([{ state: "active", revision: "2" }]);
    await apply({ kind: "revoke", id: created.assignment?.id, revision: "2" });
    expect((await who()).status).toBe(403);
    expect(await sessionPerson(auth, new Headers({ cookie }))).toBe("removed");
  } finally {
    await auditPool.end();
  }
});

it("serves access reads and changes through authenticated routes with CSRF and no-store", async () => {
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: createAuditLog(auditPool, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "synthetic-access-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: ["127.0.0.1"],
    providers: {},
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
  });
  const app = createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    accessManagement: service,
    adminPeople: createAdminPeople({
      accessRoles: noAccessRoles,
      assistantRights: noAssistantRights,
      actionRights: noActionRights,
      authorizer: createAuthorizer(cerbosUrl()),
      metricOwners: createMetricOwners({
        pool,
        logger,
        authorizer: createAuthorizer(cerbosUrl()),
        baseUrl: new URL("http://localhost:3000"),
        catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      }),
      pool,
      access: auth.access,
      logger,
      audit: createAuditLog(auditPool, pool),
      act: createAdminActions({
        baseUrl: auth.baseUrl,
        authorizer: createAuthorizer(cerbosUrl()),
        audit: createAuditLog(auditPool, pool),
      }),
    }),
  });
  let address = 0;
  const post = (
    path: string,
    fields: Record<string, string>,
    cookie?: string,
  ) =>
    app.request(
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "http://localhost:3000",
          "x-forwarded-for": `10.23.0.${String(++address)}`,
          ...(cookie === undefined ? {} : { cookie }),
        },
        body: new URLSearchParams(fields),
      },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
  try {
    const login = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com" }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const ask = (headers: Record<string, string>, body: unknown = invite()) =>
      app.request("/api/v1/admin/access/changes", {
        method: "POST",
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    expect((await ask({})).status).toBe(401);
    expect(
      (await ask({ cookie, origin: "https://other.example" })).status,
    ).toBe(403);
    expect(
      (
        await ask(
          { cookie },
          { ...invite(), actor_person_id: "forged", via: "cli" },
        )
      ).status,
    ).toBe(400);
    const browserChange = await ask({ cookie });
    expect(browserChange.status).toBe(200);
    expect(browserChange.headers.get("cache-control")).toBe("no-store");
    const assignment = (
      await owner.query<{ id: string }>(
        "select id from access_assignment where accepted_user_id='admin'",
      )
    ).rows[0];
    expect(
      (
        await ask(
          { cookie },
          {
            kind: "update",
            id: assignment?.id,
            revision: "1",
            roles: ["admin", "custom_role"],
            attributes: {},
          },
        )
      ).status,
    ).toBe(200);
    const people = await app.request("/api/v1/admin/people?limit=200", {
      headers: { cookie },
    });
    expect(people.status).toBe(200);
    const listed = z
      .object({
        people: z.array(
          z.object({
            id: z.string().nullable(),
            roles: z.array(z.string()),
            assignments: z
              .array(
                z.object({
                  id: z.string(),
                  revision: z.string(),
                  roles: z.array(z.string()),
                }),
              )
              .optional(),
          }),
        ),
      })
      .parse(await people.json());
    expect(listed.people.find((person) => person.id === "admin")).toMatchObject(
      {
        roles: ["admin", "custom_role"],
        assignments: [{ id: assignment?.id, revision: "1", roles: ["admin"] }],
      },
    );
    const tested = await app.request("/api/v1/admin/access-test", {
      method: "POST",
      headers: {
        cookie,
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "admin@example.com" }),
    });
    expect(tested.status).toBe(200);
    const preview = z
      .object({
        rules: z.array(
          z.object({
            assignment_id: z.string(),
            revision: z.string(),
            roles: z.array(z.string()),
          }),
        ),
      })
      .parse(await tested.json());
    expect(
      preview.rules.find((rule) => rule.assignment_id === assignment?.id),
    ).toMatchObject({ revision: "2", roles: ["admin", "custom_role"] });

    for (const path of ["assignments", "invitations"]) {
      expect((await app.request(`/api/v1/admin/access/${path}`)).status).toBe(
        401,
      );
      const response = await app.request(
        `/api/v1/admin/access/${path}?limit=1`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const page = z
        .object({
          assignments: z.array(
            z.object({ id: z.uuid(), revision: z.string() }),
          ),
          next_cursor: z.uuid(),
        })
        .parse(await response.json());
      expect(page.assignments).toHaveLength(1);
    }
    const grantShape = z.object({
      device_code: z.string(),
      user_code: z.string(),
    });
    for (const scope of [
      "metrics:read",
      "metrics:read ops:write",
      "access:write",
    ]) {
      const started = await post("/api/auth/device/code", {
        client_id: "mb-cli",
        resource: "http://localhost:3000/api/v1",
        scope,
      });
      expect(started.status).toBe(200);
      const grant = grantShape.parse(await started.json());
      expect(
        (await post("/device", { user_code: grant.user_code }, cookie)).status,
      ).toBe(200);
      expect(
        (
          await post(
            "/device",
            { user_code: grant.user_code, decision: "approve" },
            cookie,
          )
        ).status,
      ).toBe(200);
      const exchanged = await post("/api/auth/oauth2/token", {
        client_id: "mb-cli",
        resource: "http://localhost:3000/api/v1",
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: grant.device_code,
      });
      const tokens = z
        .object({ access_token: z.string() })
        .parse(await exchanged.json());
      const result = await ask({
        authorization: `Bearer ${tokens.access_token}`,
      });
      expect(result.status).toBe(scope === "access:write" ? 200 : 403);
      if (scope !== "access:write")
        expect(await result.json()).toMatchObject({
          error: "access.scope_required",
          field: "scope",
        });
    }
    expect(
      (
        await owner.query(
          "select distinct via from audit_event where action='access_create' and client_id='mb-cli'",
        )
      ).rows,
    ).toEqual([{ via: "cli" }]);
  } finally {
    await auditPool.end();
  }
});

it("refuses database-invalid role and matcher values without a second validator", async () => {
  await expect(apply({ ...invite(), roles: [] })).rejects.toMatchObject({
    code: "invalid_body",
    field: "access_assignment_roles_check",
  });
  await expect(
    apply({
      kind: "create",
      domain: "gmail.com",
      provider: "dev",
      roles: ["viewer"],
      attributes: {},
    }),
  ).rejects.toMatchObject({
    code: "invalid_body",
    field: "access_assignment_matcher_check",
  });
});

it("takes a number as an attribute, and leaves its bounds to the database", async () => {
  expect(
    await apply({
      ...invite(),
      attributes: { refund_limit: 1000.5, m: ["DK"] },
    }),
  ).toMatchObject({
    assignment: { attributes: { refund_limit: 1000.5, m: ["DK"] } },
  });
  await expect(
    apply({ ...invite(), attributes: { refund_limit: 2 ** 53 } }),
  ).rejects.toMatchObject({
    code: "invalid_body",
    field: "access_assignment_attributes_check",
  });
});

it("says when a name is a list for some and a number for others", async () => {
  // Everyone of a domain, and one person who may be of it.
  const domain = `${randomUUID()}.example.com`;
  const first = await apply({
    kind: "create",
    domain,
    provider: "dev",
    roles: ["viewer"],
    attributes: { seats: ["DK"] },
  });
  expect(first.warnings).toBeUndefined();
  const clash = await apply({
    ...invite(`ida@${domain}`),
    attributes: { seats: 3 },
  });
  expect(clash.warnings).toEqual([
    expect.stringMatching(
      `^seats is a list in one assignment and a number in another \\(.*${first.assignment?.id ?? "missing"}`,
    ),
  ]);
  const alone = await apply({ ...invite(), attributes: { desks: 3 } });
  expect(alone.warnings).toBeUndefined();
  // Nobody has two addresses, so these two never meet in one person.
  const apart = await apply({ ...invite(), attributes: { desks: ["DK"] } });
  expect(apart.warnings).toBeUndefined();
});

it("records refused service accounts with their true kind and no person actor", async () => {
  const requestId = randomUUID();
  await expect(
    service.change(
      {
        ...actor,
        kind: "service_account",
        via: "api",
        connection: { kind: "api_key", id: randomUUID() },
      },
      requestId,
      invite(),
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(
    (
      await owner.query(
        "select principal_kind,actor_person_id,actor_session_id,via from audit_event where request_id=$1",
        [requestId],
      )
    ).rows,
  ).toEqual([
    {
      principal_kind: "service_account",
      actor_person_id: null,
      actor_session_id: null,
      via: "api",
    },
  ]);
});

it("rolls back first-user invitation acceptance when its audit fails", async () => {
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: createAuditLog(auditPool, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "synthetic-access-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
  });
  const app = createApp({ pool, auth, logger, gitSha: "test" });
  const change = invite();
  const created = await apply(change);
  await owner.query("revoke insert on audit_event from access_owner");
  try {
    const response = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: change.email }),
    });
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(
      (
        await owner.query('select id from "user" where email=$1', [
          change.email,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query(
          "select state,revision from access_assignment where id=$1",
          [created.assignment?.id],
        )
      ).rows,
    ).toEqual([{ state: "pending", revision: "1" }]);
  } finally {
    await owner.query("grant insert on audit_event to access_owner");
    await auditPool.end();
  }
});

it("cannot accept a revoked invitation when sign-in races revocation", async () => {
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: createAuditLog(auditPool, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "synthetic-access-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
  });
  const app = createApp({ pool, auth, logger, gitSha: "test" });
  const change = invite();
  const created = await apply(change);
  const backend = (
    await pool.query<{ pid: number }>("select pg_backend_pid() as pid")
  ).rows[0];
  if (!backend) throw new Error("Missing admission backend");
  const blocker = await owner.connect();
  try {
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    const signIn = app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: change.email }),
    });
    let waiting = 0;
    for (let attempt = 0; attempt < 200 && waiting === 0; attempt++) {
      waiting =
        (
          await blocker.query<{ count: number }>(
            "select count(*)::int as count from pg_locks where pid=$1 and not granted",
            [backend.pid],
          )
        ).rows[0]?.count ?? 0;
    }
    expect(waiting).toBe(1);
    await blocker.query(
      "update access_assignment set state='revoked',revoked_at=now(),revision=revision+1 where id=$1",
      [created.assignment?.id],
    );
    await blocker.query("commit");
    const response = await signIn;
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(
      (
        await owner.query('select id from "user" where email=$1', [
          change.email,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query(
          "select count(*)::int as count from audit_event where action='access_accept' and resource_id=$1",
          [created.assignment?.id],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await auditPool.end();
  }
});

it("reinvites an expired address with a new pending assignment", async () => {
  const change = invite();
  const first = await apply(change);
  await owner.query(
    "update access_assignment set created_at=now()-interval '8 days',expires_at=now()-interval '1 day' where id=$1",
    [first.assignment?.id],
  );
  const second = await apply(change);
  expect(second.affected_count).toBe(2);
  expect(second.changes).toHaveLength(2);
  expect(second.assignment?.id).not.toBe(first.assignment?.id);
  expect(second.assignment).toMatchObject({ state: "pending", revision: "1" });
  expect(
    (
      await owner.query("select state from access_assignment where id=$1", [
        first.assignment?.id,
      ])
    ).rows,
  ).toEqual([{ state: "revoked" }]);
});

it("records decision-time roles when an admin demotes their own assignment", async () => {
  await owner.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values('self-demotion','Admin','self-demotion@example.com','dev',true)`,
  );
  await owner.query(
    `insert into session(id,user_id,token,expires_at,updated_at) values('self-demotion-session','self-demotion','synthetic-self-session',now()+interval '1 day',now())`,
  );
  const assignment = (
    await owner.query<{ id: string }>(
      `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('self-demotion@example.com','dev','{admin}','test','self-demotion',now()) returning id`,
    )
  ).rows[0];
  const principal: Principal = {
    ...actor,
    id: "self-demotion",
    connection: { kind: "session", id: "self-demotion-session" },
  };
  const requestId = randomUUID();
  await service.change(principal, requestId, {
    kind: "update",
    id: assignment?.id,
    revision: "1",
    roles: ["viewer"],
    attributes: {},
  });
  expect(
    (
      await owner.query(
        "select roles,\"after\"->'roles' as after from audit_event where request_id=$1",
        [requestId],
      )
    ).rows,
  ).toEqual([{ roles: ["admin"], after: ["viewer"] }]);
  await expect(apply(invite(), principal)).rejects.toMatchObject({
    code: "forbidden",
  });
});

it("accepts recovery beside an ordinary invitation once through the real adapter", async () => {
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit: createAuditLog(auditPool, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "synthetic-access-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
  });
  const app = createApp({ pool, auth, logger, gitSha: "test" });
  const change = invite();
  const ordinary = await apply(change);
  await owner.query(
    "select access_local_claim($1,'dev','operator','recover')",
    [change.email],
  );
  try {
    const response = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: change.email }),
    });
    expect(response.status).toBe(200);
    expect(
      (
        await owner.query(
          "select roles,revision,state from access_assignment where id=$1",
          [ordinary.assignment?.id],
        )
      ).rows,
    ).toEqual([{ roles: ["admin", "viewer"], revision: "2", state: "active" }]);
    expect(
      (
        await owner.query(
          "select count(*)::int as count from audit_event where action='access_accept' and resource_id=$1",
          [ordinary.assignment?.id],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
  } finally {
    await auditPool.end();
  }
});

function reviewApplication(authPool: pg.Pool = pool) {
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    pool: authPool,
    deadlinePool: authPool,
    rateLimitPool: authPool,
    audit: createAuditLog(auditPool, pool),
    logger,
    baseUrl: new URL("http://localhost:3000"),
    secret: "synthetic-access-test-secret-of-at-least-32-characters",
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
  });
  const app = createApp({
    pool: authPool,
    auth,
    logger,
    gitSha: "review-test",
    accessManagement: service,
    adminPeople: createAdminPeople({
      accessRoles: noAccessRoles,
      assistantRights: noAssistantRights,
      actionRights: noActionRights,
      authorizer: createAuthorizer(cerbosUrl()),
      metricOwners: createMetricOwners({
        pool,
        logger,
        authorizer: createAuthorizer(cerbosUrl()),
        baseUrl: new URL("http://localhost:3000"),
        catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      }),
      pool: authPool,
      access: auth.access,
      logger,
      audit: createAuditLog(auditPool, pool),
      act: createAdminActions({
        baseUrl: auth.baseUrl,
        authorizer: createAuthorizer(cerbosUrl()),
        audit: createAuditLog(auditPool, pool),
      }),
    }),
  });
  const signIn = (email: string) =>
    app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
  return {
    app,
    auth,
    audit: createAuditLog(auditPool, pool),
    signIn,
    close: () => auditPool.end(),
  };
}

for (const invitations of [false, true]) {
  it(`reads ${invitations ? "invitations" : "assignments"} through real Cerbos without taking the access lock`, async () => {
    const readPool = new pg.Pool({
      connectionString: isolated.url("api_rw"),
      statement_timeout: 30_000,
      lock_timeout: 1500,
    });
    const reads = createAccessManagement({
      pool: readPool,
      authorizer: createAuthorizer(cerbosUrl()),
      baseUrl: new URL("http://localhost:3000"),
    });
    const blocker = await owner.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select id from access_state where id for update");
      const result = await reads.list(actor, randomUUID(), invitations, {
        limit: 1,
      });
      expect(result.assignments).toHaveLength(1);
    } finally {
      await blocker.query("rollback");
      blocker.release();
      await readPool.end();
    }
  });
}

it("does not delay sign-in behind a burst of credential and scope refusals", async () => {
  const refusedPool = new pg.Pool({
    connectionString: isolated.url("api_rw"),
    application_name: "access-refusal-burst",
    max: 4,
  });
  const authPool = new pg.Pool({
    connectionString: isolated.url("api_rw"),
    statement_timeout: 30_000,
    lock_timeout: 1500,
  });
  const refusedService = createAccessManagement({
    pool: refusedPool,
    authorizer: createAuthorizer(cerbosUrl()),
    baseUrl: new URL("http://localhost:3000"),
  });
  const application = reviewApplication(authPool);
  const change = invite();
  await apply(change);
  const blocker = await owner.connect();
  const attempts: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await owner.query(`create function public.review_refusal_barrier() returns trigger language plpgsql as $$ begin
      if new.action='access_refusal' then perform pg_advisory_xact_lock(197301); end if; return new; end $$`);
    await owner.query(
      "create trigger review_refusal_barrier before insert on audit_event for each row execute function public.review_refusal_barrier()",
    );
    await blocker.query("select pg_advisory_lock(197301)");
    const principals: Principal[] = [
      { ...actor, kind: "service_account" },
      { ...actor, via: "mcp" },
      {
        ...actor,
        via: "api",
        client_id: "mb-cli",
        scopes: ["metrics:read"],
        connection: {
          kind: "oauth",
          id: "mb-cli",
          sessionId: "admin-session",
          issuedAt: Date.now(),
          expiresAt: Date.now() + 3600000,
        },
      },
    ];
    attempts.push(
      Promise.allSettled(
        Array.from({ length: 12 }, (_, index) =>
          refusedService.change(
            principals[index % principals.length] ?? actor,
            randomUUID(),
            invite(),
          ),
        ),
      ),
    );
    let waiting = 0;
    for (let attempt = 0; attempt < 200 && waiting < 4; attempt++)
      waiting =
        (
          await blocker.query<{ count: number }>(
            "select count(distinct l.pid)::int as count from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.application_name='access-refusal-burst' and not l.granted",
          )
        ).rows[0]?.count ?? 0;
    expect(waiting).toBe(4);
    const signedIn = await application.signIn(change.email);
    expect(signedIn.status).toBe(200);
  } finally {
    await blocker.query("select pg_advisory_unlock(197301)");
    const results = (await Promise.all(attempts)).flat();
    expect(results).toHaveLength(12);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    await owner.query(
      "drop trigger if exists review_refusal_barrier on audit_event",
    );
    await owner.query(
      "drop function if exists public.review_refusal_barrier()",
    );
    blocker.release();
    await Promise.all([refusedPool.end(), authPool.end(), application.close()]);
  }
});

it("refuses a non-admin person on both access list routes and names each refused resource", async () => {
  const application = reviewApplication();
  const change = invite();
  await apply(change);
  try {
    const signIn = await application.signIn(change.email);
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const person = await application.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    for (const resource of ["assignments", "invitations"]) {
      const response = await application.app.request(
        `/api/v1/admin/access/${resource}`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(403);
      expect(
        (
          await owner.query(
            "select principal_id,decision,status,resource_id from audit_event where action='access_refusal' and principal_id=$1 order by id desc limit 1",
            [person?.user.id],
          )
        ).rows,
      ).toEqual([
        {
          principal_id: person?.user.id,
          decision: "deny",
          status: "forbidden",
          resource_id: resource,
        },
      ]);
    }
  } finally {
    await application.close();
  }
});

it("uses the SQL matcher for non-ASCII admission and address-only previews", async () => {
  await owner.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values('review-unicode','Unicode','élise@example.com','dev',true)`,
  );
  const created = await apply({
    ...invite("élise@example.com"),
    attributes: { region: ["SE", "DK"], empty: [] },
  });
  const application = reviewApplication();
  const people = createAdminPeople({
    accessRoles: noAccessRoles,
    assistantRights: noAssistantRights,
    actionRights: noActionRights,
    authorizer: createAuthorizer(cerbosUrl()),
    metricOwners: createMetricOwners({
      pool,
      logger,
      authorizer: createAuthorizer(cerbosUrl()),
      baseUrl: new URL("http://localhost:3000"),
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    }),
    pool,
    access: application.auth.access,
    logger,
    audit: application.audit,
    act: createAdminActions({
      baseUrl: application.auth.baseUrl,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: application.audit,
    }),
  });
  try {
    for (const email of [
      "éLISE@EXAMPLE.COM",
      "Élise@example.com",
      "KIM@example.com",
    ]) {
      const facts = {
        email,
        provider: "dev",
        emailVerifiedAtSignIn: true,
        domainVerified: false,
        groups: [],
        banned: false,
      };
      const resolved = await databaseRolesForUser(pool, facts);
      const sqlPreview = (
        await pool.query<{ result: unknown }>(
          "select access_preview($1) as result",
          [email],
        )
      ).rows[0]?.result;
      const preview = accessTestResult.parse(
        await people.accessTest(actor, randomUUID(), { email }),
      );
      expect(preview).toEqual(sqlPreview);
      const rule = preview.rules.find(
        (rule) => rule.assignment_id === created.assignment?.id,
      );
      expect(rule?.outcome).toBe(
        email === "éLISE@EXAMPLE.COM" ? "conditional" : "no_match",
      );
      expect(resolved?.roles ?? []).toEqual(
        email === "éLISE@EXAMPLE.COM" ? ["viewer"] : [],
      );
      if (email === "KIM@example.com")
        expect(preview.summary).toBe(
          "No rule grants roles for this address, with any provider or verification.",
        );
    }
  } finally {
    await application.close();
  }
});

it("refuses incomplete suspension facts instead of treating them as unbanned", async () => {
  expect(
    await databaseRolesForUser(pool, {
      email: "admin@example.com",
      provider: "dev",
      emailVerifiedAtSignIn: true,
      domainVerified: false,
      groups: [],
    }),
  ).toBeNull();
});

it("preserves an admission constraint refusal instead of turning it into unavailable", async () => {
  const application = reviewApplication();
  const change = invite();
  await apply(change);
  try {
    await owner.query(`create function public.review_admission_constraint() returns trigger language plpgsql as $$ begin
      if new.action='access_accept' then raise exception 'Name constraint' using errcode='23514',constraint='user_name_length_check'; end if; return new; end $$`);
    await owner.query(
      "create trigger review_admission_constraint before insert on audit_event for each row execute function public.review_admission_constraint()",
    );
    const response = await application.signIn(change.email);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: "A name can be at most 256 characters.",
    });
    expect(
      (
        await owner.query('select id from "user" where email=$1', [
          change.email,
        ])
      ).rows,
    ).toEqual([]);
  } finally {
    await owner.query(
      "drop trigger if exists review_admission_constraint on audit_event",
    );
    await owner.query(
      "drop function if exists public.review_admission_constraint()",
    );
    await application.close();
  }
});

it("refuses malformed writes and audits them before waiting for the access lock", async () => {
  const validationPool = new pg.Pool({
    connectionString: isolated.url("api_rw"),
    statement_timeout: 30_000,
    lock_timeout: 500,
  });
  const validated = createAccessManagement({
    pool: validationPool,
    authorizer: createAuthorizer(cerbosUrl()),
    baseUrl: new URL("http://localhost:3000"),
  });
  const blocker = await owner.connect();
  const requestId = randomUUID();
  try {
    await blocker.query("begin");
    await blocker.query("select id from access_state where id for update");
    await expect(
      validated.change(actor, requestId, { kind: "invalid" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_body" });
    expect(
      (
        await owner.query(
          "select decision,status,resource_id from audit_event where request_id=$1 and action='access_refusal'",
          [requestId],
        )
      ).rows,
    ).toEqual([
      { decision: "deny", status: "invalid_body", resource_id: "change" },
    ]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await validationPool.end();
  }
});

it("serializes concurrent admin removal and rechecks the waiting actor", async () => {
  await owner.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values ('second-admin','Admin','second-admin@example.com','dev',true)`,
  );
  await owner.query(
    `insert into session(id,user_id,token,expires_at,updated_at) values ('second-admin-session','second-admin','synthetic-second-session',now()+interval '1 day',now())`,
  );
  await owner.query(
    `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values ('second-admin@example.com','dev','{admin}','test','second-admin',now())`,
  );
  const second: Principal = {
    ...actor,
    id: "second-admin",
    connection: { kind: "session", id: "second-admin-session" },
  };
  const attempts = await Promise.allSettled([
    apply(
      { kind: "suspend", person_id: "second-admin", reason: "test" },
      actor,
    ),
    apply({ kind: "suspend", person_id: "admin", reason: "test" }, second),
  ]);
  expect(
    attempts.filter((attempt) => attempt.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    attempts.filter((attempt) => attempt.status === "rejected"),
  ).toHaveLength(1);
  expect(
    (await owner.query("select access_has_anchor() as anchor")).rows,
  ).toEqual([{ anchor: true }]);
});
