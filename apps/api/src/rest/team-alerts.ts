import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  teamAlertInput,
  teamAlertPatch,
  teamAlertResult,
  teamAlertDelete,
  teamAlertHistory,
  teamAlertMute,
  teamAlertMuteResult,
  type TeamAlerts,
} from "../services/team-alerts.js";
import { alertResetId, alertResetShape } from "../services/alert-reset.js";
import {
  callers,
  describe,
  validate,
  jsonBody,
  type RestEnv,
} from "./validation.js";
// Who may call these (currentPerson in services/team-alerts.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "create_team_alert",
  "update_team_alert",
  "delete_team_alert",
  "reset_team_alert",
  "team_alert_history",
);

// Who may call these (currentPerson in services/team-alerts.ts decides): a person's own browser session or the CLI.
callers("own_sign_in", "mute_team_alert");
const query = z.strictObject({
  dry_run: z.enum(["true", "false"]).default("false"),
});
const path = z.strictObject({
  role: z
    .string()
    .regex(/^[a-z][a-z0-9_]*$/)
    .max(63),
  id: z.uuid(),
});
export function teamAlertRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: TeamAlerts,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return c.req.method === "GET" ? next() : (crossSite(c) ?? next());
  };
  routes.post(
    "/teams/:role/alerts",
    credential,
    describe("create_team_alert", "Create a team alert", teamAlertResult),
    validate("query", query),
    validate("param", path.omit({ id: true })),
    jsonBody("Send a team alert."),
    validate("json", teamAlertInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.change(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").role,
            null,
            c.req.valid("json"),
            "create",
            c.req.valid("query").dry_run === "true",
          ),
        ),
      ),
  );
  routes.patch(
    "/teams/:role/alerts/:id",
    credential,
    describe("update_team_alert", "Update a team alert", teamAlertResult),
    validate("query", query),
    validate("param", path),
    jsonBody("Send the changes and revision."),
    validate("json", teamAlertPatch),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.change(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").role,
            c.req.valid("param").id,
            c.req.valid("json"),
            "update",
            c.req.valid("query").dry_run === "true",
          ),
        ),
      ),
  );
  routes.delete(
    "/teams/:role/alerts/:id",
    credential,
    describe("delete_team_alert", "Delete a team alert", teamAlertDelete),
    validate("query", query.extend({ revision: z.uuid() })),
    validate("param", path),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.change(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").role,
            c.req.valid("param").id,
            { revision: c.req.valid("query").revision },
            "delete",
            c.req.valid("query").dry_run === "true",
          ),
        ),
      ),
  );
  routes.post(
    "/teams/:role/alerts/:id/reset",
    credential,
    describe(
      "reset_team_alert",
      "Start a team alert over for its current period",
      alertResetShape,
    ),
    validate("query", query),
    validate("param", path.extend(alertResetId.shape)),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.reset(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").role,
            c.req.valid("param").id,
            c.req.valid("query").dry_run === "true",
          ),
        ),
      ),
  );
  routes.get(
    "/teams/:role/alerts/:id/history",
    credential,
    describe(
      "team_alert_history",
      "Get the history of a team alert",
      z.object({ history: z.array(teamAlertHistory) }),
    ),
    validate("param", path),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.history(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").role,
            c.req.valid("param").id,
          ),
        ),
      ),
  );
  routes.put(
    "/me/team-alerts/:id/mute",
    credential,
    describe(
      "mute_team_alert",
      "Mute a team alert for yourself",
      teamAlertMuteResult,
    ),
    validate("query", query),
    validate("param", path.omit({ role: true })),
    jsonBody("Send whether to mute."),
    validate("json", teamAlertMute),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.mute(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").id,
            c.req.valid("json").muted,
            c.req.valid("query").dry_run === "true",
          ),
        ),
      ),
  );
  return routes;
}
