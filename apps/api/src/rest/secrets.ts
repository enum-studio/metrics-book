import { type Context, Hono } from "hono";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Principal } from "../access/principal.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { SECRETS_READ_SCOPE } from "../auth/client-ids.js";
import { secretHints, secretList, type Secrets } from "../services/secrets.js";
import { callers } from "./validation.js";

// Who may call these (secretsRefusal in services/secrets.ts decides): a person's
// own browser session, and for the names the CLI holding secrets:read.
callers("own_sign_in", "list_secrets");
callers("session", "read_secret_hints");

/**
 * GET /api/v1/admin/secrets and /api/v1/admin/secrets/hints. Two routes, so the
 * names read never selects a hint, and neither takes a name, so no answer tells
 * whether a guessed one exists.
 */
export function secretRoutes(
  authenticate: Authenticate,
  resource: Resource,
  secrets: Pick<Secrets, "list" | "hints">,
  crossSite: (c: Context) => Response | null,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const handle =
    (read: (principal: Principal, requestId: string) => Promise<object>) =>
    async (c: Context<AppEnv>) => {
      const principal = await authenticate(c, resource);
      return (
        credentialRefusal(c, principal) ??
        crossSite(c) ??
        answer(c, async () =>
          c.json(await read(principal, c.get("requestId")), 200, {
            "cache-control": "no-store",
          }),
        )
      );
    };
  routes.get(
    "/secrets",
    describeAdmin(
      "list_secrets",
      "List the stack's secrets by name and state",
      200,
      handle(secrets.list),
      {
        response: secretList,
        scope: SECRETS_READ_SCOPE,
        description:
          "A person with the open permission on secrets gets the counts and when each container last reported, and a row for each secret they may list. No value and no hint is ever in it. Takes the person's own browser session, or the CLI with secrets:read, which the device flow grants for at most one hour with no refresh. A report can be forged by a process that holds the jobs database login, so show the states to people and let nothing act on them.",
      },
    ),
  );
  routes.get(
    "/secrets/hints",
    describeAdmin(
      "read_secret_hints",
      "Get the last four characters of secrets",
      200,
      handle(secrets.hints),
      {
        response: secretHints,
        description:
          "For each secret the person may see hints of: the last four characters of the value in each container that may show them, or an empty list where there is no hint to show. Containers can hold different values, so their hints can differ. Takes the person's own browser session alone: no token reads a hint.",
      },
    ),
  );
  return routes;
}
