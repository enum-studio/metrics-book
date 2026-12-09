/**
 * What an OAuth client id says about its client. No imports, so a service or a
 * web test can ask without loading the auth stack.
 */

const SERVICE_ACCOUNT_PREFIX = "sa:";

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
 * Whether tokens of this client rest on a consent a person gave. The CLI's
 * come from the device flow, which makes none, and a service account's have
 * no person.
 */
export const needsConsent = (clientId: string) =>
  clientId !== CLI_CLIENT_ID && accountOfClient(clientId) === null;
