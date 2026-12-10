import { Hono, type Context, type MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  createPreferences,
  profile,
  THEME_SUGGESTION,
  themeChoice,
} from "../services/preferences.js";
import { describe, emptyQuery, jsonBody, validate } from "./validation.js";

export function meRoutes(
  authenticate: Authenticate,
  resource: Resource,
  preferences: ReturnType<typeof createPreferences>,
  crossSite: (c: Context) => Response | null,
  pageReads = 2,
) {
  const routes = new Hono<AppEnv>();
  // A browser session for both routes. Reading the profile also takes a
  // declared app's token that holds `profile`; the write stays session-only.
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
    describeRoute({ security: [{ bearerAuth: [] }, { sessionCookie: [] }] }),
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
      security: [{ sessionCookie: [] }],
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
