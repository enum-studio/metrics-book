import { callers } from "../rest/validation.js";
import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import type { AppEnv } from "../app.js";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  authRefusal,
  bodyTooLargeRefusal,
  derivedErrors,
  emptyQuery,
  refusal,
  uriTooLongRefusal,
  validate,
} from "../rest/validation.js";
import type { OpsMetrics } from "../services/ops-metrics.js";

// Who may call these (createOpsAction in services/ops-action.ts decides): a person's session, the CLI or a service account, never a declared app or a connector.
callers("no_app", "ops_metrics");

export function metricsRoutes(
  authenticate: Authenticate,
  resource: Resource,
  metrics: OpsMetrics,
) {
  const routes = new Hono<AppEnv>();
  // A GET with no body or parameter: the same rules prune its own list.
  derivedErrors.set("ops_metrics", []);
  routes.get(
    "/metrics",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describeRoute({
      operationId: "ops_metrics",
      summary: "Get the Prometheus metrics",
      description: "Answers in Prometheus text format to the monitoring key.",
      responses: {
        413: {
          description: "The request body is too large.",
          content: {
            "application/json": { schema: resolver(bodyTooLargeRefusal) },
          },
        },
        414: {
          description: "The request URL is too long.",
          content: {
            "application/json": { schema: resolver(uriTooLongRefusal) },
          },
        },
        400: {
          description: "Query parameters are not accepted.",
          content: { "application/json": { schema: resolver(refusal) } },
        },
        200: {
          description: "Bounded API measurements in Prometheus text format.",
          content: { "text/plain": { schema: { type: "string" } } },
        },
        401: {
          description: "A valid API credential is required.",
          content: { "application/json": { schema: resolver(authRefusal) } },
        },
        403: {
          description: "Requires ops/read.",
          content: { "application/json": { schema: resolver(refusal) } },
        },
        503: {
          description: "Authorization, audit or measurement is unavailable.",
          content: { "application/json": { schema: resolver(refusal) } },
        },
      },
    }),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.body(
          await metrics.render({
            principal: c.get("principal"),
            requestId: c.get("requestId"),
          }),
          200,
          {
            "content-type": "text/plain; version=0.0.4; charset=utf-8",
            "cache-control": "no-store",
          },
        ),
      ),
  );
  return routes;
}
