import { Hono } from "hono";
import { z } from "zod";
import { describeRoute, resolver } from "hono-openapi";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import {
  goalsAnswer,
  goalsInput,
  goalsCsv,
  type GoalsService,
} from "../services/goals.js";
import { describe, validate, type RestEnv, callers } from "./validation.js";
import {
  withQueryResponse,
  bufferedQueryResponse,
} from "../http/query-response.js";
// Who may call this (services/goals.ts refuses a service account): a person through any credential.
callers("person", "get_goals");

export function goalsRoutes(
  authenticate: Authenticate,
  resource: Resource,
  read: GoalsService,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/goals",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      c.header("cache-control", "no-store");
      return next();
    },
    describe("get_goals", "Get goals and their progress", goalsAnswer),
    describeRoute({
      responses: {
        200: {
          description:
            "The goal plan and governed numbers; format=csv returns its visible rows.",
          content: {
            "application/json": { schema: resolver(goalsAnswer) },
            "text/csv": { schema: resolver(z.string()) },
          },
        },
      },
    }),
    validate(
      "query",
      goalsInput.extend({
        year: z.coerce.number().int().min(1000).max(9999).optional(),
        split: z
          .union([
            goalsInput.shape.split.unwrap().element,
            goalsInput.shape.split.unwrap(),
          ])
          .optional(),
        format: z.enum(["json", "csv"]).default("json"),
      }),
    ),
    (c) =>
      withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
        answer(c, async () => {
          const { format, year, plan, period, split, sort, direction, gap } =
            c.req.valid("query");
          const result = await read(
            c.get("principal"),
            {
              year,
              plan,
              period,
              sort,
              direction,
              gap,
              split:
                split === undefined
                  ? undefined
                  : Array.isArray(split)
                    ? split
                    : [split],
            },
            c.get("requestId"),
            responseSignal,
          );
          if (format === "json") return c.json(result);
          return bufferedQueryResponse(Buffer.from(goalsCsv(result)), {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": "attachment; filename=goals.csv",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
        }),
      ),
  );
  return routes;
}
