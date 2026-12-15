/**
 * What an OAuth client id says about its client. No imports, so a service or a
 * web test can ask without loading the auth stack.
 */

const SERVICE_ACCOUNT_PREFIX = "sa:";
const APP_PREFIX = "app:";

/** The CLI's client: public, native, the device and refresh grants, linked to /api/v1 only. */
export const CLI_CLIENT_ID = "mb-cli";

/** The OAuth client of a service account: sa:<name>, which the database holds to this shape (drizzle/0010). */
export const clientIdOf = (name: string) => `${SERVICE_ACCOUNT_PREFIX}${name}`;

/** The account a client id names, or null for any other client. */
export function accountOfClient(clientId: string): string | null {
  return clientId.startsWith(SERVICE_ACCOUNT_PREFIX)
    ? clientId.slice(SERVICE_ACCOUNT_PREFIX.length)
    : null;
}

/**
 * The OAuth client of an app the project declares in access/apps.yml:
 * app:<name>, public, PKCE, linked to /api/v1 only. The database holds the
 * shape and refuses the prefix to any other client (drizzle/0121), so neither
 * registration nor a metadata document can take one.
 */
export const appClientIdOf = (name: string) => `${APP_PREFIX}${name}`;

/** The declared app a client id names, or null for any other client. */
export function appOfClient(clientId: string): string | null {
  return clientId.startsWith(APP_PREFIX)
    ? clientId.slice(APP_PREFIX.length)
    : null;
}

/**
 * Every scope a declared app may hold: read only. Never ops:write,
 * access:write, secrets:read or an MCP write scope. apps/cli/src/metrics_book/project/apps.py
 * holds the same list for mb check.
 */
export const APP_SCOPE_CEILING: readonly string[] = [
  "profile",
  "offline_access",
  "metrics:read",
];

/**
 * The scope that lets the CLI read the names and states of the stack's secrets,
 * never a hint (services/secrets.ts). It reads, and is restricted as a write
 * scope is all the same: RESTRICTED_SCOPES in oauth.ts.
 */
export const SECRETS_READ_SCOPE = "secrets:read";

/**
 * Whether tokens of this client rest on a consent a person gave. The CLI's
 * come from the device flow, which makes none, and a service account's have
 * no person. A declared app's do, as a connector's.
 */
export const needsConsent = (clientId: string) =>
  clientId !== CLI_CLIENT_ID && accountOfClient(clientId) === null;
