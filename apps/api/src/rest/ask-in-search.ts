import { Hono, type Context } from "hono";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import {
  askLimitChangeInput,
  askLimitsShape,
  askOwnUseShape,
  type AskLimits,
} from "../ask/limits.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { LIMITS_WRITE_SCOPE } from "../auth/scopes.js";
import { callers } from "./validation.js";

// Who may call these (createAskLimits in ask/limits.ts decides): a person's
// own browser session or the CLI. Mounted only where a project turns Ask AI
// on, so elsewhere they answer 404.
callers("own_sign_in", "get_ask_use", "get_ask_limits", "set_ask_limits");

export function askInSearchRoutes(
  authenticate: Authenticate,
  resource: Resource,
  limits: AskLimits,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  const handle =
    (
      work: (
        principal: Awaited<ReturnType<Authenticate>>,
        c: Context<AppEnv>,
      ) => Promise<object>,
    ) =>
    async (c: Context<AppEnv>) => {
      const principal = await authenticate(c, resource);
      return (
        credentialRefusal(c, principal) ??
        crossSite(c) ??
        answer(c, async () =>
          c.json(await work(principal, c), 200, {
            "cache-control": "no-store",
          }),
        )
      );
    };
  routes.get(
    "/ask-in-search/use",
    describeAdmin(
      "get_ask_use",
      "Get your own use of Ask AI this month",
      200,
      handle((principal, c) => limits.ownUse(principal, c.get("requestId"))),
      { response: askOwnUseShape },
    ),
  );
  routes.get(
    "/ask-in-search/limits",
    describeAdmin(
      "get_ask_limits",
      "Get the limits of AI spend and what has been spent",
      200,
      handle((principal, c) => limits.get(principal, c.get("requestId"))),
      { response: askLimitsShape },
    ),
  );
  routes.put(
    "/ask-in-search/limits",
    describeAdmin(
      "set_ask_limits",
      "Change the limits of AI spend",
      200,
      handle(async (principal, c) =>
        limits.set(
          principal,
          c.get("requestId"),
          await c.req.json().catch(() => undefined),
        ),
      ),
      {
        response: askLimitsShape,
        body: askLimitChangeInput,
        scope: LIMITS_WRITE_SCOPE,
      },
    ),
  );
  return routes;
}
