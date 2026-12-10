import { callers } from "../rest/validation.js";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { sameOrigin } from "../http/same-origin.js";
import {
  authMessageRefusal,
  authRefusal,
  bodyTooLargeRefusal,
  derivedErrors,
  type OperationDoc,
  operationDoc,
  uriTooLongRefusal,
  originRefusal,
  refusal,
} from "../rest/validation.js";
import type { OpsBudgets } from "../services/ops-budgets.js";
import type { OpsContext, OpsQuery } from "../services/ops-contracts.js";
import type { OpsHealth } from "../services/ops-health.js";
import { SINCE_HOURS } from "../services/ops-input.js";
import type { OpsQueries } from "../services/ops-queries.js";
import type { OpsWork } from "../services/ops-work.js";
import { ServiceError } from "../services/query.js";
import { z } from "zod";
import {
  opsQueriesReport,
  opsRunReport,
  opsReport,
  opsTopReport,
  opsWhoami,
} from "./components.js";

// Who may call these (createOpsAction in services/ops-action.ts decides): a person's session, the CLI or a service account, never a declared app or a connector.
callers(
  "no_app",
  "ops_check",
  "ops_diff",
  "ops_disk_report",
  "ops_doctor",
  "ops_queries",
  "ops_run",
  "ops_top",
  "ops_whoami",
);

const SINCE = {
  name: "since",
  in: "query" as const,
  schema: {
    type: "string" as const,
    pattern: SINCE_HOURS.source,
    default: "24h",
  },
};
const UUID = "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\\s\\S])";
const SHA = "^(?:[0-9a-f]{40}|[0-9a-f]{64})(?![\\s\\S])";
function describeRead(
  operationId: string,
  doc: OperationDoc,
  pathParameter?: "id" | "sha" | "request_id",
) {
  const json = (schema: z.ZodType) => ({
    "application/json": { schema: resolver(schema) },
  });
  const headers = {
    "X-Request-Id": {
      description: "The request's audit and log correlation id.",
      schema: { type: "string" as const },
    },
  };
  const error = (description: string, schema: z.ZodType = refusal) => ({
    description,
    headers,
    content: json(schema),
  });
  // These reads list the 409 and 502 their services answer themselves.
  derivedErrors.set(operationId, [409, 502]);
  return describeRoute({
    operationId,
    ...operationDoc(doc),
    // The document's own list comes from the resource (openapi-contract.ts);
    // this one is what the route declares on its own.
    security: [{ bearerAuth: [] }, { sessionCookie: [] }],
    parameters: [
      ...(pathParameter === undefined
        ? []
        : [
            {
              name: pathParameter,
              in: "path" as const,
              required: true,
              schema: {
                type: "string" as const,
                pattern:
                  pathParameter === "sha"
                    ? SHA
                    : operationId === "ops_run"
                      ? `(?:^last_passed(?![\\s\\S])|${UUID})`
                      : UUID,
              },
            },
          ]),
      ...(["ops_top", "ops_queries"].includes(operationId) ? [SINCE] : []),
      ...(operationId === "ops_top"
        ? [
            {
              name: "sort",
              in: "query" as const,
              schema: {
                type: "string" as const,
                enum: ["wall", "cpu", "memory"],
                default: "wall",
              },
            },
          ]
        : []),
      ...(operationId === "ops_queries"
        ? [
            {
              name: "slow",
              in: "query" as const,
              schema: {
                type: "string" as const,
                enum: ["true", "false"],
                default: "false",
              },
            },
          ]
        : []),
    ],
    responses: {
      200: {
        description:
          operationId === "ops_whoami"
            ? "The authenticated caller's id, kind and roles."
            : "The authorized report, including observations and failed checks.",
        headers,
        content: json(
          operationId === "ops_top"
            ? opsTopReport
            : operationId === "ops_queries"
              ? opsQueriesReport
              : operationId === "ops_whoami"
                ? opsWhoami
                : operationId === "ops_run"
                  ? opsRunReport
                  : opsReport,
        ),
      },
      400: error("Invalid, repeated or unknown input."),
      401: error(
        "A valid API bearer or session credential is required.",
        authRefusal,
      ),
      403: error(
        "Ops read permission and an allowed request origin are required.",
        z.union([refusal, authRefusal, originRefusal]),
      ),
      404: error("Missing or unavailable to this caller."),
      409: error("Required completed evidence is unavailable."),
      429: error(
        "The request limit was reached.",
        z.union([refusal, authMessageRefusal]),
      ),
      413: error("The request body is too large.", bodyTooLargeRefusal),
      414: error("The request URL is too long.", uriTooLongRefusal),
      500: error("The request failed.", z.union([refusal, authRefusal])),
      502: error("A required service failed."),
      503: error(
        "Authorization, audit or evidence is unavailable.",
        z.union([refusal, authMessageRefusal]),
      ),
    },
  });
}

/**
 * The cross-site refusal of the ops reports, `mb ops` and the ops screen
 * alike. A person may open one by hand, so their own navigation passes.
 */
export function opsReadOrigin(resource: Resource) {
  return sameOrigin<AppEnv>({
    origin: new URL(resource.url).origin,
    navigation: true,
    refuse: (c) =>
      c.json(
        {
          error: "origin_refused",
          message: "Read ops reports from this site's own page.",
        },
        403,
      ),
  });
}

export function opsReadRoutes(
  authenticate: Authenticate,
  resource: Resource,
  services: {
    work: OpsWork;
    queries: OpsQueries;
    budgets: OpsBudgets;
    health: OpsHealth;
  },
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const query = (c: Context<AppEnv>): OpsQuery =>
    new Map(Object.entries(c.req.queries()));
  const context = (c: Context<AppEnv>, acceptsQuery = false): OpsContext => ({
    principal: c.get("principal"),
    requestId: c.get("requestId"),
    ...(!acceptsQuery && {
      validate: () => {
        const entry = query(c).entries().next().value;
        if (entry)
          throw new ServiceError(
            400,
            "ops_invalid_input",
            "The request contains an invalid input.",
            undefined,
            {
              field: entry[0],
              value: JSON.stringify(entry[1]).slice(0, 120),
              rule: "No query parameters are accepted.",
              suggestion: "Remove the query parameters and retry.",
            },
          );
      },
    }),
  });
  const sameSite = opsReadOrigin(resource);
  const credential: MiddlewareHandler<AppEnv> = async (c, next) => {
    c.header("cache-control", "no-store");
    c.set("principal", await authenticate(c, resource));
    return sameSite(c, next);
  };
  const result = async <T extends object>(
    c: Context<AppEnv>,
    work: () => Promise<T>,
  ) =>
    answer(c, async () => {
      const report = await work();
      return c.json(report, 200, { "cache-control": "no-store" });
    });
  routes.get(
    "/top",
    credential,
    describeRead("ops_top", "List the heaviest work"),
    (c) => result(c, () => services.work.top(context(c, true), query(c))),
  );
  routes.get(
    "/runs/:id",
    credential,
    describeRead("ops_run", "Get a pipeline run", "id"),
    (c) => result(c, () => services.work.run(context(c), c.req.param("id"))),
  );
  routes.get(
    "/queries",
    credential,
    describeRead("ops_queries", "List recent queries"),
    (c) =>
      result(c, () => services.queries.queries(context(c, true), query(c))),
  );
  routes.get(
    "/diff/:sha",
    credential,
    describeRead("ops_diff", "Get the diff of a revision", "sha"),
    (c) => result(c, () => services.work.diff(context(c), c.req.param("sha"))),
  );
  routes.get(
    "/doctor",
    credential,
    describeRead("ops_doctor", "Run the doctor checks"),
    (c) => result(c, () => services.health.doctor(context(c))),
  );
  routes.get(
    "/whoami",
    credential,
    describeRead("ops_whoami", "Get the identity and roles the API sees"),
    (c) => result(c, () => services.health.whoami(context(c))),
  );
  routes.get(
    "/check",
    credential,
    describeRead("ops_check", "Check the project against its budgets"),
    (c) => result(c, () => services.budgets.check(context(c))),
  );
  routes.get(
    "/disk/:request_id",
    credential,
    describeRead("ops_disk_report", "Get a disk report", "request_id"),
    (c) =>
      result(c, () =>
        services.health.disk(context(c), c.req.param("request_id")),
      ),
  );
  return routes;
}
