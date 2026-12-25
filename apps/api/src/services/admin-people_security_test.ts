import { createMetricOwners } from "./metric-owners.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
} from "../access/authorize.js";
import { assignedTexts, type Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAdminActions } from "./admin-action.js";
import { createAdminPeople, heldRoles } from "./admin-people.js";
import {
  noAccessRoles,
  noAssistantRights,
} from "../../test/no-access-roles.js";
import { noActionRights } from "../../test/no-action-rights.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let people: ReturnType<typeof createAdminPeople>;
const accessRoles = vi.fn(noAccessRoles.list);
const heldRights = vi.fn(noAccessRoles.held);
/** The people service, with `authorizer` deciding in place of Cerbos. */
let peopleWith: (
  authorizer: Authorizer,
  more?: Partial<Parameters<typeof createAdminPeople>[0]>,
) => ReturnType<typeof createAdminPeople>;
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
    accessRoles: { list: accessRoles, held: heldRights },
    assistantRights: noAssistantRights,
    actionRights: noActionRights,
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
  peopleWith = (authorizer, more) =>
    createAdminPeople({
      ...deps,
      ...more,
      act: createAdminActions({
        baseUrl: new URL("http://localhost:3000"),
        authorizer,
        audit,
      }),
    });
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
            roles: assignedTexts(principal.attributes, "department").includes(
              "hr",
            )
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

it("shows an admin what one person holds now, and nobody else", async () => {
  heldRights.mockClear();
  const requestId = randomUUID();
  const found = await people.personAccess(admin, requestId, "person");
  expect(found).toMatchObject({
    id: "person",
    email: "person@example.com",
    suspended: false,
    attributes: {},
    assignments: [
      expect.objectContaining({ email: "person@example.com", revision: "1" }),
    ],
  });
  // Cerbos is asked about what access_person gives the next request.
  expect(heldRights).toHaveBeenCalledExactlyOnceWith({
    id: "person",
    roles: ["viewer"],
    attributes: {},
  });
  const { rows } = await owner.query(
    "select action, decision, status, reason from audit_event where request_id = $1 order by id",
    [requestId],
  );
  expect(rows).toHaveLength(2);
  for (const each of rows)
    expect(each).toMatchObject({
      action: "get_person_access",
      decision: "allow",
    });
  expect(rows).toContainEqual(
    expect.objectContaining({ reason: "person:person" }),
  );
  await people.personAccess(through("mb-cli"), randomUUID(), "person");
  heldRights.mockClear();
  for (const refused of [
    { ...admin, roles: ["viewer", "ops_reader"] },
    // Not even the person's own.
    { ...admin, id: "person", roles: ["viewer"] },
    { ...admin, kind: "service_account" as const, via: "api" as const },
    { ...admin, kind: "anonymous" as const, id: "anonymous" },
    through("another-client"),
  ])
    await expect(
      people.personAccess(refused, randomUUID(), "person"),
    ).rejects.toMatchObject({ status: 403 });
  for (const id of ["no_such_person", "person@example.com", "x\u0000y"])
    await expect(
      people.personAccess(admin, randomUUID(), id),
    ).rejects.toMatchObject({
      status: 404,
      code: "access.target_unavailable",
    });
  expect(heldRights).not.toHaveBeenCalled();
  // A full line asks again later, and never shows a person without rights.
  heldRights.mockReturnValueOnce(null);
  await expect(
    people.personAccess(admin, randomUUID(), "person"),
  ).rejects.toMatchObject({ status: 429, code: "rate_limited" });
  heldRights.mockRejectedValueOnce(new Error("Cerbos is down"));
  await expect(
    people.personAccess(admin, randomUUID(), "person"),
  ).rejects.toMatchObject({ status: 503 });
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

const auditOf = async (requestId: string) =>
  (
    await owner.query<ReturnType<typeof row>>(
      "select principal_id,action,resource_id,decision,status from audit_event where request_id=$1 order by id",
      [requestId],
    )
  ).rows;
const row = (decision: string, status: string, id = "admin") => ({
  principal_id: id,
  action: "list_access_roles",
  resource_id: "list_access_roles",
  decision,
  status,
});
/** A person signed in through a client's token that reads. */
const through = (client_id: string): Principal => ({
  ...admin,
  via: client_id === "mb-cli" ? "api" : "mcp",
  client_id,
  scopes: ["metrics:read"],
  connection: {
    kind: "oauth",
    id: client_id,
    sessionId: null,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
  },
});

it("lists the roles for an admin in the browser or mb, on the read_access decision, and audits it", async () => {
  for (const principal of [admin, through("mb-cli")]) {
    const requestId = randomUUID();
    await people.accessRoles(principal, requestId);
    expect(await auditOf(requestId)).toEqual([
      row("allow", "decided"),
      row("allow", "ok"),
    ]);
  }
  const asked: Parameters<Authorizer["authorize"]>[1][] = [];
  await peopleWith({
    ...createAuthorizer(cerbosUrl()),
    authorize: (_principal, action, resources) => {
      asked.push(action);
      return Promise.resolve(resources.map(() => true));
    },
  }).accessRoles(admin, randomUUID());
  expect(asked).toEqual(["read_access"]);
});

it("refuses the roles to anyone else before they are read, and audits the refusal", async () => {
  const callers: Principal[] = [
    { ...admin, roles: ["viewer", "ops_reader"] },
    { ...admin, kind: "service_account", id: "robot" },
    through("another-client"),
  ];
  accessRoles.mockClear();
  for (const caller of callers) {
    const requestId = randomUUID();
    await expect(people.accessRoles(caller, requestId)).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    expect(await auditOf(requestId)).toEqual([
      row("deny", "forbidden", caller.id),
    ]);
  }
  expect(accessRoles).not.toHaveBeenCalled();
});

it("answers 503 and audits it when the decision or the roles cannot be read", async () => {
  const down = peopleWith({
    ...createAuthorizer(cerbosUrl()),
    authorize: () => Promise.reject(new Error("Cerbos is down")),
  });
  const unanswered = randomUUID();
  await expect(down.accessRoles(admin, unanswered)).rejects.toMatchObject({
    status: 503,
  });
  expect(await auditOf(unanswered)).toEqual([row("deny", "unavailable")]);
  accessRoles.mockRejectedValueOnce(new Error("Postgres is down"));
  const unread = randomUUID();
  await expect(people.accessRoles(admin, unread)).rejects.toMatchObject({
    status: 503,
  });
  expect(await auditOf(unread)).toEqual([
    row("allow", "decided"),
    row("allow", "error"),
  ]);
});

it("answers one person's roles at most 20 times a minute, whatever others ask", async () => {
  const busy = { ...admin, id: "busy-admin" };
  for (let asked = 0; asked < 20; asked += 1)
    await people.accessRoles(busy, randomUUID());
  await expect(people.accessRoles(busy, randomUUID())).rejects.toMatchObject({
    status: 429,
    code: "rate_limited",
  });
  await people.accessRoles({ ...admin, id: "other-admin" }, randomUUID());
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

it("says whom the reader can impersonate by the start's own rules, and nothing to a reader who cannot", async () => {
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in,banned,ban_reason) values
    ('i-plain','Plain','i-plain@example.com','dev',true,false,null),
    ('i-twin','Twin','i-twin@example.com','dev',true,false,null),
    ('i-admin','Admin','i-admin@example.com','dev',true,false,null),
    ('i-extra','Extra','i-extra@example.com','dev',true,false,null),
    ('i-banned','Banned','i-banned@example.com','dev',true,true,'Test suspension'),
    ('i-none','None','i-none@example.com','dev',true,false,null)`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at,state) values
    ('i-plain@example.com','dev','{viewer}','test','i-plain',now(),'active'),
    ('i-twin@example.com','dev','{viewer}','test','i-twin',now(),'active'),
    ('i-admin@example.com','dev','{admin,viewer}','test','i-admin',now(),'active'),
    ('i-extra@example.com','dev','{custom_reviewer}','test','i-extra',now(),'active'),
    ('i-banned@example.com','dev','{admin}','test','i-banned',now(),'active')`);
  const answers = async (
    service: ReturnType<typeof createAdminPeople>,
    reader = admin,
  ) =>
    Object.fromEntries(
      (await service.people(reader, randomUUID(), { limit: 200 })).people.map(
        ({ email, impersonate }) => [email, impersonate],
      ),
    );
  expect(await answers(people)).toMatchObject({
    "admin@example.com": "yourself",
    "i-plain@example.com": "allowed",
    "i-twin@example.com": "allowed",
    "i-admin@example.com": "admin",
    "i-extra@example.com": "allowed",
    "i-banned@example.com": "suspended",
    "i-none@example.com": "no_access",
    "missing@example.com": "no_account",
  });
  // An admin action only the project's policies declare excludes its holder
  // too, and people with equal grants are asked about once.
  const cerbos = createAuthorizer(cerbosUrl());
  const asked = vi.fn((principal: Principal, actions: readonly string[]) =>
    Promise.resolve(
      principal.roles.includes("custom_reviewer") &&
        actions.includes("custom_review"),
    ),
  );
  const custom = peopleWith(cerbos, {
    authorizer: { ...cerbos, hasAdminPermission: asked },
    adminActions: () => ["custom_review"],
  });
  expect(await answers(custom)).toMatchObject({
    "i-extra@example.com": "admin",
    "i-plain@example.com": "allowed",
  });
  expect(
    asked.mock.calls.filter(
      ([{ roles, attributes }]) =>
        roles.join() === "viewer" && Object.keys(attributes).length === 0,
    ),
  ).toHaveLength(1);
  // Reading the list is not the permission to impersonate, which a token has
  // in no case. Such a reader is not told who is an admin, and Cerbos is not
  // asked.
  asked.mockClear();
  const reads = peopleWith(cerbos, {
    authorizer: {
      ...cerbos,
      hasAdminPermission: asked,
      authorize: () => Promise.resolve([false]),
    },
  });
  for (const found of [
    await answers(reads),
    await answers(custom, { ...admin, via: "cli", client_id: "mb-cli" }),
  ])
    expect(new Set(Object.values(found))).toEqual(new Set(["not_permitted"]));
  expect(asked).not.toHaveBeenCalled();
  // Without a plan, or with a policy file nobody can read, the list still opens
  // and calls nobody allowed. What needs no plan is still said, and the log
  // says what failed.
  const logged = vi.spyOn(logger, "error");
  for (const broken of [
    {
      authorizer: {
        ...cerbos,
        hasAdminPermission: () => Promise.reject(new AuthorizerUnavailable()),
      },
    },
    {
      adminActions: () => {
        throw new Error("unreadable policy");
      },
    },
  ]) {
    logged.mockClear();
    expect(await answers(peopleWith(cerbos, broken))).toMatchObject({
      "admin@example.com": "yourself",
      "i-plain@example.com": "undecided",
      "i-admin@example.com": "undecided",
      "i-banned@example.com": "suspended",
      "i-none@example.com": "no_access",
    });
    expect(logged.mock.calls.map(([message]) => message)).toEqual([
      "Impersonation answers failed",
    ]);
  }
  logged.mockRestore();
  // One page asks about at most 50 different grants; the rest are undecided.
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in)
    select 'i-store-' || n,'Store','i-store-' || n || '@example.com','dev',true from generate_series(1, 60) n`);
  await owner.query(`insert into access_assignment(email,provider,roles,attributes,created_by,accepted_user_id,accepted_at,state)
    select 'i-store-' || n || '@example.com','dev','{viewer}',jsonb_build_object('store', jsonb_build_array(n::text)),'test','i-store-' || n,now(),'active'
    from generate_series(1, 60) n`);
  asked.mockClear();
  const many = Object.entries(await answers(custom)).filter(([email]) =>
    email.startsWith("i-store-"),
  );
  expect(many).toHaveLength(60);
  expect(asked).toHaveBeenCalledTimes(50);
  expect(new Set(many.map(([, answer]) => answer))).toEqual(
    new Set(["allowed", "undecided"]),
  );
});
