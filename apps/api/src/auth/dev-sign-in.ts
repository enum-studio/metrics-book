import { runWithTransaction } from "@better-auth/core/context";
import type { GenericEndpointContext } from "@better-auth/core";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  formCsrfMiddleware,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { refusalFor } from "./database-errors.js";

/**
 * POST /api/auth/dev/sign-in with { "email": ... } signs that person in with
 * no provider, making their user on first use. createAuth registers it only
 * when config.devSignIn is true (its three locks are in config.ts); otherwise
 * Better Auth has no such route, and app.ts answers it like any path it does
 * not serve. Its person passes the access check every person passes
 * (auth.ts), as provider "dev" vouching for the email and for no domain, so
 * only an email rule names them.
 */
export const DEV_SIGN_IN_ID = "dev-sign-in";

export function devSignIn() {
  return {
    id: DEV_SIGN_IN_ID,
    endpoints: {
      devSignIn: createAuthEndpoint(
        "/dev/sign-in",
        // The same cross-site login check as Better Auth's own sign-in routes.
        { method: "POST", use: [formCsrfMiddleware] },
        async (context) => {
          const email = readEmail(context.body);
          const adapter = context.context.internalAdapter;
          const { user, session } = await runWithTransaction(
            context.context.adapter,
            async () => {
              const found = await adapter.findUserByEmail(email);
              // Only the dev sign-in's own people: it vouches for the email, so
              // it must not sign in, or vouch for, someone a provider made.
              if (
                found !== null &&
                (found.user as Record<string, unknown>).provider !== "dev"
              )
                throw APIError.fromStatus("FORBIDDEN", {
                  message:
                    "This address belongs to a person who signs in with a provider.",
                });
              const user =
                found === null
                  ? await adapter
                      .createUser(
                        {
                          email,
                          name: email,
                          emailVerified: true,
                          emailVerifiedAtSignIn: true,
                          domainVerified: false,
                          groups: [],
                          provider: "dev",
                        },
                        { method: "dev-sign-in" },
                      )
                      .catch((error: unknown) => {
                        const refusal = refusalFor(error);
                        if (refusal === undefined) throw error;
                        throw APIError.fromStatus("BAD_REQUEST", {
                          message: refusal,
                        });
                      })
                  : await vouchedFor(adapter, found.user);
              const session = await adapter.createSession(user.id);
              return { user, session };
            },
          );
          await setSessionCookie(context, { session, user });
          return context.json({ user: { id: user.id, email: user.email } });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

/**
 * The dev sign-in vouches for the email at every use, as a provider does at
 * every sign-in; a row from before the column existed says false.
 */
async function vouchedFor<
  User extends { id: string; emailVerifiedAtSignIn?: unknown },
>(
  adapter: GenericEndpointContext["context"]["internalAdapter"],
  user: User,
): Promise<User> {
  if (user.emailVerifiedAtSignIn === true) return user;
  const updated = await adapter.updateUser(user.id, {
    emailVerifiedAtSignIn: true,
  });
  return { ...user, ...updated };
}

function readEmail(body: unknown): string {
  if (typeof body === "object" && body !== null && "email" in body) {
    const { email } = body;
    if (typeof email === "string" && email !== "") return email;
  }
  throw APIError.fromStatus("BAD_REQUEST", {
    message: "email is required, as a string",
  });
}
