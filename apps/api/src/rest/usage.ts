import { Hono } from "hono";
import { z } from "zod";
import { answer, credentialRefusal } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  resourceUsage,
  resourceUsageList,
  usageKindParam,
  type ResourceUsageService,
} from "../services/resource-usage.js";
import {
  describe,
  emptyQuery,
  validate,
  type RestEnv,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "list_usage", "get_usage");

const one = z.strictObject({
  kind: usageKindParam,
  key: z.string().min(1).max(1024),
});
const listQuery = z.strictObject({ kind: usageKindParam });

/**
 * Reads of one resource, or of every visible resource of one kind. Counts
 * only: a person's id never leaves the service, and a resource the caller
 * cannot see answers 404 like a missing one.
 */
export function usageRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: ResourceUsageService,
) {
  const routes = new Hono<RestEnv>();
  const noStore = { "cache-control": "no-store" };
  routes.get(
    "/usage",
    async (c, next) => {
      const principal = await authenticate(c, resource);
      const refused = credentialRefusal(c, principal);
      if (refused) return refused;
      c.set("principal", principal);
      return next();
    },
    describe(
      "list_usage",
      "List how often resources are read",
      resourceUsageList,
    ),
    validate("query", listQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.list(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("query").kind,
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.get(
    "/usage/:kind/:key{.+}",
    async (c, next) => {
      const principal = await authenticate(c, resource);
      const refused = credentialRefusal(c, principal);
      if (refused) return refused;
      c.set("principal", principal);
      return next();
    },
    describe("get_usage", "Get how often one resource is read", resourceUsage),
    validate("query", emptyQuery),
    validate("param", one),
    (c) => {
      const { kind, key } = c.req.valid("param");
      return answer(c, async () =>
        c.json(
          await service.one(c.get("principal"), c.get("requestId"), kind, key),
          200,
          noStore,
        ),
      );
    },
  );
  return routes;
}
