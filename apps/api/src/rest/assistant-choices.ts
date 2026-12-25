import { type Context, Hono } from "hono";
import { z } from "zod";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { AssistantChoices } from "../services/assistant-choices.js";
import { ServiceError } from "../services/service-error.js";

export const assistantLevel = z.enum(["off", "look", "ask"]);
const body = z.strictObject({ level: assistantLevel });
const chosen = z.strictObject({ app: z.string(), level: assistantLevel });
/** An app, a service, which share one namespace, or our own records. */
const NAME = /^(@records|[a-z][a-z0-9_]{0,126})$/u;

const invalid = (field: string, rule: string, suggestion: string) =>
  new ServiceError(
    400,
    "invalid_body",
    "The request contains an invalid input.",
    undefined,
    { field, rule, suggestion },
  );

/**
 * What a person lets one connected assistant do in one app. Their own browser session
 * alone, as services/assistant-choices.ts holds it: an assistant that could call this
 * would raise its own level.
 */
export function assistantChoiceRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: Pick<AssistantChoices, "change">,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  const path = (name: string) => ({
    in: "path" as const,
    name,
    required: true,
    schema: { type: "string" as const },
  });
  routes.put(
    "/me/connections/:id/apps/:app",
    describeAdmin(
      "choose_assistant_app",
      {
        summary: "Say what one of your assistants may do in an app",
        description:
          "`off`, `look` or `ask`, for an app, an outside service or `@records`, by the `name` that list_own_connections gives. It counts from the connection's next call. Your own signed-in browser session alone: a connector, the command line, a key and a declared app are refused.",
      },
      200,
      async (c: Context<AppEnv, "/me/connections/:id/apps/:app">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            const app = c.req.param("app");
            if (!NAME.test(app))
              throw invalid(
                "app",
                "the name of an app, a service or @records",
                "Read the names with GET /api/v1/me/connections.",
              );
            const given = body.safeParse(
              await c.req.json().catch(() => undefined),
            );
            if (!given.success)
              throw invalid(
                "level",
                "off, look or ask",
                'Send {"level": "look"}.',
              );
            return c.json(
              await service.change(
                principal,
                c.get("requestId"),
                c.req.param("id"),
                app,
                given.data.level,
              ),
              200,
              { "cache-control": "no-store" },
            );
          })
        );
      },
      {
        response: chosen,
        body,
        session: true,
        parameters: [path("id"), path("app")],
      },
    ),
  );
  return routes;
}
