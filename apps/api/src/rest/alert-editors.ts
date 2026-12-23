import { ACCESS_WRITE_SCOPE } from "../auth/scopes.js";
import { callers } from "./validation.js";
import { Hono, type Context } from "hono";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import {
  alertEditorsInput,
  alertEditorsList,
  alertEditorsResult,
  type AlertEditors,
} from "../services/alert-editors.js";

// Who may call these (requireOAuthGrant in services/alert-editors.ts decides): a person's own browser session or the CLI.
callers("own_sign_in", "list_alert_editors", "set_alert_editors");
export function alertEditorRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: AlertEditors,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  routes.get(
    "/curation/alert-editors",
    describeAdmin(
      "list_alert_editors",
      "List who may edit team alerts",
      200,
      async (c) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          answer(c, async () =>
            c.json(await service.list(principal, c.get("requestId"))),
          )
        );
      },
      { response: alertEditorsList },
    ),
  );
  routes.post(
    "/curation/alert-editors",
    describeAdmin(
      "set_alert_editors",
      "Set who may edit team alerts",
      200,
      async (c) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            let body: unknown;
            try {
              body = JSON.parse(await c.req.text());
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
            }
            return c.json(
              await service.change(principal, c.get("requestId"), body),
            );
          })
        );
      },
      {
        response: alertEditorsResult,
        body: alertEditorsInput,
        scope: ACCESS_WRITE_SCOPE,
      },
    ),
  );
  return routes;
}
