import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { createLogger } from "../log.js";
import { removeUnusedClients } from "./migrate.js";

const migratorUrl = roleUrl("migrator");
const pool = new pg.Pool({ connectionString: migratorUrl });
const tag = randomUUID();
const person = `unused-clients-${tag}`;
/** What the clean-up logged, a line at a time. */
const logged: { level: string; removed?: number }[] = [];
const logger = createLogger("info", (line) =>
  logged.push(JSON.parse(line) as (typeof logged)[number]),
);
beforeAll(async () => {
  await pool.query(
    `insert into "user" (id, name, email, provider, email_verified_at_sign_in, updated_at)
     values ($1, 'Mia Holm', $2, 'dev', true, now())`,
    [person, `${person}@example.com`],
  );
});
beforeEach(() => {
  logged.length = 0;
});
afterAll(async () => {
  await pool.query("delete from oauth_client where client_id like any($1)", [
    [`%${tag}`, `%${tag.replaceAll("-", "")}`],
  ]);
  await pool.query('delete from "user" where id=$1', [person]);
  await pool.end();
});

/** A client that registered itself, `days` ago, linked to one resource as registration does. */
async function registered(name: string, days: number, discovery?: string) {
  const id = `${name}-${tag}`;
  await pool.query(
    `insert into oauth_client (id, client_id, name, redirect_uris,
       token_endpoint_auth_method, grant_types, client_discovery_id,
       created_at, updated_at)
     values ($1, $1, $1, '{https://app.example.com/callback}', 'none',
       '{authorization_code,refresh_token}', $2,
       now() - make_interval(days => $3), now() - make_interval(days => $3))`,
    [id, discovery ?? null, days],
  );
  return id;
}

it("removes a registration nobody allowed within 30 days, and no other client", async () => {
  await registered("abandoned", 31);
  await registered("by-address", 31, "cimd");
  const recent = await registered("recent", 29);
  const allowed = await registered("allowed", 400);
  await pool.query(
    `insert into oauth_consent (id, client_id, user_id, scopes, created_at, updated_at)
     values ($1, $1, $2, '{metrics:read}', now(), now())`,
    [allowed, person],
  );
  // Its revocation still refuses a token issued before it. Without the row,
  // the same address registered again would let that token back in.
  const revoked = await registered("revoked", 400);
  await pool.query(
    "insert into oauth_revocation (user_id, client_id) values ($1, $2)",
    [person, revoked],
  );
  const refreshing = await registered("refreshing", 400);
  await pool.query(
    `insert into oauth_refresh_token (id, token, client_id, user_id, scopes, created_at, expires_at)
     values ($1, $1, $1, $2, '{metrics:read}', now(), now() + interval '1 day')`,
    [refreshing, person],
  );
  // Without its row it could register again and be allowed.
  const disabled = await registered("disabled", 400);
  await pool.query("update oauth_client set disabled=true where client_id=$1", [
    disabled,
  ]);
  // The project's own clients are made at start and never registered here.
  const account = `sa:old_${tag.replaceAll("-", "")}`;
  await pool.query(
    `insert into oauth_client (id, client_id, name, redirect_uris,
       token_endpoint_auth_method, grant_types, scopes,
       client_credentials_scopes, client_discovery_id, created_at, updated_at)
     values ($1, $1, $1, '{}', 'private_key_jwt', '{client_credentials}',
       '{metrics:read}', '{metrics:read}', 'service_account',
       now() - interval '400 days', now() - interval '400 days')`,
    [account],
  );
  const app = `app:old_${tag.replaceAll("-", "")}`;
  await pool.query(
    `insert into oauth_client (id, client_id, name, redirect_uris,
       token_endpoint_auth_method, grant_types, response_types, scopes,
       require_pkce, created_at, updated_at)
     values ($1, $1, $1, '{https://app.example.com/callback}', 'none',
       '{authorization_code,refresh_token}', '{code}', '{metrics:read}', true,
       now() - interval '400 days', now() - interval '400 days')`,
    [app],
  );

  await removeUnusedClients(migratorUrl, logger);

  const { rows } = await pool.query<{ client_id: string }>(
    "select client_id from oauth_client where client_id like any($1)",
    [[`%${tag}`, app, account]],
  );
  expect(rows.map((row) => row.client_id).sort()).toEqual(
    [recent, allowed, revoked, refreshing, disabled, account, app].sort(),
  );
  // Other tests share the database, so there may be more than these two.
  expect(logged).toHaveLength(1);
  expect(logged[0]?.level).toBe("info");
  expect(logged[0]?.removed).toBeGreaterThanOrEqual(2);
});

it("leaves a registration alone that somebody is allowing at that moment", async () => {
  const asked = await registered("asked", 31);
  const allowing = await pool.connect();
  try {
    await allowing.query("begin");
    await allowing.query(
      `insert into oauth_consent (id, client_id, user_id, scopes, created_at, updated_at)
       values ($1, $1, $2, '{metrics:read}', now(), now())`,
      [asked, person],
    );
    await removeUnusedClients(migratorUrl, logger);
    await allowing.query("commit");
  } finally {
    allowing.release();
  }
  const { rowCount } = await pool.query(
    `select 1 from oauth_client c join oauth_consent x on x.client_id = c.client_id
     where c.client_id = $1`,
    [asked],
  );
  expect(rowCount).toBe(1);
});

it("logs a failure and lets the start go on", async () => {
  const nowhere = new URL(migratorUrl);
  nowhere.pathname = `/no_${tag.replaceAll("-", "")}`;
  await removeUnusedClients(nowhere.href, logger);
  expect(logged.map(({ level }) => level)).toEqual(["error"]);
});
