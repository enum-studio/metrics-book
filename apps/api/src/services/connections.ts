import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Principal } from "../access/principal.js";
import type { ProjectAccess } from "../access/project-access.js";
import { CLI_CLIENT_ID } from "../auth/oauth.js";
import { keyExpiry } from "../auth/service-accounts.js";
import { type AdminActions, guarded } from "./admin-action.js";
import type { OfferedApp } from "./assistant-choices.js";
import type { Did } from "./assistant-connections.js";
import { ServiceError } from "./query.js";

export type Connection = {
  id: string;
  /** A client a person pressed Allow for, or one CLI sign-in (the device flow). */
  kind: "oauth_client" | "cli";
  person: { id: string; email: string };
  client: { id: string; name: string | null };
  scopes: string[];
  created_at: string;
  last_used_at: string;
  expires_at: string | null;
  revoke: string;
  /** What an assistant may do in each app; absent where it may have none. */
  apps?: OfferedApp[];
  /** What it did last, told to the person alone. */
  recent?: Did[];
};

/** A service account's live credential: revoked on its own route, not this one. */
export type AccountCredential = {
  kind: "key_pair" | "api_key";
  account: string;
  id: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoke: string;
};

export type ConnectionList = {
  connections: Connection[];
  service_account_credentials: AccountCredential[];
  /** True when more connections exist than one answer holds. */
  truncated: boolean;
};

export type RevokedConnection = {
  id: string;
  kind: Connection["kind"];
  revoked_at: string;
};

export interface Connections {
  list(principal: Principal, requestId: string): Promise<ConnectionList>;
  revoke(
    principal: Principal,
    requestId: string,
    id: string,
  ): Promise<RevokedConnection>;
}

const MAX_LISTED = 500;
const ID = /^(consent|cli)_[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN =
  "Listing and revoking connections needs a person with the admin role (revoke_connection). Ask an admin to change your roles through Access or mb access.";
const notFound = (own: boolean) =>
  new ServiceError(
    404,
    "connection_not_found",
    own
      ? "No connection has that id. List your connections with GET /api/v1/me/connections."
      : "No connection has that id. List them with GET /api/v1/admin/connections. A service account's keys are revoked on their own routes, shown in the list.",
  );

/**
 * A CLI sign-in has no row of its own: it is the refresh tokens one session
 * approved for the CLI's client (the device flow binds them to that session),
 * so its id is a digest of the person and the session, never the session id.
 * LIST makes the id and the revoke finds it by the same expression, written
 * out in both: semgrep refuses SQL text built from a variable.
 *
 * A grant of a restricted scope lasts an hour and has no refresh token, so it
 * is listed from the row written when it was issued (oauth.ts, listHourGrant),
 * for as long as the session it hangs on lives. A revocation names a person, a
 * client and a session, so revoking any sign-in of the CLI ends every one the
 * same session approved, this kind too.
 */

const LIST = `
  select 'consent_' || c.id as id, 'oauth_client' as kind, c.user_id, u.email,
    c.client_id, o.name as client_name, c.scopes, c.created_at,
    (select max(r.expires_at) from oauth_refresh_token r where r.user_id = c.user_id and r.client_id = c.client_id and r.revoked is null) as expires_at,
    coalesce((select max(r.created_at) from oauth_refresh_token r
      where r.user_id = c.user_id and r.client_id = c.client_id), c.updated_at) as last_used_at
  from oauth_consent c
  join "user" u on u.id = c.user_id
  join oauth_client o on o.client_id = c.client_id
  where ($3::text is null or c.user_id = $3)
  union all
  select 'cli_' || left(encode(sha256(convert_to(r.user_id || ':' || r.session_id, 'UTF8')), 'hex'), 32),
    'cli', r.user_id, u.email,
    r.client_id, o.name, (select s.scopes from oauth_refresh_token s
      where s.user_id = r.user_id and s.client_id = r.client_id and s.session_id = r.session_id
      order by s.created_at desc limit 1),
    min(r.created_at), max(r.expires_at) filter (where r.revoked is null), max(r.created_at)
  from oauth_refresh_token r
  join "user" u on u.id = r.user_id
  join oauth_client o on o.client_id = r.client_id
  where r.client_id = $1 and r.session_id is not null and ($3::text is null or r.user_id = $3)
  group by r.user_id, u.email, r.client_id, o.name, r.session_id
  having bool_or(r.revoked is null and r.expires_at > now())
  union all
  select 'cli_' || t.id, 'cli', t.user_id, u.email, t.client_id, o.name, t.scopes,
    t.created_at, least(t.expires_at, s.expires_at), t.created_at
  from oauth_access_token t
  join "user" u on u.id = t.user_id
  join oauth_client o on o.client_id = t.client_id
  join session s on s.id = t.session_id and s.expires_at > now() at time zone 'utc'
  where t.client_id = $1 and t.expires_at > now() at time zone 'utc'
    and ($3::text is null or t.user_id = $3)
  order by last_used_at desc limit $2`;

const CREDENTIALS = `
  select 'key_pair' as kind, substr(client_id, 4) as account, kid as id,
    created_at, last_used_at, null::timestamptz as expires_at
  from service_account_key where revoked_at is null
  union all
  select 'api_key', account, id::text, created_at, last_used_at, expires_at
  from service_account_api_key where revoked_at is null
  order by account, kind, created_at`;

type Row = Record<string, unknown>;
const iso = (value: unknown) =>
  value instanceof Date ? value.toISOString() : null;

/** Runs the work in one transaction on its own connection: all of it, or none. */
async function transaction<T>(
  pool: Pool,
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  let retried = false;
  for (;;) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      const done = await work(db);
      await db.query("commit");
      return done;
    } catch (error) {
      await db.query("rollback");
      if (
        !retried &&
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "40P01"
      ) {
        retried = true;
        continue;
      }
      throw error;
    } finally {
      db.release();
    }
  }
}

/** Deletes what the grant holds, in the transaction, and writes its revocation row last. */
export async function endGrant(
  db: PoolClient,
  grant: { userId: string; clientId: string; sessionId: string | null },
): Promise<string> {
  const { userId, clientId, sessionId } = grant;
  if (sessionId === null)
    await db.query(
      "delete from oauth_consent where user_id = $1 and client_id = $2",
      [userId, clientId],
    );
  await db.query(
    `delete from oauth_access_token
    where user_id = $1 and client_id = $2 and ($3::text is null or session_id = $3)`,
    [userId, clientId, sessionId],
  );
  await db.query(
    `delete from oauth_refresh_token
    where user_id = $1 and client_id = $2 and ($3::text is null or session_id = $3)`,
    [userId, clientId, sessionId],
  );
  if (sessionId === null)
    // A code is a verification row whose JSON names the person and client.
    // The CASE keeps any other row's value from being read as JSON.
    await db.query(
      `delete from verification
       where value like '{"type":"authorization_code",%'
         and (case when value like '{"type":"authorization_code",%' then value::jsonb end)->>'userId' = $1
         and (case when value like '{"type":"authorization_code",%' then value::jsonb end)#>>'{query,client_id}' = $2`,
      [userId, clientId],
    );
  else
    await db.query(
      `delete from device_code
       where user_id = $1 and oauth_client_id = $2 and session_id = $3`,
      [userId, clientId, sessionId],
    );
  const { rows } = await db.query<{ revoked_at: Date }>(
    `insert into oauth_revocation (user_id, client_id, session_id)
     values ($1, $2, $3) returning revoked_at`,
    [userId, clientId, sessionId],
  );
  return iso(rows[0]?.revoked_at) ?? "";
}

/**
 * Ends everything a person holds: every client's grant, as a revoke ends one,
 * then every browser session. Sign-out everywhere and a password set from an
 * admin's link both run it inside their own transaction.
 *
 * The row with no client comes last. It ends what no session or token holds:
 * the unused set-password links the person made and the sends they have
 * waiting. Deleting a session waits for a link being made with it, so the row
 * is always later than that link.
 */
export async function endEverything(
  db: PoolClient,
  userId: string,
): Promise<void> {
  const { rows } = await db.query<{ client_id: string }>(
    `select client_id from oauth_consent where user_id = $1
     union select client_id from oauth_refresh_token where user_id = $1
     union select oauth_client_id from device_code where user_id = $1`,
    [userId],
  );
  for (const row of rows)
    await endGrant(db, { userId, clientId: row.client_id, sessionId: null });
  await db.query("delete from session where user_id = $1", [userId]);
  await db.query("insert into oauth_revocation (user_id) values ($1)", [
    userId,
  ]);
}

/**
 * Ends all that one person let one client have, as their own disconnect does and written
 * down as one. No consent has to be found: what is left of the grant goes all the same.
 */
export const endClient = (
  pool: Pool,
  act: AdminActions,
  principal: Principal,
  requestId: string,
  clientId: string,
): Promise<{ revoked_at: string }> =>
  guarded(() =>
    act({
      principal,
      requestId,
      action: "revoke_connection",
      permission: "revoke_connection",
      resourceId: `client:${clientId}`,
      forbidden: FORBIDDEN,
      detail: () => Promise.resolve(`client ${clientId}`),
      work: () =>
        transaction(pool, async (db) => {
          // Issuance takes this same barrier before it claims a code.
          await db.query('select id from "user" where id=$1 for update', [
            principal.id,
          ]);
          return {
            revoked_at: await endGrant(db, {
              userId: principal.id,
              clientId,
              sessionId: null,
            }),
          };
        }),
      reasonOf: () => `client ${clientId}`,
    }),
  );

/**
 * Lists the connections of every person (the clients they pressed Allow for,
 * and the CLI sign-ins) and the live credentials of service accounts, and
 * revokes a connection. Both go through the admin action: an admin person
 * only, audited before and after.
 *
 * A revoke is one transaction. It deletes the consent (so the client is asked
 * again, and a refresh finds nothing), the refresh and access token rows, and
 * the authorization codes not yet redeemed, which Better Auth keeps in
 * `verification` and does not tie to a consent (better-auth#11317, #11318).
 * Last it inserts the revocation row (oauth_revocation), which is what ends
 * the access tokens already issued: they are JWTs with no row of their own, so
 * authenticate refuses any issued at or before that moment (connectionEnded).
 */
export function createConnections(deps: {
  pool: Pool;
  access: ProjectAccess;
  act: AdminActions;
  ownerId?: string;
  /** Adds what each may do and did (assistant-connections.ts). */
  details?: (connections: readonly Connection[]) => Promise<Connection[]>;
}) {
  const { pool, access, act } = deps;

  return {
    signOut: (principal: Principal, requestId: string) =>
      guarded(() =>
        act({
          principal,
          requestId,
          action: "sign_out_everywhere",
          permission: "revoke_connection",
          resourceId: "sessions",
          forbidden: FORBIDDEN,
          detail: () => Promise.resolve(undefined),
          work: () =>
            transaction(pool, async (db) => {
              await db.query('select id from "user" where id = $1 for update', [
                principal.id,
              ]);
              await endEverything(db, principal.id);
              return { signed_out: true };
            }),
          reasonOf: () => "all sessions and grants ended",
        }),
      ),
    list: (principal: Principal, requestId: string) =>
      guarded(() =>
        act({
          principal,
          requestId,
          action: "list_connections",
          permission: "revoke_connection",
          resourceId: "connections",
          forbidden: FORBIDDEN,
          detail: () => Promise.resolve(undefined),
          work: async () => {
            const [{ rows }, { rows: credentials }] = await Promise.all([
              pool.query<Row>(LIST, [
                CLI_CLIENT_ID,
                MAX_LISTED + 1,
                deps.ownerId ?? null,
              ]),
              deps.ownerId === undefined
                ? pool.query<Row>(CREDENTIALS)
                : Promise.resolve({ rows: [] }),
            ]);
            const connections = rows
              .slice(0, MAX_LISTED)
              .map((row): Connection => ({
                id: String(row.id),
                kind: row.kind === "cli" ? "cli" : "oauth_client",
                person: { id: String(row.user_id), email: String(row.email) },
                client: {
                  id: String(row.client_id),
                  name:
                    typeof row.client_name === "string"
                      ? row.client_name
                      : null,
                },
                scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [],
                created_at: iso(row.created_at) ?? "",
                last_used_at: iso(row.last_used_at) ?? "",
                expires_at: iso(row.expires_at),
                revoke: `DELETE /api/v1/${deps.ownerId === undefined ? "admin" : "me"}/connections/${String(row.id)}`,
              }));
            return {
              connections: (await deps.details?.(connections)) ?? connections,
              truncated: rows.length > MAX_LISTED,
              service_account_credentials: credentials.map(
                (row): AccountCredential => {
                  const account = String(row.account);
                  const isKey = row.kind === "key_pair";
                  const created = row.created_at;
                  const declared = access.serviceAccounts.get(account);
                  return {
                    kind: isKey ? "key_pair" : "api_key",
                    account,
                    id: String(row.id),
                    created_at: iso(created) ?? "",
                    last_used_at: iso(row.last_used_at),
                    // A key pair stops signing max_key_age_days after it was made.
                    expires_at:
                      isKey && created instanceof Date && declared !== undefined
                        ? keyExpiry(
                            created,
                            declared.max_key_age_days,
                          ).toISOString()
                        : iso(row.expires_at),
                    revoke: `DELETE /api/v1/admin/service-accounts/${account}/${isKey ? "keys" : "api-keys"}/${String(row.id)}`,
                  };
                },
              ),
            };
          },
          reasonOf: (done) => `${String(done.connections.length)} connections`,
        }),
      ),

    revoke: (
      principal: Principal,
      requestId: string,
      id: string,
    ): Promise<RevokedConnection> =>
      guarded(() =>
        act({
          principal,
          requestId,
          action: "revoke_connection",
          permission: "revoke_connection",
          // What was typed in the path is never copied: only a well-formed id is.
          resourceId: ID.test(id)
            ? `connection:${id}`
            : `(invalid id) ${createHash("sha256").update(id).digest("hex")}`,
          forbidden: FORBIDDEN,
          detail: () =>
            Promise.resolve(ID.test(id) ? `connection ${id}` : undefined),
          work: async () => {
            if (!ID.test(id)) throw notFound(deps.ownerId !== undefined);
            return await transaction(pool, async (db) => {
              const cli = id.startsWith("cli_");
              // Look up ownership before taking the person's issuance barrier.
              // A CLI sign-in is found by the digest its id is, a grant for an
              // hour by its row.
              const { rows } = cli
                ? await db.query<{ user_id: string; session_id: string }>(
                    `select user_id, session_id from oauth_refresh_token
                   where client_id = $1 and session_id is not null
                   and ($3::text is null or user_id = $3)
                   and 'cli_' || left(encode(sha256(convert_to(user_id || ':' || session_id, 'UTF8')), 'hex'), 32) = $2
                   union all
                   select user_id, session_id from oauth_access_token
                   where client_id = $1 and session_id is not null
                   and ($3::text is null or user_id = $3)
                   and 'cli_' || id = $2
                   limit 1`,
                    [CLI_CLIENT_ID, id, deps.ownerId ?? null],
                  )
                : await db.query<{ user_id: string; client_id: string }>(
                    `select user_id, client_id from oauth_consent where id = $1 and user_id is not null and ($2::text is null or user_id = $2)`,
                    [id.slice("consent_".length), deps.ownerId ?? null],
                  );
              const found = rows[0];
              if (found === undefined)
                throw notFound(deps.ownerId !== undefined);
              // Issuance takes this same person's barrier before claiming a code.
              // Another person's sign-in and global access changes remain independent.
              await db.query('select id from "user" where id=$1 for update', [
                found.user_id,
              ]);
              if (!cli) {
                const removed = await db.query(
                  "delete from oauth_consent where id=$1 and user_id=$2 returning id",
                  [id.slice("consent_".length), found.user_id],
                );
                if (removed.rowCount === 0)
                  throw notFound(deps.ownerId !== undefined);
              }
              const revokedAt = await endGrant(db, {
                userId: found.user_id,
                clientId:
                  "client_id" in found ? found.client_id : CLI_CLIENT_ID,
                sessionId: "session_id" in found ? found.session_id : null,
              });
              return {
                id,
                kind: cli ? "cli" : "oauth_client",
                revoked_at: revokedAt,
              };
            });
          },
          reasonOf: (done) => `connection ${done.id}`,
        }),
      ),
  };
}
