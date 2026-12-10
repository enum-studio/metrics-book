import { Hono, type Context } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  removedSavedViewShape,
  savedViewId,
  savedViewInput,
  savedViewQuery,
  savedViewShape,
  savedViewsShape,
  type SavedViews,
} from "../services/saved-views.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
} from "./validation.js";

// Who may call these (requireOwnSignIn in services/saved-views.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "list_saved_views",
  "create_saved_view",
  "remove_saved_view",
);

/** A person's own saved views of a page: list, add and delete. */
export function savedViewRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: SavedViews,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  const noStore = { "cache-control": "no-store" };
  routes.get(
    "/me/views",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe("list_saved_views", "List your saved views", savedViewsShape),
    validate("query", savedViewQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.list(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("query").page,
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.post(
    "/me/views",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe("create_saved_view", "Create a saved view", savedViewShape),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with page_path, name and search_params.",
      'Send {"page_path":"sales/overview","name":"Nordics","search_params":{"country":["DK","SE"]}}.',
    ),
    validate("json", savedViewInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.create(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.delete(
    "/me/views/:id",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe("remove_saved_view", "Remove a saved view", removedSavedViewShape),
    validate("query", emptyQuery),
    validate("param", savedViewId),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.remove(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param"),
          ),
          200,
          noStore,
        ),
      ),
  );
  return routes;
}
