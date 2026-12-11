import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { countingCerbos } from "../../test/cerbos-counting-proxy.js";
import { roleUrl } from "../../test/database.js";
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
  await migrator.query(
    "insert into access_assignment(email,provider,roles,created_by) values($1,'oidc','{viewer}','store-test')",
    [email],
  );
  await migrator.query(
    "insert into access_assignment(domain,provider,roles,created_by) values($1,'oidc','{finance_viewer}','store-test')",
    [domain],
  );
  const { authorizer, checks } = await countingCerbos(SHARED_MAX_AGE_MS);
  const profit = { kind: "dataset", id: "ecommerce_profit", attr: {} } as const;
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
