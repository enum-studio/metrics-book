import { Hono } from "hono";
import { answer } from "../admin/routes.js";
import { type PreparedAnswers, preparedShape } from "../ask/prepared.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { callers, describe, emptyQuery, validate } from "./validation.js";
import type { RestEnv } from "./validation.js";

// Who may call this: any credential the resource takes, and the visitor of an
// open demo. Mounted only on such a demo, so elsewhere it answers 404. It takes
// nothing from the caller.
callers("any", "get_prepared_questions");

export function askPreparedRoutes(
  authenticate: Authenticate,
  resource: Resource,
  prepared: PreparedAnswers,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/ask-in-search/prepared",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      c.header("cache-control", "no-store");
      return next();
    },
    describe(
      "get_prepared_questions",
      "Get the questions an open demo's assistant answers",
      preparedShape,
    ),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(await prepared(c.get("principal"), c.get("requestId"))),
      ),
  );
  return routes;
}
