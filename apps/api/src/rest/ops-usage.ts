import { callers } from "./validation.js";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import { opsReadOrigin } from "../ops/read-routes.js";
import { describe } from "./validation.js";
import { usageSchema, type OpsUsage } from "../services/ops-usage.js";

// Who may call these (createOpsAction in services/ops-action.ts decides): a person's session, the CLI or a service account, never a declared app or a connector.
callers("no_app", "ops_usage");

export function opsUsageRoutes(
  authenticate: Authenticate,
  resource: Resource,
  usage: OpsUsage,
) {
  const routes = new Hono<AppEnv>();
  routes.get(
    "/usage",
    async (c, next) => {
      c.header("cache-control", "no-store");
      c.set("principal", await authenticate(c, resource));
      await next();
    },
    opsReadOrigin(resource),
    describe("ops_usage", "Get usage over a range", usageSchema),
    describeRoute({
      security: [{ bearerAuth: [] }, { sessionCookie: [] }],
      parameters: [
        {
          name: "range",
          in: "query",
          schema: {
            type: "string",
            enum: ["24h", "7d", "31d"],
            default: "24h",
          },
        },
      ],
    }),
    (c) =>
      answer(c, async () =>
        c.json(
          await usage.get(
            { principal: c.get("principal"), requestId: c.get("requestId") },
            new Map(Object.entries(c.req.queries())),
          ),
        ),
      ),
  );
  return routes;
}
