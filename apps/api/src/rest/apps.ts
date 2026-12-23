import { type Context, Hono } from "hono";
import { z } from "zod";
import { answer, credentialRefusal } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { Apps } from "../services/apps.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  nameInput,
  type RestEnv,
  validate,
} from "./validation.js";

// Who may call it (ownBrowserSession in services/apps.ts decides): a person's own browser session, never one viewing as someone.
callers("session", "create_app_token");

const tokenInput = z.strictObject({
  /** The id of the person the page was drawn for, as GET /api/v1/me gives it. */
  person: z.string().min(1).max(256),
  /** The origin of the frame the token is for, as the shell gives it. */
  origin: z.string().min(1).max(512),
  /** One id for this opening of the app; the shell makes it. */
  visit: z.uuid(),
});
const tokenAnswer = z.object({
  token: z.string(),
  /** Unix seconds. */
  expires_at: z.number().int(),
  /** The permissions the person holds in the app, as the token names them. */
  permissions: z.array(z.string()),
});

/** The signed statement an app's page gets of the person in front of it. */
export function appRoutes(
  authenticate: Authenticate,
  resource: Resource,
  apps: Pick<Apps, "token">,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  routes.post(
    "/apps/:name/token",
    async (c, next) => {
      const principal = await authenticate(c, resource);
      c.set("principal", principal);
      return credentialRefusal(c, principal) ?? crossSite(c) ?? next();
    },
    describe(
      "create_app_token",
      {
        summary: "Get a token for an app on the screen",
        description:
          "For the web app's own shell. Signs who the person is and which of the app's permissions they hold, for 60 seconds and for the app's origin alone; this API takes no such token. An app the person may not open answers like one that does not exist. 409 app_changed means the person or the origin is no longer the one sent: read the shell again.",
      },
      tokenAnswer,
    ),
    validate("param", nameInput),
    validate("query", emptyQuery),
    jsonBody("Use a JSON object with person, origin and visit."),
    validate("json", tokenInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await apps.token(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").name,
            c.req.valid("json"),
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  return routes;
}
