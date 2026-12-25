import pg from "pg";
import { decodeJwt } from "jose";
import { superuserUrl } from "../../test/database.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  approveLogin,
  startCliStack,
  type CliStack,
  localAccessIdentity,
  opsTestQuery,
  credentialState,
  type CliIdentity,
} from "../../test/cli/cli-stack.js";

let stack: CliStack | undefined;
afterEach(async () => {
  await stack?.close();
});

it("keeps read login separate, applies audited changes and safely repeats revocation", async () => {
  stack = await startCliStack({ access: true });
  const admin = await stack.deviceIdentity("admin");
  const path = join(admin.home, ".config/mb/credentials.json");
  const before = await readFile(path);
  const approval = await approveLogin(
    stack,
    "admin",
    ["login", "--scopes", "access:write", "--json"],
    admin,
  );
  expect(approval.exitCode).toBe(0);
  expect(await readFile(path)).toEqual(before);
  const grant = z
    .record(
      z.string(),
      z.object({
        access_token: z.string(),
        scope: z.literal("metrics:read access:write"),
        expires_at: z.number(),
        refresh_token: z.never().optional(),
      }),
    )
    .parse(
      JSON.parse(
        await readFile(
          join(admin.home, ".config/mb/access-write.json"),
          "utf8",
        ),
      ),
    );
  const create = await stack.run(
    [
      "access",
      "invitations",
      "create",
      "--email",
      "invite@example.com",
      "--provider",
      "oidc",
      "--role",
      "viewer",
      "--json",
    ],
    admin,
  );
  expect(create.exitCode).toBe(0);
  expect(create.document).toMatchObject({
    applied: true,
    changed: [],
    affected_count: 1,
  });
  const result = z
    .object({
      assignment: z.object({ id: z.string(), revision: z.string() }),
      delivery: z.literal("manual"),
      email_sent: z.literal(false),
    })
    .parse(create.document?.data);
  const id = result.assignment.id;
  const duplicate = await stack.run(
    [
      "access",
      "invitations",
      "create",
      "--email",
      "invite@example.com",
      "--provider",
      "oidc",
      "--role",
      "viewer",
      "--json",
    ],
    admin,
  );
  expect(duplicate.document).toMatchObject({
    ok: false,
    refusals: [{ code: "access.assignment_exists" }],
  });
  const edit = await stack.run(
    [
      "access",
      "assignments",
      "edit",
      id,
      "--revision",
      "1",
      "--role",
      "sales_viewer",
      "--json",
    ],
    admin,
  );
  expect(edit.exitCode).toBe(0);
  const stale = await stack.run(
    [
      "access",
      "assignments",
      "edit",
      id,
      "--revision",
      "1",
      "--role",
      "viewer",
      "--json",
    ],
    admin,
  );
  expect(stale.document).toMatchObject({
    ok: false,
    refusals: [{ code: "access.stale_revision" }],
  });
  const view = await stack.run(
    ["access", "invitations", "view", id, "--json"],
    admin,
  );
  expect(view.document).toMatchObject({
    data: { id, revision: "2", roles: ["sales_viewer"] },
  });
  for (const affected_count of [1, 0]) {
    const revoke = await stack.run(
      ["access", "invitations", "revoke", id, "--revision", "2", "--json"],
      admin,
    );
    expect(revoke.exitCode).toBe(0);
    expect(revoke.document).toMatchObject({ applied: true, affected_count });
  }
  const output = JSON.stringify([
    approval,
    create,
    duplicate,
    edit,
    stale,
    view,
  ]);
  for (const token of Object.values(grant))
    if (output.includes(token.access_token))
      throw new Error("CLI exposed a synthetic grant");
  expect(await readFile(path)).toEqual(before);
  expect(
    (await stack.auditRows()).filter((row) => row.action === "access_create"),
  ).toMatchObject([
    { via: "cli", principal_kind: "person", decision: "allow" },
  ]);
});

it("refuses read, ops-only and service credentials equally for hidden and missing targets", async () => {
  stack = await startCliStack({ access: true });
  const read = await stack.deviceIdentity("admin");
  const service = await stack.apiKey("admin");
  for (const identity of [read, service]) {
    for (const person of ["existing", "missing"]) {
      const reply = await stack.run(
        ["access", "people", "suspend", person, "--reason", "test", "--json"],
        identity,
      );
      expect(reply.exitCode).toBe(1);
      expect(reply.document).toMatchObject({
        ok: false,
        refusals: [
          {
            code:
              identity === read
                ? "access.scope_required"
                : "access.person_required",
          },
        ],
      });
    }
  }
  await approveLogin(
    stack,
    "admin",
    ["login", "--scopes", "ops:write", "--json"],
    read,
  );
  const ops = await stack.run(
    ["access", "people", "unsuspend", "missing", "--json"],
    read,
  );
  expect(ops.document).toMatchObject({
    refusals: [{ code: "access.scope_required" }],
  });
  const viewer = await stack.deviceIdentity("viewer");
  await approveLogin(
    stack,
    "viewer",
    ["login", "--scopes", "access:write", "--json"],
    viewer,
  );
  const denied = await stack.run(
    ["access", "assignments", "list", "--json"],
    viewer,
  );
  expect(denied.exitCode).toBe(1);
  expect(denied.document).not.toHaveProperty("data");
});

it("stages local bootstrap once and recovers only initialized state without removing anchors", async () => {
  stack = await startCliStack({ access: true });
  const operator = await localAccessIdentity(stack);
  const recovery = [
    "access",
    "recover-admin",
    "--email",
    "recover@example.com",
    "--provider",
    "dev",
    "--reason",
    "Authorized recovery",
    "--json",
  ];
  expect((await stack.run(recovery, operator)).document).toMatchObject({
    ok: false,
    refusals: [{ code: "access.recovery_local_only" }],
  });
  const bootstrap = [
    "access",
    "bootstrap",
    "--email",
    "first@example.com",
    "--provider",
    "dev",
    "--json",
  ];
  const starts = await Promise.all([
    stack.run(bootstrap, operator),
    stack.run(bootstrap, operator),
  ]);
  expect(starts.map((result) => result.exitCode).sort()).toEqual([0, 1]);
  const staged = starts.find((result) => result.exitCode === 0);
  expect(staged?.document).toMatchObject({
    applied: true,
    affected_count: 1,
    state: "pending",
  });
  const source = operator.environment.MIGRATOR_DATABASE_URL;
  if (!source) throw new Error("Local test fixture has no connection");
  const databaseUrl = new URL(superuserUrl());
  databaseUrl.pathname = new URL(source).pathname;
  const database = new pg.Client({ connectionString: databaseUrl.href });
  await database.connect();
  try {
    await database.query("set role access_owner");
    await database.query(
      "update access_assignment set created_at=now()-interval '8 days',expires_at=now()-interval '1 day' where state='pending' and claim_kind='local'",
    );
  } finally {
    await database.end();
  }
  const replacement = await stack.run(bootstrap, operator);
  expect(replacement.document).toMatchObject({
    applied: true,
    affected_count: 2,
  });
  const admin = await stack.deviceIdentity("admin");
  const before = await stack.run(
    ["access", "assignments", "list", "--json"],
    admin,
  );
  expect((await stack.run(bootstrap, operator)).exitCode).toBe(1);
  const recovered = await stack.run(recovery, operator);
  expect(recovered.exitCode).toBe(0);
  expect(recovered.document).toMatchObject({
    applied: true,
    affected_count: 1,
    state: "pending",
  });
  const after = await stack.run(
    ["access", "assignments", "list", "--json"],
    admin,
  );
  const assignments = z.object({
    assignments: z.array(
      z.object({
        id: z.string(),
        state: z.string(),
        roles: z.array(z.string()),
      }),
    ),
  });
  const previous = assignments.parse(before.document?.data).assignments;
  const current = assignments.parse(after.document?.data).assignments;
  expect(current.length).toBe(previous.length + 1);
  expect(current).toEqual(expect.arrayContaining(previous));
  expect(
    current.filter(
      (row) => row.state === "active" && row.roles.includes("admin"),
    ),
  ).toHaveLength(1);
});

it("refuses CLI self suspension and suspension of the last other direct admin without a ban", async () => {
  const current = await startCliStack({ access: true });
  stack = current;
  const admin = await current.deviceIdentity("admin");
  const login = ["login", "--scopes", "access:write", "--json"];
  expect((await approveLogin(current, "admin", login, admin)).exitCode).toBe(0);
  const signedInEmail = async (identity: CliIdentity) => {
    const stored = z
      .object({
        logins: z.record(z.string(), z.object({ access_token: z.string() })),
      })
      .parse(await credentialState(identity));
    const token = stored.logins[current.baseUrl]?.access_token;
    if (token === undefined)
      throw new Error("Fixture identity has no read login");
    const { sub } = z.object({ sub: z.string() }).parse(decodeJwt(token));
    const person = await opsTestQuery(
      current,
      'select email from "user" where id=$1',
      [sub],
    );
    return z.object({ email: z.string() }).parse(person.rows[0]).email;
  };
  const people = await opsTestQuery(
    current,
    'select id,email from "user" where email=$1',
    [await signedInEmail(admin)],
  );
  const actor = z
    .object({ id: z.string(), email: z.string() })
    .parse(people.rows[0]);
  const refuse = async (id: string, code: string) => {
    const reply = await current.run(
      ["access", "people", "suspend", id, "--reason", "Guard test", "--json"],
      admin,
    );
    expect(reply.exitCode).toBe(1);
    expect(reply.document).toMatchObject({ ok: false, refusals: [{ code }] });
    const persisted = await opsTestQuery(
      current,
      'select banned,ban_reason from "user" where id=$1',
      [id],
    );
    expect(persisted.rows).toEqual([{ banned: false, ban_reason: null }]);
  };
  const otherAdmin = await current.deviceIdentity("admin");
  await refuse(actor.id, "access.self_suspend");
  await opsTestQuery(
    current,
    "insert into access_assignment(domain,provider,roles,created_by) values($1,'dev','{admin}','fixture domain admin')",
    [actor.email.split("@")[1]],
  );
  await opsTestQuery(
    current,
    'update "user" set domain_verified=true where id=$1',
    [actor.id],
  );
  await opsTestQuery(
    current,
    "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
    [actor.id],
  );
  const others = await opsTestQuery(
    current,
    'select id from "user" where email=$1',
    [await signedInEmail(otherAdmin)],
  );
  const other = z.object({ id: z.string() }).parse(others.rows[0]);
  await refuse(other.id, "access.last_admin");
});

it("issues a one-time set-password link only with access:write, to an invited address, and keeps the token out of the audit", async () => {
  stack = await startCliStack({ access: true, password: true });
  const admin = await stack.deviceIdentity("admin");
  const issue = (email: string, ...flags: string[]) =>
    stack?.run(["access", "password-link", email, ...flags, "--json"], admin);
  const read = await issue("pat@example.com");
  expect(read?.exitCode).toBe(1);
  expect(read?.document).toMatchObject({
    ok: false,
    refusals: [{ code: "access.scope_required" }],
  });
  // A preview sends nothing and needs no grant.
  const preview = await issue("pat@example.com", "--dry-run");
  expect(preview?.exitCode).toBe(0);
  expect(preview?.document).toMatchObject({ ok: true, dry_run: true });
  expect(JSON.stringify(preview?.document)).not.toContain("token=");
  await approveLogin(
    stack,
    "admin",
    ["login", "--scopes", "access:write", "--json"],
    admin,
  );
  expect((await issue("pat@example.com"))?.document).toMatchObject({
    ok: false,
    refusals: [{ code: "access.password_no_assignment" }],
  });
  const invited = await stack.run(
    [
      "access",
      "invitations",
      "create",
      "--email",
      "pat@example.com",
      "--provider",
      "password",
      "--role",
      "viewer",
      "--json",
    ],
    admin,
  );
  expect(invited.exitCode).toBe(0);
  const result = z.object({
    email: z.literal("pat@example.com"),
    link: z.string(),
    expires_at: z.string(),
    revoked_links: z.number(),
    email_sent: z.literal(false),
    delivery: z.literal("manual"),
  });
  const first = await issue("pat@example.com");
  expect(first?.exitCode).toBe(0);
  const issued = result.parse(first?.document?.data);
  const link = new URL(issued.link);
  expect(link.pathname).toBe("/set-password");
  const token = link.searchParams.get("token") ?? "";
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const lifetime = Date.parse(issued.expires_at) - Date.now();
  expect(lifetime).toBeGreaterThan(23 * 3_600_000);
  expect(lifetime).toBeLessThanOrEqual(24 * 3_600_000);
  expect(issued.revoked_links).toBe(0);
  const shown = await fetch(issued.link);
  expect(shown.status).toBe(200);
  expect(await shown.text()).toContain("pat@example.com");
  // A second link revokes the first.
  const second = result.parse((await issue("pat@example.com"))?.document?.data);
  expect(second.revoked_links).toBe(1);
  expect((await fetch(issued.link)).status).toBe(410);
  expect((await fetch(second.link)).status).toBe(200);
  const audit = (await stack.auditRows()).filter(
    (row) => row.action === "password_link_issue",
  );
  expect(audit).toHaveLength(2);
  expect(audit[0]).toMatchObject({
    decision: "allow",
    resource_id: "pat@example.com",
  });
  const secondToken = new URL(second.link).searchParams.get("token") ?? "";
  for (const row of audit)
    for (const secret of [token, secondToken])
      expect(JSON.stringify(row)).not.toContain(secret);

  const viewer = await stack.deviceIdentity("viewer");
  await approveLogin(
    stack,
    "viewer",
    ["login", "--scopes", "access:write", "--json"],
    viewer,
  );
  const denied = await stack.run(
    ["access", "password-link", "pat@example.com", "--json"],
    viewer,
  );
  expect(denied.exitCode).toBe(1);
  expect(denied.document).not.toHaveProperty("data");
  expect(denied.stdout).not.toContain("token=");
});

it("refuses a set-password link while stack.yml leaves password out", async () => {
  stack = await startCliStack({ access: true });
  const admin = await stack.deviceIdentity("admin");
  await approveLogin(
    stack,
    "admin",
    ["login", "--scopes", "access:write", "--json"],
    admin,
  );
  const refused = await stack.run(
    ["access", "password-link", "pat@example.com", "--json"],
    admin,
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.document).toMatchObject({
    ok: false,
    refusals: [{ code: "access.password_sign_in_off" }],
  });
});

it("pauses and resumes an app only with access:write, and lists what is paused", async () => {
  stack = await startCliStack({ access: true });
  const admin = await stack.deviceIdentity("admin");
  const mb = (...args: string[]) =>
    stack?.run(["access", ...args, "--json"], admin);
  const refusedAs = async (code: string, ...args: string[]) => {
    const answer = await mb(...args);
    expect(answer?.exitCode).toBe(1);
    expect(answer?.document).toMatchObject({ ok: false, refusals: [{ code }] });
  };
  await refusedAs("access.scope_required", "pause", "app", "purchasing");
  await approveLogin(
    stack,
    "admin",
    ["login", "--scopes", "access:write", "--json"],
    admin,
  );
  await refusedAs("access.pause_not_found", "pause", "app", "absent");
  const paused = { name: "purchasing", label: "Purchasing" };
  for (const command of ["pause", "resume"]) {
    const done = await mb(
      command,
      "app",
      "purchasing",
      ...(command === "pause" ? ["--reason", "Looking into it"] : []),
    );
    expect(done?.exitCode).toBe(0);
    const now =
      command === "pause"
        ? {
            by: { email: expect.any(String) as string },
            at: expect.any(String) as string,
            reason: "Looking into it",
          }
        : null;
    expect(done?.document).toMatchObject({ data: { ...paused, paused: now } });
    expect((await mb("pauses"))?.document).toMatchObject({
      data: { apps: [{ ...paused, paused: now }], connections: [] },
    });
  }
  const changes = (await stack.auditRows()).filter((row) =>
    ["access_pause", "access_resume"].includes(String(row.action)),
  );
  expect(changes).toMatchObject([
    { action: "access_pause", resource_id: "app/purchasing", via: "cli" },
    { action: "access_resume", resource_id: "app/purchasing", via: "cli" },
  ]);
});

/** The superuser's address of the CLI stack's own database. */
function operatorDatabase(operator: { environment: Record<string, string> }) {
  const source = operator.environment.MIGRATOR_DATABASE_URL;
  if (!source) throw new Error("Local test fixture has no connection");
  const url = new URL(superuserUrl());
  url.pathname = new URL(source).pathname;
  return url.href;
}

it("stages a password admin locally with a one-time link that sets the password and admits them", async () => {
  stack = await startCliStack({ access: true, password: true });
  const operator = await localAccessIdentity(stack, { password: true });
  operator.environment = {
    ...operator.environment,
    PUBLIC_BASE_URL: stack.baseUrl,
  };
  const claimOf = z.object({
    state: z.literal("pending"),
    set_password_path: z.string(),
    set_password_link: z.string(),
    set_password_expires_in_hours: z.literal(24),
  });
  const local = async (
    args: string[],
    environment: Record<string, string> = {},
  ) => {
    const ran = await stack?.run([...args, "--json"], {
      ...operator,
      environment: { ...operator.environment, ...environment },
    });
    expect(ran?.exitCode, ran?.stdout).toBe(0);
    return ran?.document;
  };
  const bootstrap = [
    "access",
    "bootstrap",
    "--email",
    "first@example.com",
    "--provider",
    "password",
  ];
  const staged = await local(bootstrap);
  const claim = claimOf.parse(staged);
  expect(claim.set_password_link).toBe(
    new URL(claim.set_password_path, stack.baseUrl).href,
  );
  const shown = await fetch(claim.set_password_link);
  expect(shown.status).toBe(200);
  const page = await shown.text();
  expect(page).toContain("first@example.com");

  // A lost link is replaced while the claim is pending: a second run and the
  // dev launch's --if-needed each issue a fresh link and revoke the last,
  // and the claim itself stays as it was.
  const again = await local(bootstrap);
  expect(again).toMatchObject({ affected_count: 0, changes: [] });
  const second = claimOf.parse(again);
  expect((await fetch(claim.set_password_link)).status).toBe(410);
  expect((await fetch(second.set_password_link)).status).toBe(200);
  const kept = claimOf.parse(
    await local([...bootstrap, "--if-needed"], {
      NODE_ENV: "test",
      ALLOW_DEV_SIGN_IN: "1",
    }),
  );
  expect((await fetch(second.set_password_link)).status).toBe(410);
  const link = kept.set_password_link;
  expect((await fetch(link)).status).toBe(200);
  const assignments = new pg.Pool({
    connectionString: operatorDatabase(operator),
  });
  try {
    const claims = await assignments.query(
      "select 1 from access_assignment where email = 'first@example.com'",
    );
    expect(claims.rows).toHaveLength(1);
  } finally {
    await assignments.end();
  }

  const token = new URL(link).searchParams.get("token");
  const password = "acme-first-admin-correct-lamp";
  const set = await fetch(new URL("/set-password", stack.baseUrl), {
    method: "POST",
    redirect: "manual",
    headers: {
      origin: new URL(stack.baseUrl).origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      token: token ?? "",
      password,
      confirm: password,
    }).toString(),
  });
  expect(set.status).toBe(303);
  const signedIn = await fetch(new URL("/sign-in", stack.baseUrl), {
    method: "POST",
    redirect: "manual",
    headers: {
      origin: new URL(stack.baseUrl).origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      email: "first@example.com",
      password,
    }).toString(),
  });
  expect(signedIn.status).toBe(303);
  expect(signedIn.headers.getSetCookie().join(";")).toContain("session_token");
  // The link worked once.
  expect((await fetch(link)).status).toBe(410);

  // Recovery's pending claim takes a fresh link the same way.
  const recovery = [
    "access",
    "recover-admin",
    "--email",
    "second@example.com",
    "--provider",
    "password",
    "--reason",
    "Lost the first admin's password",
  ];
  const recovered = claimOf.parse(await local(recovery));
  const replaced = await local(recovery);
  expect(replaced).toMatchObject({ affected_count: 0, changes: [] });
  expect((await fetch(recovered.set_password_link)).status).toBe(410);
  expect((await fetch(claimOf.parse(replaced).set_password_link)).status).toBe(
    200,
  );
});

it("refuses a local password claim while stack.yml leaves password out", async () => {
  stack = await startCliStack({ access: true, password: true });
  const operator = await localAccessIdentity(stack);
  const refused = await stack.run(
    [
      "access",
      "bootstrap",
      "--email",
      "first@example.com",
      "--provider",
      "password",
      "--json",
    ],
    operator,
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.document).toMatchObject({
    ok: false,
    refusals: [
      { code: "access.password_sign_in_off", field: "sign_in.providers" },
    ],
  });
  expect(refused.stdout).not.toContain("token=");
  const database = new pg.Pool({
    connectionString: operatorDatabase(operator),
  });
  try {
    const claims = await database.query(
      "select 1 from access_assignment where email = 'first@example.com'",
    );
    expect(claims.rows).toEqual([]);
  } finally {
    await database.end();
  }
});

it.each(["bootstrap", "recover-admin"])(
  "refuses a local password claim by %s for an address that signs in another way",
  async (command) => {
    stack = await startCliStack({ access: true, password: true });
    const operator = await localAccessIdentity(stack, { password: true });
    const database = new pg.Pool({
      connectionString: operatorDatabase(operator),
    });
    try {
      await database.query(
        `insert into "user"(id,name,email,provider,email_verified_at_sign_in)
         values('acme-google-user','Acme admin','acme@example.com','google',true)`,
      );
      // Recovery needs an initialized deployment.
      if (command === "recover-admin") {
        await database.query(
          `insert into "user"(id,name,email,provider,email_verified_at_sign_in)
           values('acme-admin','Acme root','root@example.com','dev',true)`,
        );
        await database.query(
          `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
           values('root@example.com','dev','{admin}','test','acme-admin',now())`,
        );
        await database.query("update access_state set initialized=true");
      }
      const refused = await stack.run(
        [
          "access",
          command,
          "--email",
          "acme@example.com",
          "--provider",
          "password",
          ...(command === "recover-admin"
            ? ["--reason", "Moved the deployment to passwords"]
            : []),
          "--json",
        ],
        operator,
      );
      expect(refused.exitCode).toBe(1);
      expect(refused.document).toMatchObject({
        ok: false,
        refusals: [{ code: "access.password_other_provider", field: "email" }],
      });
      expect(refused.stdout).not.toContain("token=");
      const claims = await database.query(
        "select 1 from access_assignment where email = 'acme@example.com'",
      );
      expect(claims.rows).toEqual([]);
    } finally {
      await database.end();
    }
  },
);
