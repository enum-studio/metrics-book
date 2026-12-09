import { datasetAttributes } from "../../test/project-catalog.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "./authorize.js";
import { createAuth } from "../auth/auth.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { logger } from "../../test/log-sink.js";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import pg from "pg";
import { createCliDatabase } from "../../test/database.js";
import { loadDatabaseProjectAccess } from "./project-access.js";
import {
  databaseAccessEnabled,
  databaseRolesForUser,
} from "./database-access.js";

const auditWithAccess = createAuditLog;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function project() {
  const root = mkdtempSync(join(tmpdir(), "database-project-"));
  roots.push(root);
  mkdirSync(join(root, "access"));
  writeFileSync(join(root, "access/service_accounts.yml"), "[]");
  return root;
}
it("loads database-only projects without an assignment file and refuses any leftover before parsing", () => {
  const root = project();
  expect(loadDatabaseProjectAccess(root)).toMatchObject({
    peopleSource: "database",
    assignments: [],
  });
  expect(Object.isFrozen(loadDatabaseProjectAccess(root))).toBe(true);
  for (const text of [
    "[]",
    "- email: canary@example.com\n  roles: [admin]",
    "!!invalid [",
  ]) {
    writeFileSync(join(root, "access/assignments.yml"), text);
    expect(() => loadDatabaseProjectAccess(root)).toThrow(
      "project.assignments_retired: access/assignments.yml: Delete access/assignments.yml and use mb access to manage people's access.",
    );
  }
});
it("refuses a dangling retired-file symlink without reading its target", () => {
  const root = project();
  symlinkSync(join(root, "missing"), join(root, "access/assignments.yml"));
  expect(() => loadDatabaseProjectAccess(root)).toThrow(
    "project.assignments_retired",
  );
});
it("never reopens file admission on an empty uninitialized database", async () => {
  const isolated = await createCliDatabase();
  const pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  try {
    const access = loadDatabaseProjectAccess(project());
    expect(await databaseAccessEnabled(pool, access)).toBe(true);
    expect(
      await databaseRolesForUser(pool, {
        email: "canary@example.com",
        provider: "dev",
        emailVerifiedAtSignIn: true,
        domainVerified: false,
        groups: [],
        banned: false,
      }),
    ).toBeNull();
  } finally {
    await pool.end();
    await isolated.close();
  }
});

it("never enables file admission for unmarked access on an uninitialized database", async () => {
  const isolated = await createCliDatabase();
  const pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  try {
    expect(
      await databaseAccessEnabled(pool, {
        assignments: [{ email: "canary@example.com", roles: ["admin"] }],
        serviceAccounts: new Map(),
        apps: new Map(),
      }),
    ).toBe(true);
  } finally {
    await pool.end();
    await isolated.close();
  }
});

it("keeps first sign-in closed until a local claim is proved and atomically accepted", async () => {
  const isolated = await createCliDatabase();
  const pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  const createAuditLog = (audit: pg.Pool) => auditWithAccess(audit, pool);
  try {
    const auth = createAuth({
      authorizer: createAuthorizer(cerbosUrl()),
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      baseUrl: new URL("http://localhost:3000"),
      secret: "database-admission-synthetic-secret-only",
      devSignIn: true,
      trustedProxies: [],
      logger,
      access: loadDatabaseProjectAccess(project()),
      providers: {},
      audit: createAuditLog(auditPool),
    });
    const app = createApp({ pool, auth, logger, gitSha: "test" });
    const signIn = () =>
      app.request("http://localhost:3000/api/auth/dev/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "first@example.com" }),
      });
    expect((await signIn()).status).toBe(403);
    expect(
      (await owner.query('select count(*)::int as count from "user"')).rows,
    ).toEqual([{ count: 0 }]);
    await owner.query("select access_local_claim($1,$2,$3,$4)", [
      "first@example.com",
      "dev",
      "local operator",
      "bootstrap",
    ]);
    expect((await signIn()).status).toBe(200);
    expect(
      (
        await owner.query(
          "select state,roles,accepted_user_id is not null as accepted from access_assignment",
        )
      ).rows,
    ).toEqual([{ state: "active", roles: ["admin"], accepted: true }]);
    expect(
      (await owner.query("select initialized from access_state where id")).rows,
    ).toEqual([{ initialized: true }]);
    expect(
      (
        await owner.query(
          "select count(*)::int as count from audit_event where action='access_accept'",
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
  } finally {
    await Promise.all([pool.end(), auditPool.end(), owner.end()]);
    await isolated.close();
  }
});

it("previews live pending invitations without treating an address as identity proof", async () => {
  const isolated = await createCliDatabase();
  const owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  const pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  try {
    await owner.query(
      "insert into access_assignment(email,provider,roles,state,expires_at,created_by) values($1,'dev',array['viewer'],'pending',now()+interval '1 day','fixture')",
      ["kate@example.com"],
    );
    for (const [address, outcome] of [
      ["kate@example.com", "conditional"],
      ["Kate@example.com", "no_match"],
    ]) {
      const preview = (
        await pool.query<{ preview: { rules: { outcome: string }[] } }>(
          "select access_preview($1) as preview",
          [address],
        )
      ).rows[0]?.preview;
      expect(preview?.rules.map((rule) => rule.outcome)).toEqual([outcome]);
    }
    expect(
      await databaseRolesForUser(pool, {
        email: "kate@example.com",
        provider: "dev",
        emailVerifiedAtSignIn: true,
        domainVerified: false,
        groups: [],
        banned: false,
      }),
    ).toBeNull();
  } finally {
    await Promise.all([pool.end(), owner.end()]);
    await isolated.close();
  }
});

it("gives the database-valid unprivileged fixture no data, ops or access authority", async () => {
  const isolated = await createCliDatabase();
  const owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  const pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  try {
    await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
      values('unprivileged','Fixture','unprivileged@example.com','dev',true,now())`);
    await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
      values('unprivileged@example.com','dev',array['no_permissions'],'fixture','unprivileged',now())`);
    const grant = await databaseRolesForUser(pool, {
      email: "unprivileged@example.com",
      provider: "dev",
      emailVerifiedAtSignIn: true,
      domainVerified: false,
      groups: [],
      banned: false,
    });
    if (grant === null) throw new Error("Missing fixture grant");
    expect(grant.roles).toEqual(["no_permissions"]);
    expect(
      await createAuthorizer(cerbosUrl()).authorize(
        {
          kind: "person",
          id: "unprivileged",
          via: "browser",
          client_id: null,
          ...grant,
        },
        { dataset: ["query"], ops: ["read"], admin: ["manage_access"] },
        [
          {
            kind: "dataset",
            id: "sales",
            attr: datasetAttributes(["domain:sales"]),
          },
          { kind: "ops", id: "stack", attr: {} },
          { kind: "admin", id: "access", attr: {} },
        ],
      ),
    ).toEqual([false, false, false]);
  } finally {
    await Promise.all([pool.end(), owner.end()]);
    await isolated.close();
  }
});
