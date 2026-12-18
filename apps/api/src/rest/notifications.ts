import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { createNotifications, inboxAnswer } from "../services/alert-checks.js";
import { callers, describe, validate, type RestEnv } from "./validation.js";

// Who may call these (person in services/alert-checks.ts decides): a person's own browser session or the CLI, never a declared app's token.
callers(
  "own_sign_in",
  "list_notifications",
  "count_notifications",
  "read_notifications",
  "read_notification",
);
export function notificationRoutes(
  authenticate: Authenticate,
  resource: Resource,
  notifications: ReturnType<typeof createNotifications>,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/me/notifications",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe("list_notifications", "List your notifications", inboxAnswer),
    validate(
      "query",
      z.strictObject({
        unread: z.enum(["true", "false"]).optional(),
        cursor: z.uuid().optional(),
        rule: z
          .string()
          .min(1)
          .max(128)
          // Postgres holds no null character in text.
          .refine((rule) => !rule.includes("\0"), "Name a rule.")
          .optional()
          .describe("Only notifications of this rule, by its name."),
        period: z.iso
          .date()
          // Postgres has no year zero.
          .refine((day) => !day.startsWith("0000"), "Use a real year.")
          .optional()
          .describe(
            "Only notifications of the period that starts on this day.",
          ),
      }),
    ),
    (c) =>
      answer(c, async () =>
        c.json(
          await notifications.list(
            c.get("principal"),
            c.req.valid("query").unread === "true",
            c.req.valid("query").cursor,
            c.get("requestId"),
            undefined,
            undefined,
            {
              rule: c.req.valid("query").rule,
              period: c.req.valid("query").period,
            },
          ),
        ),
      ),
  );
  routes.get(
    "/me/notifications/count",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe(
      "count_notifications",
      "Count your unread notifications",
      z.object({ unread_count: z.number().int().nonnegative() }),
    ),
    (c) =>
      answer(c, async () =>
        c.json(
          await notifications.count(c.get("principal"), c.get("requestId")),
        ),
      ),
  );
  routes.post(
    "/me/notifications/read",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "read_notifications",
      "Mark all your notifications as read",
      z.object({ read: z.boolean() }),
    ),
    (c) =>
      answer(c, async () =>
        c.json(
          await notifications.readAll(c.get("principal"), c.get("requestId")),
        ),
      ),
  );
  routes.post(
    "/me/notifications/:id/read",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "read_notification",
      "Mark one notification as read",
      z.object({ read: z.boolean() }),
    ),
    validate("param", z.object({ id: z.uuid() })),
    (c) =>
      answer(c, async () =>
        c.json(
          await notifications.read(
            c.get("principal"),
            c.req.valid("param").id,
            c.get("requestId"),
          ),
        ),
      ),
  );
  return routes;
}
