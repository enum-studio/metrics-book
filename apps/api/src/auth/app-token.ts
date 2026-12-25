import { randomUUID } from "node:crypto";
import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthEndpoint } from "better-auth/api";
import { signJWT } from "better-auth/plugins/jwt";
import { decodeProtectedHeader, errors, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { CLOCK_TOLERANCE_SECONDS } from "./revocation.js";

/** How long an app may read one statement of a person (D3 of the apps spec). */
export const APP_TOKEN_SECONDS = 60;
/**
 * The header type of an app's token. /api/v1 and /api/mcp take only `at+jwt`
 * (authenticate.ts), so neither takes one of these, and an app that checks
 * the type takes no access token.
 */
export const APP_TOKEN_TYPE = "mb-app+jwt";
/** What a guest's id starts with, in a token and in the audit. A person's id never does. */
export const GUEST_PREFIX = "guest:";

const stated = z.strictObject({
  /** The app's origin, the one audience. */
  aud: z.string().min(1),
  contract: z.string().min(1),
  sub: z.string().min(1),
  email: z.string(),
  name: z.string(),
  permissions: z.array(z.string()),
  attributes: z.record(z.string(), z.array(z.string())),
  visit: z.uuid(),
  /**
   * The one live part the token is for; its `use` is then part:<name>, which
   * neither this API's reads nor the app's person() check takes.
   */
  part: z.string().min(1).optional(),
  /**
   * A guest of an open demo, who is no person here. The token's `use` is then
   * `guest`: this API's reads refuse it, and so does every app whose server was
   * not told to take guests, one built before there were any included.
   */
  guest: z.literal(true).optional(),
});
const statement = stated.refine(
  ({ guest, part, sub, email }) =>
    guest === undefined
      ? !sub.startsWith(GUEST_PREFIX)
      : part === undefined && email === "" && sub.startsWith(GUEST_PREFIX),
  "A guest has an id of their own kind, no address and no part, and nobody else has such an id",
);
export type AppStatement = z.infer<typeof statement>;
export type AppToken = { token: string; expires_at: number };

/**
 * Signs what an app is told of the person in front of it, with the token
 * issuer's own key, so an app checks it at /api/auth/jwks. Callable in process
 * alone: it has no path, and routes.ts serves none. Its issuer is the base
 * URL, while an access token's is <base URL>/api/auth.
 */
export function appToken(baseUrl: URL) {
  return {
    id: "metrics-book-app-token",
    endpoints: {
      signAppToken: createAuthEndpoint.serverOnly(
        { method: "POST", body: statement },
        async (ctx): Promise<AppToken> => {
          const iat = Math.floor(Date.now() / 1000);
          const exp = iat + APP_TOKEN_SECONDS;
          const { part, guest, ...claims } = ctx.body;
          const token = await signJWT(ctx, {
            header: { typ: APP_TOKEN_TYPE },
            payload: {
              ...claims,
              iss: baseUrl.origin,
              use:
                guest === true
                  ? "guest"
                  : part === undefined
                    ? "app"
                    : `part:${part}`,
              iat,
              exp,
              jti: randomUUID(),
            },
          });
          return { token, expires_at: exp };
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

/**
 * The person an app's token names, or null for anything that is not a live
 * token of this very app: another app's, one of another contract, one past its
 * minute, an access token, or a signature this issuer did not make. A key read
 * that fails throws, so an outage is never taken for a bad token.
 */
export type AppTokenVerifier = (
  token: string,
  app: { origin: string; contract: string },
) => Promise<string | null>;

export function appTokenVerifier(
  baseUrl: URL,
  keys: (kid: string) => Promise<JWTVerifyGetKey>,
): AppTokenVerifier {
  return async (token, app) => {
    let kid: unknown;
    try {
      kid = decodeProtectedHeader(token).kid;
    } catch {
      return null;
    }
    if (typeof kid !== "string") return null;
    const published = await keys(kid);
    try {
      const { payload } = await jwtVerify(token, published, {
        algorithms: ["EdDSA"],
        issuer: baseUrl.origin,
        audience: app.origin,
        typ: APP_TOKEN_TYPE,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        maxTokenAge: APP_TOKEN_SECONDS,
        requiredClaims: ["exp", "iat", "sub", "jti"],
      });
      const { use, contract, aud, exp, iat, sub } = payload;
      if (use !== "app" || contract !== app.contract) return null;
      // One audience: a token that also names another app is not this app's.
      if (typeof aud !== "string" || typeof sub !== "string" || sub === "")
        return null;
      if (exp === undefined || iat === undefined) return null;
      return exp - iat <= APP_TOKEN_SECONDS ? sub : null;
    } catch (error) {
      if (error instanceof errors.JOSEError) return null;
      throw error;
    }
  };
}
