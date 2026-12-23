import { teamAlertsShape, type TeamAlerts } from "../services/team-alerts.js";
import { Hono, type Context } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  personalAlertId,
  personalAlertInput,
  personalAlertLimitInput,
  personalAlertLimitShape,
  personalAlertShape,
  recipientPage,
  recipientAddress,
  recipientQuery,
  personalAlertsShape,
  removedPersonalAlertShape,
  type createPersonalAlerts,
} from "../services/personal-alerts.js";
import {
  alertResetId,
  alertResetQuery,
  alertResetShape,
} from "../services/alert-reset.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
} from "./validation.js";

// Who may call these (requireOwnAccount in services/personal-alerts.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "list_alert_recipients",
  "find_alert_recipient",
  "list_personal_alerts",
  "create_personal_alert",
  "set_personal_alert_limit",
  "remove_personal_alert",
  "reset_personal_alert",
);

export function personalAlertRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: ReturnType<typeof createPersonalAlerts>,
  crossSite: (c: Context) => Response | null,
  teams?: TeamAlerts,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/me/alert-recipients",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe(
      "list_alert_recipients",
      "List who personal alerts can be sent to",
      recipientPage,
    ),
    validate("query", recipientQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.recipients(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("query").cursor,
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  // A POST, so the address stands in no URL and no access log.
  routes.post(
    "/me/alert-recipients",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "find_alert_recipient",
      "Find who personal alerts can be sent to by their whole address",
      recipientPage,
    ),
    validate("query", emptyQuery),
    jsonBody("Use a JSON object with the email address to find."),
    validate("json", recipientAddress),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.findRecipient(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  routes.get(
    "/me/alerts",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe(
      "list_personal_alerts",
      "List personal alerts",
      personalAlertsShape.extend(teamAlertsShape.shape),
    ),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          {
            ...(await service.list(c.get("principal"), c.get("requestId"))),
            ...(teams
              ? await teams.list(c.get("principal"), c.get("requestId"))
              : { teams: [], team_alerts: [] }),
          },
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  routes.post(
    "/me/alerts",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "create_personal_alert",
      "Create a personal alert",
      personalAlertShape,
    ),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with the alert label, metric, condition and period.",
    ),
    validate("json", personalAlertInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.create(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          {
            "cache-control": "no-store",
          },
        ),
      ),
  );
  routes.patch(
    "/me/alerts/:id",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "set_personal_alert_limit",
      "Change how many messages a personal alert may send",
      personalAlertLimitShape,
    ),
    validate("query", emptyQuery),
    validate("param", personalAlertId),
    jsonBody("Use a JSON object with max_messages, or null for no limit."),
    validate("json", personalAlertLimitInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.setLimit(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param"),
            c.req.valid("json"),
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  routes.delete(
    "/me/alerts/:id",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "remove_personal_alert",
      "Remove a personal alert",
      removedPersonalAlertShape,
    ),
    validate("query", emptyQuery),
    validate("param", personalAlertId),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.remove(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param"),
          ),
          200,
          {
            "cache-control": "no-store",
          },
        ),
      ),
  );
  routes.post(
    "/me/alerts/:id/reset",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "reset_personal_alert",
      "Start a personal alert over for its current period",
      alertResetShape,
    ),
    validate("query", alertResetQuery),
    validate("param", alertResetId),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.reset(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").id,
            c.req.valid("query").dry_run === "true",
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  return routes;
}
