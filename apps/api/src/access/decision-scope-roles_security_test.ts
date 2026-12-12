import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { countingCerbos } from "../../test/cerbos-counting-proxy.js";
import { roleUrl } from "../../test/database.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { grantAccess } from "../../test/database-grants.js";
import {
  assignments,
  auth,
  resources,
  signIn,
} from "../../test/mcp-harness.js";
import { createAuthenticate } from "../auth/authenticate.js";
import { createCredentialHold } from "../auth/credential-hold.js";
import { checkChanges } from "../services/change-marks.js";
import { databaseRolesForUser } from "./database-access.js";
import { SHARED_MAX_AGE_MS, withDecisionScope } from "./decision-scope.js";
import type { Principal } from "./principal.js";

// A role revoked in Postgres reaches the question on the very next request:
// roles are resolved from the database for every request
// (access/database-access.ts), they are part of the question a kept answer
// belongs to, so the answer kept for the old roles is never the one a person
// without the role is given.
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const tag = randomUUID().slice(0, 8);
const domain = `store-${tag}.example.com`;
const email = `reader@${domain}`;
afterAll(async () => {
  await migrator.query(
    "update access_assignment set state='revoked',revoked_at=now() where state='active' and (domain=$1 or email=$2)",
    [domain, email],
  );
  await Promise.all([migrator.end(), api.end()]);
});

/** The person as a request resolves them now, from the database. */
async function resolved(): Promise<Principal> {
  const grant = await databaseRolesForUser(api, {
    email,
    provider: "oidc",
    emailVerifiedAtSignIn: true,
    domainVerified: true,
    groups: [],
    banned: false,
  });
  return {
    kind: "person",
    id: `roles-${tag}`,
    client_id: null,
    via: "browser",
    roles: grant?.roles ?? [],
    attributes: grant?.attributes ?? {},
  };
}

it("asks Cerbos again, and refuses, on the next request after a role is revoked", async () => {
  // An address rule names a verified person who accepted it.
  const person = `roles-${tag}`;
  await migrator.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
       values ($1,'Store test',$2,'oidc',true,now())`,
    [person, email],
  );
  await migrator.query(
    "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values($1,'oidc','{viewer}','store-test',$2,now())",
    [email, person],
  );
  await migrator.query(
    "insert into access_assignment(domain,provider,roles,created_by) values($1,'oidc','{finance_viewer}','store-test')",
    [domain],
  );
  const { authorizer, checks } = await countingCerbos(SHARED_MAX_AGE_MS);
  // A dataset of the restricted finance domain: its own viewer role reads it.
  const profit = {
    kind: "dataset",
    id: "ecommerce_profit",
    attr: datasetAttributes(["domain:finance"], ["finance"]),
  } as const;
  const read = async () => {
    const who = await resolved();
    return {
      roles: who.roles,
      allowed: await withDecisionScope(() =>
        authorizer.authorize(who, "query", [profit]),
      ),
    };
  };
  // The finance role reads the dataset, and a second request takes the kept answer.
  expect(await read()).toEqual({
    roles: ["finance_viewer", "viewer"],
    allowed: [true],
  });
  const asked = checks.length;
  expect(await read()).toEqual({
    roles: ["finance_viewer", "viewer"],
    allowed: [true],
  });
  expect(checks).toHaveLength(asked);
  // Revoked in Postgres: the very next request has one role fewer, so it is a
  // new question that Cerbos answers, and the answer is a refusal.
  await migrator.query(
    "update access_assignment set state='revoked',revoked_at=now() where domain=$1",
    [domain],
  );
  expect(await read()).toEqual({ roles: ["viewer"], allowed: [false] });
  expect(checks).toHaveLength(asked + 1);
});

it("reaches a held session's next request: the revoked role is gone and the kept answer is not taken", async () => {
  // The session is held while nothing it was checked against changed
  // (auth/credential-hold.ts); a change to an access rule ends the hold, so
  // the next request resolves the person's roles again.
  const hold = createCredentialHold((earlier) =>
    checkChanges(auth.deadlinePool, "auth", earlier),
  );
  const authenticate = createAuthenticate(auth, null, hold);
  const route = new Hono();
  route.get("/", async (c) => c.json(await authenticate(c, resources.api)));
  const { cookie, rule } = await signIn(["admin"]);
  const { authorizer, checks } = await countingCerbos(SHARED_MAX_AGE_MS);
  const profit = { kind: "dataset", id: "ecommerce_profit", attr: {} } as const;
  const read = async () => {
    const response = await route.request("/", { headers: { cookie } });
    if (response.status !== 200) return response.status;
    const who = (await response.json()) as Principal;
    return {
      roles: who.roles,
      allowed: await withDecisionScope(() =>
        authorizer.authorize(who, "query", [profit]),
      ),
    };
  };
  expect(await read()).toEqual({ roles: ["admin"], allowed: [true] });
  const asked = checks.length;
  // Held, and the kept answer serves it.
  expect(await read()).toEqual({ roles: ["admin"], allowed: [true] });
  expect(checks).toHaveLength(asked);
  // The admin rule is revoked: the very next request is refused, and when the
  // person is admitted again with a lesser role, the very next request has
  // that role alone and is answered by Cerbos, not by the admin's kept answer.
  assignments.splice(assignments.indexOf(rule), 1);
  await grantAccess(assignments);
  expect(await read()).toBe(403);
  assignments.push({ ...rule, roles: ["viewer"] });
  await grantAccess(assignments);
  expect(await read()).toEqual({ roles: ["viewer"], allowed: [false] });
  expect(checks).toHaveLength(asked + 1);
});
