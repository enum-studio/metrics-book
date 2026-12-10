import { callers } from "./validation.js";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../app.js";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  usageReport,
  type UsageReportService,
} from "../services/usage-report.js";

// Who may call these (createAdminActions in services/admin-action.ts decides): a person's own browser session or the CLI, never a service account or another client.
callers("own_sign_in", "get_usage_report");

/**
 * GET /api/v1/admin/usage: the Usage report for admins. The service asks
 * Cerbos (admin read_audit, a person, never impersonated) and audits it.
 */
export function usageReportRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: UsageReportService,
  crossSite: (c: Context) => Response | null,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.get(
    "/usage",
    describeAdmin(
      "get_usage_report",
      "Get the usage report",
      200,
      async (c: Context<AppEnv, "/usage">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () =>
            c.json(
              await service.read(
                principal,
                c.get("requestId"),
                new Map(Object.entries(c.req.queries())),
              ),
              200,
              { "cache-control": "no-store" },
            ),
          )
        );
      },
      {
        response: usageReport,
        description:
          "Admins only (a person with read_audit, not impersonating). Counts only; no person is named.",
        parameters: [
          {
            in: "query",
            name: "range",
            schema: {
              type: "string",
              enum: ["7d", "30d", "90d"],
              default: "30d",
            },
          },
        ],
      },
    ),
  );
  return routes;
}
