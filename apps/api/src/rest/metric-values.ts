import { type NumberBrand, type Roles } from "@metrics-book/charts";
import { Hono, type MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { sameOrigin } from "../http/same-origin.js";
import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import {
  type createMetricValuesService,
  renderValues,
} from "../services/metric-values.js";
import { ServiceError } from "../services/query.js";
import {
  describe,
  nameInput,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";

import { valuesAnswer } from "../services/metric-values-shapes.js";
// Who may call this: any credential the resource takes
callers("any", "get_metric_values");

// Whether a value is offered is the metric's own block: the service refuses with the list.
const choice = z.string().min(1).max(512);
const valuesQuery = z.strictObject({
  period: choice.optional(),
  grain: choice.optional(),
  breakdown: choice.optional(),
  member: choice.optional(),
  compare: choice.optional(),
  format: z.enum(["json", "csv", "svg", "png"]).default("json"),
});

/**
 * The cross-site refusal of every route whose answer carries metric values:
 * the values, the explain routes and the book. A person may open one by
 * hand, so their own navigation passes.
 */
export function valuesReadOrigin(resource: Resource) {
  return sameOrigin<RestEnv>({
    origin: new URL(resource.url).origin,
    navigation: true,
    refuse: (c) =>
      c.json(
        { error: "Values can only be read from this site's own page." },
        403,
      ),
  });
}

export function metricValuesRoutes(
  authenticate: Authenticate,
  resource: Resource,
  values: ReturnType<typeof createMetricValuesService>,
  roles: Roles,
  brand: NumberBrand,
) {
  const routes = new Hono<RestEnv>();
  const sameSite = valuesReadOrigin(resource);
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return sameSite(c, next);
  };
  routes.get(
    "/metrics/:name/values",
    credential,
    describe(
      "get_metric_values",
      "Get a metric's values",
      valuesAnswer,
      200,
      [502],
    ),
    describeRoute({
      responses: {
        200: {
          description:
            "The metric's numbers; format=csv their rows, format=svg or png their chart.",
          content: {
            "application/json": { schema: resolver(valuesAnswer) },
            "text/csv": { schema: resolver(z.string()) },
            "image/svg+xml": { schema: resolver(z.string()) },
            "image/png": { schema: resolver(z.string()) },
          },
        },
      },
    }),
    validate("param", nameInput),
    validate("query", valuesQuery),
    (c) =>
      withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
        answer(c, async () => {
          const { format, ...input } = c.req.valid("query");
          const read = await values
            .read(
              c.get("principal"),
              c.req.valid("param").name,
              input,
              responseSignal,
            )
            .catch((error: unknown) => {
              if (error instanceof ServiceError && error.retryAfter)
                c.header("Retry-After", String(error.retryAfter));
              throw error;
            });
          const { body, type } =
            format === "json"
              ? {
                  body: Buffer.from(JSON.stringify(read)),
                  type: "application/json",
                }
              : await renderValues(read, format, roles, brand);
          return bufferedQueryResponse(body, {
            "content-type": type,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            // An SVG opened on its own is a page of this origin: it runs nothing.
            ...(format === "svg" && {
              "content-security-policy":
                "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            }),
            ...(format === "csv" && { "content-disposition": "attachment" }),
          });
        }),
      ),
  );
  return routes;
}
