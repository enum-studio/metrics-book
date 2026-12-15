import { createMetricOwners } from "./metric-owners.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAdminActions } from "./admin-action.js";
import { createAdminPeople } from "./admin-people.js";
import { noAccessRoles } from "../../test/no-access-roles.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let people: ReturnType<typeof createAdminPeople>;
const accessRoles = vi.fn(noAccessRoles);
/** The people service, with `authorizer` deciding in place of Cerbos. */
let peopleWith: (
  authorizer: Authorizer,
) => ReturnType<typeof createAdminPeople>;
const admin: Principal = {
  kind: "person",
  id: "admin",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
};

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
  peopleWith = (authorizer) =>
    createAdminPeople({
      accessRoles,
      metricOwners: createMetricOwners({
        pool,
        logger,
        authorizer: createAuthorizer(cerbosUrl()),
        baseUrl: new URL("http://localhost:3000"),
        catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      }),
      pool,
      access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
      logger,
      audit,
      act: createAdminActions({
        baseUrl: new URL("http://localhost:3000"),
        authorizer,
        audit,
      }),
    });
  people = peopleWith(createAuthorizer(cerbosUrl()));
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
  const undecided = randomUUID();
  await expect(down.accessRoles(admin, undecided)).rejects.toMatchObject({
    status: 503,
  });
  expect(await auditOf(undecided)).toEqual([row("deny", "unavailable")]);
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
