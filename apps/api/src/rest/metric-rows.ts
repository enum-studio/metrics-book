import { Hono } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import { sameOrigin } from "../http/same-origin.js";
import { type MetricRows } from "../services/metric-rows.js";
import { rowsAnswer, rowsInput } from "../services/metric-rows-shapes.js";
import { ServiceError } from "../services/query.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  nameInput,
  type RestEnv,
  validate,
} from "./validation.js";
// Who may call this: any credential the resource takes
callers("any", "list_metric_rows");

export function metricRowsRoutes(
  authenticate: Authenticate,
  resource: Resource,
  rows: MetricRows,
) {
  const routes = new Hono<RestEnv>();
  routes.post(
    "/metrics/:name/rows",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    sameOrigin<RestEnv>({
      origin: new URL(resource.url).origin,
      refuse: (c) =>
        c.json(
          { error: "Rows can only be read from this site's own page." },
          403,
        ),
    }),
    jsonBody("Send a JSON object with the number's filters."),
    describe(
      "list_metric_rows",
      {
        summary: "List the rows behind a number",
        description:
          "Takes a metric and the filters of one of its numbers, the period included. Answers the number, whether the rows add up to it and why not, the first page of rows with the columns the project chose first, how many rows were left out as they add nothing, and a link to them as CSV; later pages come from read_query_result.",
      },
      rowsAnswer,
      200,
      [502],
    ),
    validate("param", nameInput),
    validate("query", emptyQuery),
    validate("json", rowsInput),
    (c) =>
      withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
        answer(c, async () => {
          const read = await rows
            .read(
              c.get("principal"),
              c.req.valid("param").name,
              c.req.valid("json"),
              responseSignal,
            )
            .catch((error: unknown) => {
              if (error instanceof ServiceError && error.retryAfter)
                c.header("Retry-After", String(error.retryAfter));
              throw error;
            });
          return bufferedQueryResponse(Buffer.from(JSON.stringify(read)), {
            "content-type": "application/json",
            "cache-control": "no-store",
          });
        }),
      ),
  );
  return routes;
}
