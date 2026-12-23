import { ACCESS_WRITE_SCOPE } from "../auth/scopes.js";
import { callers } from "./validation.js";
import type { OperationDoc } from "./validation.js";
import { Hono, type Context } from "hono";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  warehousePolicyInput,
  warehouseResourcesShape,
  type WarehouseResources,
} from "../services/warehouse-resources.js";

// Who may call these (requireOAuthGrant in services/warehouse-resources.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "get_warehouse_resources",
  "set_warehouse_resources",
  "reset_warehouse_resources",
);

export function warehouseResourceRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: WarehouseResources,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  const path = "/settings/warehouse-resources";
  const register = (
    method: "get" | "put" | "delete",
    operation: string,
    doc: OperationDoc,
    work: (
      principal: Awaited<ReturnType<Authenticate>>,
      c: Context<AppEnv>,
    ) => Promise<object>,
  ) => {
    routes[method](
      path,
      describeAdmin(
        operation,
        doc,
        200,
        async (c) => {
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            crossSite(c) ??
            answer(c, async () =>
              c.json(await work(principal, c), 200, {
                "cache-control": "no-store",
              }),
            )
          );
        },
        {
          response: warehouseResourcesShape,
          ...(method === "put" ? { body: warehousePolicyInput } : {}),
          ...(method === "get"
            ? {}
            : {
                scope: ACCESS_WRITE_SCOPE,
                parameters: [
                  {
                    name: "expected_revision",
                    in: "query",
                    required: true,
                    description:
                      "The revision from the warehouse resource settings read.",
                    schema: {
                      type: "string",
                      pattern: "^(0|[1-9][0-9]{0,18})$",
                    },
                  },
                ],
              }),
        },
      ),
    );
  };
  register(
    "get",
    "get_warehouse_resources",
    "Get warehouse resource limits",
    (principal, c) => service.get(principal, c.get("requestId")),
  );
  register(
    "put",
    "set_warehouse_resources",
    "Set warehouse resource limits",
    async (principal, c) =>
      service.set(
        principal,
        c.get("requestId"),
        await c.req.json().catch(() => undefined),
        c.req.query("expected_revision"),
      ),
  );
  register(
    "delete",
    "reset_warehouse_resources",
    "Reset warehouse resource limits to their defaults",
    (principal, c) =>
      service.reset(
        principal,
        c.get("requestId"),
        c.req.query("expected_revision"),
      ),
  );
  return routes;
}
