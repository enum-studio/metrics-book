import { getOAuthCallbackPath } from "better-auth/oauth2";
import type { Auth } from "./auth.js";
import { DEV_SIGN_IN_ID } from "./dev-sign-in.js";

/** Where app.ts mounts Better Auth, and createAuth's basePath. */
export const AUTH_BASE_PATH = "/api/auth";

type Method = "GET" | "POST";

/**
 * The Better Auth routes this api serves, by method and path under
 * AUTH_BASE_PATH: a provider's answer, and reading and ending sessions.
 * Better Auth has more (email and password, resets, account linking, deleting
 * a user); none of them is reached. Nor is /sign-in/social, which would take
 * an ID token from the client in place of the provider's answer: app.ts's
 * POST /sign-in asks it for a provider's sign-in page in process.
 */
const KEPT: readonly (readonly [Method, string])[] = [
  ["GET", "/get-session"],
  ["POST", "/impersonation/start"],
  ["POST", "/impersonation/stop"],
  ["GET", "/impersonation/context"],
  ["POST", "/sign-out"],
  ["GET", "/list-sessions"],
  ["POST", "/revoke-session"],
  ["POST", "/revoke-sessions"],
  ["POST", "/revoke-other-sessions"],
  ["GET", "/ok"],
  ["GET", "/error"],
];

/**
 * What the OAuth provider serves to a client's own requests: the browser goes
 * to authorize, the client to token and register, the CLI to device/code, a
 * declared app to revoke when it ends its own grant, and a resource server to
 * the key set. Revocation is answered by app-revocation.ts, never by the
 * provider's own handler. The person's answer is not here: app.ts's POST
 * /consent and POST /device ask for it in process. Not served are the
 * provider's introspection, userinfo and end-session routes, its client and
 * consent management, the jwt plugin's session-to-JWT /token, and the device
 * plugin's session-token /device/token.
 */
const OAUTH: readonly (readonly [Method, string])[] = [
  ["GET", "/oauth2/authorize"],
  ["POST", "/oauth2/token"],
  ["POST", "/oauth2/revoke"],
  ["POST", "/oauth2/register"],
  ["POST", "/device/code"],
  ["GET", "/jwks"],
  ["GET", "/.well-known/oauth-authorization-server"],
];

/**
 * Every route served, as "METHOD /path": the kept ones, the OAuth ones, the callback of each
 * provider Better Auth has, at the path it serves it on, and the dev sign-in
 * when it is registered. Exact strings, never patterns, so no variation of a
 * path reaches Better Auth, whose rate limiter writes a row for each path it
 * is asked.
 */
export function servedAuthRoutes(
  context: Awaited<Auth["$context"]>,
): ReadonlySet<string> {
  const routes = [...KEPT, ...OAUTH].map(
    ([method, path]) => `${method} ${path}`,
  );
  for (const provider of context.socialProviders) {
    const path = getOAuthCallbackPath(provider);
    routes.push(`GET ${path}`, `POST ${path}`);
  }
  const plugins: readonly { id: string }[] = context.options.plugins;
  if (plugins.some((plugin) => plugin.id === DEV_SIGN_IN_ID))
    routes.push("POST /dev/sign-in");
  return new Set(routes);
}
