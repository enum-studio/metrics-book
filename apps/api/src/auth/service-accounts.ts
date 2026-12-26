import { LIMITS_WRITE_SCOPE } from "./scopes.js";
import { randomUUID } from "node:crypto";
import { defineRequestState } from "@better-auth/core/context";
import {
  type ClientDiscovery,
  extendOAuthProvider,
} from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { decodeJwt, decodeProtectedHeader } from "jose";
import type { Pool } from "pg";
import type {
  ProjectAccess,
  ServiceAccountDeclaration,
} from "../access/project-access.js";
import {
  accountOfClient,
  clientIdOf,
  SECRETS_READ_SCOPE,
} from "./client-ids.js";
import { requestedScope } from "./requested-scope.js";

/** A service account's tokens last this long, and carry no refresh token. */
export const SERVICE_ACCOUNT_TOKEN_SECONDS = 10 * 60;
/** The token claim that names the key that signed the assertion it was issued for. */
export const KEY_CLAIM = "sa_kid";
export const ROLE_CLAIM = "sa_role";
const ROLE_SCOPE = "session:role:";
const DATA_SCOPE = "metrics:read";
const DISCOVERY_ID = "service_account";
/** How many expired assertion records one request clears, so none does unbounded work. */
const EXPIRED_BATCH = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export { accountOfClient, clientIdOf } from "./client-ids.js";

/** The declaration that lets this account sign in by key pair, or undefined: gone from the project, or not allowing it. */
export function keyPairAccount(
  access: ProjectAccess,
  name: string,
): ServiceAccountDeclaration | undefined {
  const declared = access.serviceAccounts.get(name);
  return declared?.credential_kinds.includes("key_pair") ? declared : undefined;
}

/** When a key made at createdAt stops signing: the declaration's maximum age. */
export function keyExpiry(createdAt: Date, maxKeyAgeDays: number): Date {
  return new Date(createdAt.getTime() + maxKeyAgeDays * DAY_MS);
}

/**
 * Whether the key is one of the account's live keys: not revoked, and younger
 * than max_key_age_days. The one rule, read from service_account_key each time:
 * for the assertion at the token endpoint and for every request a token makes.
 */
export async function keyIsLive(
  pool: Pool,
  name: string,
  kid: string,
  maxKeyAgeDays: number,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `select 1 from service_account_key
     where client_id = $1 and kid = $2 and revoked_at is null
       and created_at > now() - ($3 * interval '1 day')`,
    [clientIdOf(name), kid, maxKeyAgeDays],
  );
  return rowCount === 1;
}

/**
 * What the api does at start, before it serves a request (main.ts), and the
 * only place a service account's client is made or disabled. It disables the
 * client of every account no longer declared (or no longer allowing key
 * pairs) and revokes that account's live keys in the same transaction, so it
 * gets no token and a name declared again later starts with no keys and no
 * old token works. The same transaction takes API keys from every account
 * that no longer declares `api_key`, and an account allowed API keys again
 * counts only keys made after (service_account.enabled_at, set by the
 * database). It runs in one transaction in two steps: first the clients and
 * accounts are disabled, which waits for any key insert in flight, and then
 * the keys are revoked in a statement that sees what that insert committed.
 * One statement could not: it reads its snapshot before the wait. Then it
 * makes the client of each declared key-pair account and allows API keys to
 * each declared `api_key` account: only those names, so an account the
 * declarations do not hold is never enabled. `scope` limits which accounts it
 * may disable, by client id: all of them (null) in the api, a few in a test
 * that shares its database.
 */
export async function syncServiceAccounts(
  pool: Pool,
  access: ProjectAccess,
  audiences: readonly string[],
  scope: readonly string[] | null = null,
): Promise<void> {
  const names = [...access.serviceAccounts.keys()].filter(
    (name) => keyPairAccount(access, name) !== undefined,
  );
  const kept = names.map(clientIdOf);
  const apiKeyNames = [...access.serviceAccounts.values()]
    .filter((declared) => declared.credential_kinds.includes("api_key"))
    .map((declared) => declared.name);
  const client = await pool.connect();
  let failed = true;
  try {
    await client.query("begin");
    // Disabling goes first and takes the rows' locks: a client or an account waits for
    // every key insert in flight (each holds a share lock on the row, see
    // drizzle/0010 and 0011) and, once it commits, a later insert is refused.
    await client.query(
      `update oauth_client set disabled = true, updated_at = now()
       where client_id like 'sa:%' and ($1::text[] is null or client_id = any($1))
         and not (client_id = any($2)) and disabled is not true`,
      [scope, kept],
    );
    await client.query(
      `update service_account set api_keys_allowed = false
       where api_keys_allowed and ($1::text[] is null or 'sa:' || name = any($1))
         and not (name = any($2))`,
      [scope, apiKeyNames],
    );
    // Revoking is a statement of its own, so it sees the keys those inserts
    // committed: none is left live.
    await client.query(
      `update service_account_key set revoked_at = now()
       where revoked_at is null and client_id like 'sa:%'
         and ($1::text[] is null or client_id = any($1))
         and not (client_id = any($2))`,
      [scope, kept],
    );
    await client.query(
      `update service_account_api_key set revoked_at = now()
       where revoked_at is null and ($1::text[] is null or 'sa:' || account = any($1))
         and not (account = any($2))`,
      [scope, apiKeyNames],
    );
    for (const name of apiKeyNames)
      await client.query(
        `insert into service_account (name, api_keys_allowed) values ($1, true)
         on conflict (name) do update set api_keys_allowed = true`,
        [name],
      );
    for (const name of names) {
      const clientId = clientIdOf(name);
      await client.query(
        `insert into oauth_client (id, client_id, name, redirect_uris,
           token_endpoint_auth_method, grant_types, scopes,
           client_credentials_scopes, client_discovery_id, disabled, skip_consent,
           created_at, updated_at)
         values ($1, $2, $3, '{}', 'private_key_jwt', '{client_credentials}',
           $4, $4, $5, false, false, now(), now())
         on conflict (client_id) do update set disabled = false,
           scopes = excluded.scopes, client_credentials_scopes = excluded.scopes,
           updated_at = now()`,
        [
          randomUUID(),
          clientId,
          `Service account ${name}`,
          [DATA_SCOPE],
          DISCOVERY_ID,
        ],
      );
      for (const audience of audiences)
        await client.query(
          `insert into oauth_client_resource (id, client_id, resource_id, created_at)
           values ($1, $2, $3, now()) on conflict do nothing`,
          [randomUUID(), clientId, audience],
        );
    }
    await client.query("commit");
    failed = false;
  } finally {
    // After an error the session ends, and its transaction with it. A statement that
    // ran out of time may still hold the connection, so a rollback could be lost.
    client.release(failed);
  }
}

/** RFC 6749 5.2, and the same words whichever check failed. */
export const CLIENT_REFUSED = {
  error: "invalid_client",
  error_description:
    "Client authentication failed. Sign with a live key of this account, an assertion made for this token endpoint, used once.",
};
const clientRefused = () => new APIError("BAD_REQUEST", CLIENT_REFUSED);

const assertionOf = (body: unknown): unknown =>
  Reflect.get(Object(body), "client_assertion");

/** The client and key a client_assertion names, read as Better Auth reads the client: sub, else iss. */
function assertedKey(
  body: unknown,
): { clientId: string; kid: string | undefined; aud: unknown } | null {
  const assertion = assertionOf(body);
  if (typeof assertion !== "string") return null;
  try {
    const { sub, iss, aud } = decodeJwt(assertion);
    const { kid } = decodeProtectedHeader(assertion);
    const clientId = sub ?? iss;
    return clientId === undefined ? null : { clientId, kid, aud };
  } catch {
    return null;
  }
}

/**
 * The key an assertion named, for the token made from it. Set by the hook
 * below only for a key that is live; Better Auth then verifies the signature
 * against that key alone (the header's kid selects it), or issues nothing.
 */
const signingKey = defineRequestState<string | null>(() => null);
const signingRoles = defineRequestState<string[]>(() => []);
export async function signingRoleOfRequest() {
  const roles = await signingRoles.get();
  // The claims callback runs after Better Auth verifies the assertion.
  if (roles.length > 1)
    throw new APIError("BAD_REQUEST", {
      error: "invalid_scope",
      error_description: "Request at most one session role.",
    });
  return roles[0] ?? null;
}

/** The kid for the token about to be issued, or null when no service account's assertion is in this request. */
export const signingKeyOfRequest = () => signingKey.get();

/**
 * Better Auth answers a failed client assertion in several ways (400 or 401,
 * a different sentence for an unknown client, a used jti, a bad signature).
 * app.ts passes the token endpoint's answer through here, and one invalid_client
 * leaves, whichever check failed.
 */
export async function uniformClientRefusal(
  request: Request,
  answered: Response,
): Promise<Response> {
  if (answered.status !== 400 && answered.status !== 401) return answered;
  const refused: unknown = await answered
    .clone()
    .json()
    .catch(() => null);
  if (
    Reflect.get(Object(refused), "error") !== "invalid_client" ||
    !(await request.text()).includes("client_assertion")
  )
    return answered;
  return Response.json(CLIENT_REFUSED, {
    status: 400,
    headers: { "cache-control": "no-store", pragma: "no-cache" },
  });
}

/**
 * Better Auth's private_key_jwt for service accounts, and what it leaves open.
 *
 * The keys are read from service_account_key by a client discovery, for each
 * lookup of the client, and never stored on the client row: a revoked key or
 * one past max_key_age_days is not in what Better Auth verifies against, with
 * no write per request that could interleave with a revoke. An account no
 * longer declared has no client (nothing to verify against). The assertion
 * must carry the kid of a live key, which goes into the token (KEY_CLAIM) so
 * authenticate.ts can refuse the token the moment that key is revoked. Every
 * way an assertion fails answers the same invalid_client (uniformClientRefusal). The assertion's jti
 * is single use in Better Auth's oauth_client_assertion table, atomically
 * across instances; the rows are cleared here once they expired 10 minutes ago, longer than
 * any assertion could still be replayed.
 */
export function serviceAccountGuards(
  pool: Pool,
  access: ProjectAccess,
): BetterAuthPlugin {
  const discovery: ClientDiscovery = {
    id: DISCOVERY_ID,
    matches: (clientId) => accountOfClient(clientId) !== null,
    resolve: async (_context, clientId, existing) => {
      const name = accountOfClient(clientId);
      const declared = name === null ? undefined : keyPairAccount(access, name);
      if (existing === null || declared === undefined) return null;
      const { rows } = await pool.query<{ public_jwk: object }>(
        `select public_jwk from service_account_key
         where client_id = $1 and revoked_at is null
           and created_at > now() - ($2 * interval '1 day') order by slot`,
        [clientId, declared.max_key_age_days],
      );
      return {
        ...existing,
        clientCredentialsScopes: [
          DATA_SCOPE,
          ...declared.roles.map((role) => `${ROLE_SCOPE}${role}`),
        ],
        jwks: JSON.stringify({ keys: rows.map((row) => row.public_jwk) }),
      };
    },
  };
  return {
    id: "service-account-guards",
    init: (context) => {
      extendOAuthProvider(context, { clientDiscovery: discovery });
    },
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/oauth2/token",
          handler: createAuthMiddleware(async (context) => {
            const asserted = assertedKey(context.body);
            const name =
              asserted === null ? null : accountOfClient(asserted.clientId);
            if (asserted === null || name === null) return;
            const asked = requestedScope(context.body).split(" ");
            const restricted = [
              "ops:write",
              SECRETS_READ_SCOPE,
              LIMITS_WRITE_SCOPE,
            ].find((scope) => asked.includes(scope));
            if (restricted !== undefined)
              throw new APIError("BAD_REQUEST", {
                error: "invalid_scope",
                error_description: `Service accounts cannot hold ${restricted}.`,
              });
            const declared = keyPairAccount(access, name);
            if (
              declared === undefined ||
              // One audience, a string, exactly this endpoint (RFC 7523 3):
              // not the issuer, which Better Auth also takes, and not a list.
              asserted.aud !== `${context.context.baseURL}/oauth2/token` ||
              asserted.kid === undefined ||
              !(await keyIsLive(
                pool,
                name,
                asserted.kid,
                declared.max_key_age_days,
              ))
            )
              throw clientRefused();
            await signingKey.set(asserted.kid);
            const scope: unknown = Reflect.get(Object(context.body), "scope");
            const roles =
              typeof scope === "string"
                ? scope
                    .split(" ")
                    .filter((value) => value.startsWith(ROLE_SCOPE))
                : [];
            await signingRoles.set(
              roles.map((role) => role.slice(ROLE_SCOPE.length)),
            );
            // The provider otherwise defaults to the whole scope ceiling.
            if (scope === undefined)
              Reflect.set(Object(context.body), "scope", DATA_SCOPE);
            await pool.query(
              `delete from oauth_client_assertion where id in (select id
                 from oauth_client_assertion
                 where expires_at < now() - interval '10 minutes' limit $1)`,
              [EXPIRED_BATCH],
            );
          }),
        },
      ],
    },
  };
}
