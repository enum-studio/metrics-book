import { randomUUID } from "node:crypto";
import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthEndpoint } from "better-auth/api";
import { signJWT } from "better-auth/plugins/jwt";
import { z } from "zod";

/** How long an app may read one statement of a person (D3 of the apps spec). */
export const APP_TOKEN_SECONDS = 60;
/**
 * The header type of an app's token. /api/v1 and /api/mcp take only `at+jwt`
 * (authenticate.ts), so neither takes one of these, and an app that checks
 * the type takes no access token.
 */
export const APP_TOKEN_TYPE = "mb-app+jwt";

const statement = z.strictObject({
  /** The app's origin, the one audience. */
  aud: z.string().min(1),
  contract: z.string().min(1),
  sub: z.string().min(1),
  email: z.string(),
  name: z.string(),
  permissions: z.array(z.string()),
  attributes: z.record(z.string(), z.array(z.string())),
  visit: z.uuid(),
});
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
          const token = await signJWT(ctx, {
            header: { typ: APP_TOKEN_TYPE },
            payload: {
              ...ctx.body,
              iss: baseUrl.origin,
              use: "app",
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
