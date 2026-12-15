import { Hono, type Context, type MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import { accessVersion } from "../access/reader-shape.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  createPreferences,
  profile,
  THEME_SUGGESTION,
  themeChoice,
} from "../services/preferences.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
} from "./validation.js";

// Who may call these, as preferences.requireSession decides: the profile, a
// browser session or a declared app's token holding profile
// (viaAppWithProfile); the theme, a browser session alone.
callers("session_or_app_profile", "get_me");
callers("session", "set_preferences");

export function meRoutes(
  authenticate: Authenticate,
  resource: Resource,
  preferences: ReturnType<typeof createPreferences>,
  crossSite: (c: Context) => Response | null,
  pageReads = 2,
) {
  const routes = new Hono<AppEnv>();
  // A browser session for both routes. Reading the profile also takes a
  // declared app's token that holds `profile`; the theme takes a session alone.
  const credential =
    (read: boolean): MiddlewareHandler<AppEnv> =>
    async (c, next) => {
      const principal = await authenticate(c, resource);
      return (
        crossSite(c) ??
        answer(c, async () => {
          if (principal.kind !== "anonymous")
            await preferences.requireSession(
              principal,
              c.get("requestId"),
              read,
            );
          c.set("principal", principal);
          await next();
          return c.res;
        })
      );
    };
  routes.get(
    "/me",
    credential(true),
    describe("get_me", "Get the signed-in person's profile", profile),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          c.get("principal").kind === "anonymous"
            ? {
                kind: "anonymous" as const,
                id: "anonymous",
                email: "",
                name: "Public demo",
                theme: "system" as const,
                may_admin: false,
                may_open_secrets: false,
                access_version: accessVersion(c.get("principal")),
                ...(pageReads !== 2 && { page_read_concurrency: pageReads }),
              }
            : await preferences(c.get("principal"), c.get("requestId")),
        ),
      ),
  );
  routes.put(
    "/me/preferences",
    credential(false),
    describe("set_preferences", "Set your theme", profile),
    validate("query", emptyQuery),
    jsonBody("Use a JSON object with theme.", THEME_SUGGESTION),
    validate(
      "json",
      z.strictObject({ theme: z.unknown().optional() }),
      THEME_SUGGESTION,
    ),
    describeRoute({
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: resolver(z.strictObject({ theme: themeChoice })),
          },
        },
      },
    }),
    (c) =>
      answer(c, async () =>
        c.json(
          await preferences(c.get("principal"), c.get("requestId"), {
            theme: c.req.valid("json").theme,
          }),
        ),
      ),
  );
  return routes;
}
