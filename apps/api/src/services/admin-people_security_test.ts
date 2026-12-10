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
import { createAdminPeople } from "./admin-people.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let people: ReturnType<typeof createAdminPeople>;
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
  people = createAdminPeople({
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
      authorizer: createAuthorizer(cerbosUrl()),
      audit,
    }),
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
