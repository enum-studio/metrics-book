import { Hono, type Context } from "hono";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import {
  createNotificationSettings,
  notificationSettingsInput,
  notificationSettingsShape,
} from "../services/notification-settings.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
} from "./validation.js";

// Who may call these (services/notification-settings.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "get_notification_settings",
  "set_notification_settings",
);
export function notificationSettingsRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: ReturnType<typeof createNotificationSettings>,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/me/notification-settings",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe(
      "get_notification_settings",
      "Get your notification settings",
      notificationSettingsShape,
    ),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(await service.get(c.get("principal"), c.get("requestId"))),
      ),
  );
  routes.put(
    "/me/notification-settings",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "set_notification_settings",
      "Set your notification settings",
      notificationSettingsShape,
    ),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with notification settings.",
      "Read your current notification settings first.",
    ),
    validate("json", notificationSettingsInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.set(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
        ),
      ),
  );
  return routes;
}
