import { createMetricOwners } from "./metric-owners.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAdminActions } from "./admin-action.js";
import { createAdminPeople, heldRoles } from "./admin-people.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let people: ReturnType<typeof createAdminPeople>;
/** The same service where a tag's readers cannot be decided. */
let undecided: ReturnType<typeof createAdminPeople>;
/** The same service where a project's policy grants a tag by an attribute. */
let byAttribute: ReturnType<typeof createAdminPeople>;
const admin: Principal = {
  kind: "person",
  id: "admin",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
};

const token = (id: string) => ({
  kind: "oauth" as const,
  id,
  sessionId: "session",
  issuedAt: Date.now(),
  expiresAt: Date.now() + 600_000,
});

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  auditPool = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
    ('admin','Admin','admin@example.com','dev',true),
    ('person','Person','person@example.com','dev',true)`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin}','test','admin',now()),
    ('person@example.com','dev','{viewer}','test','person',now())`);
  await owner.query(`insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision)
    values ('person','person@example.com','browser',gen_random_uuid(),'sign_in','person','sign_in','allow'),
    ('person','missing@example.com','browser',gen_random_uuid(),'sign_in','person','sign_in','deny')`);
  const audit = createAuditLog(auditPool, pool);
  const account = (name: string, roles: string[]) => ({
    name,
    owner: "admin@example.com",
    purpose: "Test.",
    roles,
    attributes: {},
  });
  const cerbos = createAuthorizer(cerbosUrl());
  const deps: Parameters<typeof createAdminPeople>[0] = {
    authorizer: cerbos,
    metricOwners: createMetricOwners({
      pool,
      logger,
      authorizer: createAuthorizer(cerbosUrl()),
      baseUrl: new URL("http://localhost:3000"),
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    }),
    pool,
    access: {
      assignments: [],
      serviceAccounts: new Map(
        [account("crm", ["pii_reader"]), account("dashboard", ["viewer"])].map(
          (each) => [each.name, each],
        ),
      ) as never,
      apps: new Map(),
    },
    logger,
    audit,
    act: createAdminActions({
      baseUrl: new URL("http://localhost:3000"),
      authorizer: createAuthorizer(cerbosUrl()),
      audit,
    }),
  };
  people = createAdminPeople(deps);
  undecided = createAdminPeople({
    ...deps,
    authorizer: {
      hasAdminPermission: cerbos.hasAdminPermission,
      authorize: () => Promise.reject(new Error("cerbos unreachable")),
    },
  });
  byAttribute = createAdminPeople({
    ...deps,
    authorizer: {
      hasAdminPermission: cerbos.hasAdminPermission,
      // Stands in for a policy rule on the person's department.
      authorize: (principal, action, resources, options) =>
        cerbos.authorize(
          {
            ...principal,
            roles: principal.attributes.department?.includes("hr")
              ? ["admin"]
              : ["viewer"],
          },
          action,
          resources,
          options,
        ),
    },
  });
});

afterAll(async () => {
  await Promise.all([pool.end(), owner.end(), auditPool.end()]);
  await isolated.close();
});

it("returns current database admission after suspension, unsuspension and rule revocation without changing sign-in history", async () => {
  const read = async () => {
    const page = await people.people(admin, randomUUID(), {});
    return page.people.find((person) => person.id === "person");
  };
  expect(await read()).toMatchObject({
    access_now: "allow",
    decision: "allow",
    roles: ["viewer"],
  });
  await owner.query(
    `update "user" set banned=true,ban_reason='Test suspension' where id=$1`,
    ["person"],
  );
  expect(await read()).toMatchObject({ access_now: "deny", decision: "allow" });
  await owner.query(
    'update "user" set banned=false,ban_reason=null where id=$1',
    ["person"],
  );
  expect(await read()).toMatchObject({
    access_now: "allow",
    decision: "allow",
  });
  await owner.query(
    "update access_assignment set state='revoked', revoked_at=now() where accepted_user_id=$1",
    ["person"],
  );
  expect(await read()).toMatchObject({
    access_now: "deny",
    decision: "allow",
    roles: [],
  });
});

it("returns null for an audit-only person and refuses a non-admin before listing", async () => {
  const page = await people.people(admin, randomUUID(), {});
  expect(
    page.people.find((person) => person.email === "missing@example.com"),
  ).toMatchObject({
    id: null,
    access_now: null,
    decision: "deny",
  });
  await expect(
    people.people({ ...admin, roles: ["viewer"] }, randomUUID(), {}),
  ).rejects.toMatchObject({
    status: 403,
    code: "forbidden",
  });
});

it("lists who sees a policy tag's real values by Cerbos's decision on each grant, for an admin alone", async () => {
  await owner.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'Identifies a person.',
             '{"name":"pii","description":"Identifies a person.","applies_when":"At the source.","examples":["email"],"mask":"sha256","aggregates":"count_only"}')`,
  );
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in,banned,ban_reason) values
    ('reader','Reader','reader@example.com','dev',true,false,null),
    ('looker','Looker','looker@example.com','dev',true,false,null),
    ('former','Former','former@example.com','dev',true,false,null),
    ('suspended','Suspended','suspended@example.com','dev',true,true,'Test suspension')`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at,state,revoked_at) values
    ('reader@example.com','dev','{pii_reader,viewer}','test','reader',now(),'active',null),
    ('looker@example.com','dev','{viewer}','test','looker',now(),'active',null),
    ('former@example.com','dev','{pii_reader}','test','former',now(),'revoked',now()),
    ('suspended@example.com','dev','{pii_reader}','test','suspended',now(),'active',null)`);
  const found = await people.policyTagPeople(admin, randomUUID(), "pii");
  expect(found).toEqual({
    people: [
      expect.objectContaining({ email: "admin@example.com", roles: ["admin"] }),
      {
        id: "reader",
        email: "reader@example.com",
        title: null,
        roles: ["pii_reader", "viewer"],
      },
    ],
    service_accounts: [
      { name: "crm", owner: "admin@example.com", roles: ["pii_reader"] },
    ],
    truncated: false,
  });
  // The audit says which tag's readers were listed.
  const { rows } = await owner.query<{ reason: string | null }>(
    "select reason from audit_event where action = 'list_policy_tag_people' order by at, id",
  );
  expect(rows.map(({ reason }) => reason)).toContain("policy_tag:pii");
  // A grant by an attribute of the account counts, for the one who has it.
  await owner.query(
    `update access_assignment set attributes = '{"department":["hr"]}' where accepted_user_id = 'looker'`,
  );
  const granted = await byAttribute.policyTagPeople(admin, randomUUID(), "pii");
  expect(granted.people.map(({ id }) => id)).toEqual(["looker"]);
  expect(granted.service_accounts).toEqual([]);
  // A grant that cannot be decided refuses the whole list.
  await expect(
    undecided.policyTagPeople(admin, randomUUID(), "pii"),
  ).rejects.toThrow();
  for (const refused of [
    { ...admin, roles: ["viewer"] },
    { ...admin, roles: ["pii_reader"] },
    { ...admin, kind: "service_account" as const, via: "api" as const },
    { ...admin, kind: "anonymous" as const, id: "anonymous" },
    // A token's caller carries its connection (authenticate.ts): a connector's
    // and a declared app's are refused, whatever roles the person holds.
    {
      ...admin,
      via: "mcp" as const,
      client_id: "connector",
      connection: token("connector"),
    },
    {
      ...admin,
      via: "api" as const,
      client_id: "app:orders",
      connection: token("app:orders"),
    },
  ])
    await expect(
      people.policyTagPeople(refused, randomUUID(), "pii"),
    ).rejects.toMatchObject({ status: 403 });
  for (const tag of ["no_such_tag", "Not A Tag"])
    await expect(
      people.policyTagPeople(admin, randomUUID(), tag),
    ).rejects.toMatchObject({ status: 404, code: "policy_tag_not_found" });
});

it("counts the role of an accepted invitation after its date, and none of a revoked or open one", async () => {
  await owner.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
      ('invited','Invited','invited@example.com','dev',true)`,
  );
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,state,accepted_user_id,accepted_at,revoked_at,created_at,expires_at) values
    ('invited@example.com','dev','{held_past_date}','test','active','invited',now() - interval '2 days',null,now() - interval '3 days',now() - interval '1 day'),
    ('gone@example.com','dev','{held_before}','test','revoked',null,null,now(),now(),null),
    ('asked@example.com','dev','{not_held_yet}','test','pending',null,null,null,now(),now() + interval '1 day')`);
  const held = await heldRoles(pool, {
    serviceAccounts: new Map([["crm", { roles: ["account_role"] }]]) as never,
  })();
  expect(held).toEqual(
    expect.arrayContaining(["held_past_date", "account_role"]),
  );
  expect(held).not.toContain("held_before");
  expect(held).not.toContain("not_held_yet");
});
