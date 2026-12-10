import { z } from "zod";
import { MY_METRICS_LIMIT } from "../services/my-metrics-input.js";
import { Hono } from "hono";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import {
  myMetricsAnswer,
  myMetricsInput,
  type MyMetrics,
} from "../services/my-metrics.js";
import { callers, describe, validate, type RestEnv } from "./validation.js";

// Who may call these (services/my-metrics.ts decides): a person's own sign-in, a browser session or the CLI.
callers("own_sign_in", "my_metrics");

export function myMetricsRoutes(
  authenticate: Authenticate,
  resource: Resource,
  read: MyMetrics,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/me/metrics",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      c.header("cache-control", "no-store");
      return next();
    },
    describe(
      "my_metrics",
      "List the metrics that matter to you",
      myMetricsAnswer,
    ),
    validate(
      "query",
      myMetricsInput.extend({
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(MY_METRICS_LIMIT)
          .default(MY_METRICS_LIMIT),
      }),
    ),
    (c) =>
      answer(c, async () =>
        c.json(
          await read(
            c.get("principal"),
            c.req.valid("query"),
            c.get("requestId"),
          ),
        ),
      ),
  );
  return routes;
}
