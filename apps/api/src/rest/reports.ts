import type { NumberBrand } from "@metrics-book/charts";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { reportAction } from "../access/report-catalog.js";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { linkTarget } from "../services/links.js";
import type { createReportService } from "../services/reports.js";
import {
  describe,
  emptyQuery,
  reportInput,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "list_reports", "get_report_definition", "get_report");

const reportAnswer = z.object({
  path: z.string(),
  label: z.string(),
  description: z.string(),
  link: z.string().nullable(),
  link_target: linkTarget,
  answers: z.string(),
  datasets: z.array(z.string()),
  metrics: z.array(z.string()),
  audience: z.array(z.string()),
  /** Left out where it is an address this caller may not be given. */
  owner: z.string().optional(),
  endorsed: z.boolean(),
  labels: z.array(z.string()).optional(),
  order: z.number().nullable().optional(),
  og_image: z.string().nullable(),
  folder: z.object({ path: z.string(), label: z.string(), order: z.number() }),
});
export function reportRoutes(
  authenticate: Authenticate,
  resource: Resource,
  reports: ReturnType<typeof createReportService>,
  brand: NumberBrand,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  routes.get(
    "/reports",
    credential,
    describe("list_reports", "List reports", z.array(reportAnswer)),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(await reports.listReports(c.get("principal"))),
      ),
  );
  routes.get(
    "/reports/:path{.+\\.html}/definition",
    credential,
    describe(
      "get_report_definition",
      "Get a report's definition",
      z.object({
        path: z.string(),
        html: z.string(),
        brand: z.object({ locale: z.string(), currency: z.string() }),
        actions: z.array(reportAction).optional(),
        records: z.array(z.string()).optional(),
        link: z.string().optional(),
        links: z.array(z.string()).optional(),
      }),
    ),
    validate("param", reportInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json({
          ...(await reports.getDefinition(
            c.get("principal"),
            c.req.valid("param").path,
            c.get("requestId"),
          )),
          brand: { locale: brand.locale, currency: brand.currency },
        }),
      ),
  );
  routes.get(
    "/reports/:path{.+\\.html}",
    credential,
    describe("get_report", "Get a report", reportAnswer),
    validate("param", reportInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await reports.getReport(
            c.get("principal"),
            c.req.valid("param").path,
          ),
        ),
      ),
  );
  return routes;
}
