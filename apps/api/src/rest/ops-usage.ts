import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import { describe } from "./validation.js";
import { usageSchema, type OpsUsage } from "../services/ops-usage.js";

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
      const site = c.req.header("sec-fetch-site");
      const origin = c.req.header("origin");
      if (
        (site !== undefined &&
          !["same-origin", "none"].includes(site.toLowerCase())) ||
        (origin !== undefined && origin !== new URL(resource.url).origin)
      )
        return c.json(
          {
            error: "origin_refused",
            message: "Read ops reports from this site's own page.",
          },
          403,
        );
      await next();
    },
    describe("ops_usage", usageSchema),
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
