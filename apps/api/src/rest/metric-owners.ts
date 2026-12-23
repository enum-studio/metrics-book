import { ACCESS_WRITE_SCOPE } from "../auth/scopes.js";
import { callers, type OperationDoc } from "./validation.js";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import {
  metricFollowsAnswer,
  metricOwnerRead,
  metricOwnersPage,
  metricPeopleResult,
  ownerBody,
  type MetricOwners,
} from "../services/metric-owners.js";
import { z } from "zod";

// Who may call these (createPersonAccess in services/access-management.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "list_metric_owners",
  "get_metric_owners",
  "set_metric_owner",
  "unset_metric_owner",
  "list_metric_follows",
  "follow_metric",
  "unfollow_metric",
);
export async function metricPeopleBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json<unknown>();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // The service records malformed input through its access refusal transaction.
    return undefined;
  }
}

export function metricOwnersRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: MetricOwners,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<AppEnv>();
  function register(
    method: "get" | "put" | "delete",
    path: string,
    operation: string,
    doc: OperationDoc,
    response: z.ZodType,
    work: (
      principal: Awaited<ReturnType<Authenticate>>,
      c: Context<AppEnv>,
    ) => Promise<object>,
    body?: z.ZodType,
  ) {
    routes[method](
      path,
      describeAdmin(
        operation,
        doc,
        200,
        async (c) => {
          c.header("cache-control", "no-store");
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            (method !== "get" ? crossSite(c) : null) ??
            answer(c, async () => c.json(await work(principal, c)))
          );
        },
        {
          response,
          ...(body ? { body } : {}),
          // Naming an owner is an access change; following is a person's own.
          ...(method !== "get" && path.endsWith("/owner")
            ? { scope: ACCESS_WRITE_SCOPE }
            : {}),
          description:
            "Own live person sign-in. Hidden metrics answer not found. Assigning an owner requires metric/assign_owner and CLI access:write. Follow changes are personal settings.",
          parameters:
            path.includes(":name") || path.includes(":metric")
              ? [
                  {
                    in: "path",
                    name: path.includes(":metric") ? "metric" : "name",
                    required: true,
                    schema: { type: "string" },
                  },
                ]
              : path === "/metrics/owners"
                ? [
                    {
                      in: "query",
                      name: "limit",
                      schema: {
                        type: "integer",
                        minimum: 1,
                        maximum: 200,
                        default: 50,
                      },
                    },
                    { in: "query", name: "cursor", schema: { type: "string" } },
                  ]
                : [],
        },
      ),
    );
  }
  register(
    "get",
    "/metrics/owners",
    "list_metric_owners",
    "List metric owners",
    metricOwnersPage,
    (person, c) => service.list(person, c.get("requestId"), c.req.query()),
  );
  register(
    "get",
    "/metrics/:name/owners",
    "get_metric_owners",
    "List the owners of a metric",
    metricOwnerRead,
    (person, c) =>
      service.read(person, c.get("requestId"), c.req.param("name") ?? ""),
  );
  register(
    "put",
    "/metrics/:name/owner",
    "set_metric_owner",
    "Set a metric's owner",
    metricPeopleResult,
    async (person, c) =>
      service.assign(
        person,
        c.get("requestId"),
        c.req.param("name") ?? "",
        await metricPeopleBody(c),
      ),
    ownerBody,
  );
  register(
    "delete",
    "/metrics/:name/owner",
    "unset_metric_owner",
    "Remove a metric's owner",
    metricPeopleResult,
    (person, c) =>
      service.assign(
        person,
        c.get("requestId"),
        c.req.param("name") ?? "",
        undefined,
        true,
      ),
  );
  register(
    "get",
    "/me/follows",
    "list_metric_follows",
    "List the metrics you follow",
    metricFollowsAnswer,
    (person, c) => service.follows(person, c.get("requestId")),
  );
  register(
    "put",
    "/me/follows/:metric",
    "follow_metric",
    "Follow a metric",
    metricPeopleResult,
    (person, c) =>
      service.follow(
        person,
        c.get("requestId"),
        c.req.param("metric") ?? "",
        true,
      ),
  );
  register(
    "delete",
    "/me/follows/:metric",
    "unfollow_metric",
    "Unfollow a metric",
    metricPeopleResult,
    (person, c) =>
      service.follow(
        person,
        c.get("requestId"),
        c.req.param("metric") ?? "",
        false,
      ),
  );
  return routes;
}
