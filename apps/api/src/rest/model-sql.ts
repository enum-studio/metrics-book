import { Hono } from "hono";
import { z } from "zod";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import type { createModelSqlService } from "../services/model-sql.js";
import {
  describe,
  emptyQuery,
  validate,
  type RestEnv,
  callers,
} from "./validation.js";
// Who may call this: any credential the resource takes
callers("any", "get_model_sql");

const modelInput = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u),
});
const modelSqlAnswer = z.object({
  name: z.string(),
  git_sha: z.string(),
  raw_code: z.string().nullable(),
  compiled_code: z.string().nullable(),
});

export function modelSqlRoutes(
  authenticate: Authenticate,
  resource: Resource,
  modelSql: ReturnType<typeof createModelSqlService>,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/catalog/models/:name/sql",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe("get_model_sql", "Get a model's SQL", modelSqlAnswer),
    validate("param", modelInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const result = await modelSql(
          c.get("principal"),
          c.req.valid("param").name,
          c.get("requestId"),
        );
        return c.json(result, 200, {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
      }),
  );
  return routes;
}
