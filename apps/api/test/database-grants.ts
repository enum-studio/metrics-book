import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll } from "vitest";
import type {
  AssignmentRule,
  ProjectAccess,
} from "../src/access/project-access.js";
import { superuserUrl } from "./database.js";

const owner = new pg.Pool({ connectionString: superuserUrl() });
const scopes = new WeakMap<object, { name: string; signature: string }>();
const anchor = `fixture-anchor-${randomUUID()}`;
let anchored = false;
let shared = false;
let pending: Promise<void> = Promise.resolve();

export async function resetAccessFixtures() {
  // Only the test superuser resets sticky state, after credential assertions finish.
  await owner.query(
    "truncate access_assignment,access_impersonation,access_state",
  );
  await owner.query("insert into access_state(id) values(true)");
  await owner.query('delete from "user" where id=$1', [anchor]);
  anchored = false;
}

afterAll(async () => {
  try {
    await pending;
  } finally {
    if (!shared) await resetAccessFixtures();
    await owner.end();
  }
});

async function persistAccess(
  value: ProjectAccess | readonly AssignmentRule[],
  providers: readonly string[] = ["dev"],
  scope?: object,
) {
  const rules = "assignments" in value ? value.assignments : value;
  const signature = JSON.stringify([rules, providers]);
  const identity = scope ?? rules;
  const previous = scopes.get(identity);
  if (previous?.signature === signature) return;
  const name = previous?.name ?? `fixture:${randomUUID()}`;
  const client = await owner.connect();
  try {
    await client.query("begin");
    if (!anchored) {
      await client.query(
        `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
        values($1,'Fixture anchor',$2,'dev',true,now())`,
        [anchor, `${anchor}@example.com`],
      );
      await client.query(
        `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
        values($1,'dev',array['admin'],'fixture anchor',$2,now())`,
        [`${anchor}@example.com`, anchor],
      );
    }
    await client.query("delete from access_assignment where created_by=$1", [
      name,
    ]);
    for (const rule of rules) {
      // Empty fixture roles represent revocation, not an invalid database grant.
      if (rule.roles.length === 0) continue;
      for (const provider of rule.provider === undefined
        ? providers
        : [rule.provider]) {
        await client.query(
          `insert into access_assignment(email,domain,idp_group,provider,roles,attributes,
          created_by,state,expires_at,accepted_user_id,accepted_at)
          select $1,$2,$3,$4,$5,$6,$7,
            case when $1::text is null or u.id is not null then 'active' else 'pending' end,
            case when $1::text is not null and u.id is null then now()+interval '1 day' end,
            u.id,case when u.id is not null then now() end
          from (values(true)) seed(id) left join "user" u
            on access_fold(u.email)=access_fold($1) and u.provider=$4 and u.email_verified_at_sign_in on conflict do nothing`,
          [
            rule.email ?? null,
            rule.domain ?? null,
            rule.idp_group ?? null,
            provider,
            rule.roles,
            JSON.stringify(rule.attributes ?? {}),
            name,
          ],
        );
      }
    }
    await client.query("commit");
    anchored = true;
    scopes.set(identity, { name, signature });
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export function grantAccess(
  value: ProjectAccess | readonly AssignmentRule[],
  providers: readonly string[] = ["dev"],
  scope?: object,
  sharedDatabase = false,
): Promise<void> {
  // Web workers share the database; their harnesses remove only their own grants.
  // Keep the admin anchors until the shared test database is torn down.
  shared ||= sharedDatabase;
  pending = pending.then(() => persistAccess(value, providers, scope));
  return pending;
}
