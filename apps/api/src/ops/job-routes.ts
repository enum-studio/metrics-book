import { queueCredentialAllowed } from "../services/ops-action.js";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import { MAX_BODY_BYTES, type AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { OPS_WRITE_SCOPE } from "../auth/oauth.js";
import { bodyLimit } from "../http/body-limit.js";
import { originCheck } from "../http/origin-check.js";
import { sameOrigin } from "../http/same-origin.js";
import {
  callers,
  authMessageRefusal,
  authRefusal,
  bodyTooLargeRefusal,
  derivedErrors,
  operationDoc,
  operationScopes,
  originRefusal,
  refusal,
  uriTooLongRefusal,
} from "../rest/validation.js";
import type { OpsContext } from "../services/ops-contracts.js";
import type { OpsJobs } from "../services/ops-jobs.js";
import { ServiceError } from "../services/query.js";
import { opsEnqueueBody, opsRequest } from "./components.js";

// Who may call these (queueCredentialAllowed in services/ops-action.ts decides): a person's browser session or the CLI holding ops:write, which no other client holds.
callers("person", "ops_enqueue_job");
// Who may call these (createOpsAction in services/ops-action.ts decides): a person's session, the CLI or a service account, never a declared app or a connector.
callers("no_app", "ops_request", "ops_rollback_current");

const JOB = z.enum([
  "ops_explain",
  "ops_disk",
  "bench",
  "rollback",
  "restore_test",
]);
function invalid(field: string, rule: string, status: 400 | 403 = 400) {
  return new ServiceError(
    status,
    status === 403 ? "forbidden" : "ops_invalid_input",
    "The operational request was refused.",
    undefined,
    {
      field,
      rule,
      suggestion:
        "Use this site's API with the documented job and body fields.",
    },
  );
}
function describeJob(enqueue: boolean, current = false) {
  const json = (schema: z.ZodType) => ({
    "application/json": { schema: resolver(schema) },
  });
  const headers = {
    "X-Request-Id": {
      description: "The request's audit and log correlation id.",
      schema: { type: "string" as const },
    },
  };
  const errors = {
    400: "Invalid job, body or query parameters.",
    401: "A valid API bearer or session credential is required.",
    403: "The caller or browser origin is not allowed, or the bearer lacks ops:write (ops_scope_required).",
    404: "Missing or unavailable to this caller.",
    409: "The job is pending or required catalog evidence is stale.",
    413: "The request body exceeds 1 MiB.",
    414: "The request URL is too long.",
    429: "The request allowance or read queue is full.",
    500: "The request failed.",
    502: "A required service failed.",
    503: "Authorization, audit or evidence is unavailable; inspect an uncertain write before retrying.",
  };
  const operationId = current
    ? "ops_rollback_current"
    : enqueue
      ? "ops_enqueue_job"
      : "ops_request";
  // Queuing needs the write scope (queueCredentialAllowed below).
  if (enqueue) operationScopes.set(operationId, [OPS_WRITE_SCOPE]);
  derivedErrors.set(operationId, [409, 502]);
  return describeRoute({
    operationId,
    ...operationDoc(
      enqueue
        ? {
            summary: "Queue an operations job",
            description: "Answers 202 and runs in the isolated jobs lane.",
          }
        : current
          ? "Get the current rollback state"
          : "Get an operations request",
    ),
    security: [{ bearerAuth: [] }, { sessionCookie: [] }],
    parameters: current
      ? []
      : [
          {
            name: enqueue ? "job" : "id",
            in: "path",
            required: true,
            schema: enqueue
              ? { type: "string", enum: JOB.options }
              : { type: "string", format: "uuid" },
          },
        ],
    ...(enqueue && {
      description:
        "The job path selects its closed body: ops_explain {target}, ops_disk {}, bench {scale}, rollback {expected_run_id}, restore_test {backup_id}. Acceptance does not mean completion. Bearer tokens require ops:write in addition to metrics:read; browser sessions require Cerbos permission.",
      requestBody: { required: true, content: json(opsEnqueueBody) },
    }),
    responses: {
      [enqueue ? 202 : 200]: {
        description: current
          ? "The last confirmed serving run, or null before the first publish."
          : enqueue
            ? "The queued request."
            : "The persisted request, reauthorized for current dataset rights.",
        headers,
        content: json(
          current
            ? z.strictObject({ run_id: z.uuid().nullable() })
            : opsRequest,
        ),
      },
      ...Object.fromEntries(
        Object.entries(errors).map(([status, description]) => [
          status,
          {
            description,
            headers,
            content: json(
              status === "414"
                ? uriTooLongRefusal
                : status === "413"
                  ? z.union([refusal, bodyTooLargeRefusal])
                  : z.union([
                      refusal,
                      authRefusal,
                      authMessageRefusal,
                      originRefusal,
                    ]),
            ),
          },
        ]),
      ),
    },
  });
}
export function opsJobRoutes(
  authenticate: Authenticate,
  resource: Resource,
  sessionCookie: string,
  jobs: OpsJobs,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const { credential, context, queueSite, readSite, writeBody } = opsGuards(
    authenticate,
    resource,
    sessionCookie,
  );
  const noQuery = (c: Context<AppEnv>) => {
    if (new URL(c.req.url).search !== "")
      throw invalid("query", "No query parameters are accepted.");
  };
  routes.post("/jobs/:job", credential, describeJob(true), queueSite, (c) =>
    answer(c, async () => {
      const input = await writeBody(c);
      if (input instanceof Response) return input;
      const job = JOB.safeParse(c.req.param("job"));
      if (!job.success)
        throw invalid(
          "job",
          "Choose ops_explain, ops_disk, bench, rollback or restore_test.",
        );
      return c.json(
        await jobs.enqueue(context(c, noQuery), job.data, input.body),
        202,
      );
    }),
  );
  routes.get(
    "/rollback/current",
    credential,
    describeJob(false, true),
    readSite,
    (c) =>
      answer(c, async () =>
        c.json(await jobs.current(context(c, noQuery)), 200),
      ),
  );
  routes.get("/requests/:id", credential, describeJob(false), readSite, (c) =>
    answer(c, async () =>
      c.json(await jobs.request(context(c, noQuery), c.req.param("id")), 200),
    ),
  );
  return routes;
}

/** What every ops route that queues work, and the reads beside them, check first. */
export function opsGuards(
  authenticate: Authenticate,
  resource: Resource,
  sessionCookie: string,
) {
  const origin = originCheck(new URL(resource.url).origin, sessionCookie);
  const boundBody = bodyLimit(MAX_BODY_BYTES);
  const credential = async (c: Context<AppEnv>, next: () => Promise<void>) => {
    c.header("cache-control", "no-store");
    c.set("principal", await authenticate(c, resource));
    await next();
  };
  const context = (
    c: Context<AppEnv>,
    check?: (c: Context<AppEnv>) => void,
  ): OpsContext => ({
    principal: c.get("principal"),
    requestId: c.get("requestId"),
    validate: () => {
      const principal = c.get("principal");
      if (c.req.method === "POST" && !queueCredentialAllowed(principal))
        throw new ServiceError(
          403,
          "ops_scope_required",
          "Queuing a job requires ops:write.",
          undefined,
          {
            field: "scope",
            value: principal.scopes?.join(" "),
            rule: "API bearer tokens that queue jobs must hold ops:write.",
            suggestion:
              "Run mb login --scope 'metrics:read ops:write' and retry the ops command.",
          },
        );
      check?.(c);
    },
  });
  const refuseWith = (rule: string) => (c: Context<AppEnv>) =>
    answer(c, () => Promise.reject(invalid("origin", rule, 403)));
  const queueRule =
    "Use a same-origin browser request or an API bearer without a session cookie.";
  return {
    credential,
    context,
    queueSite: sameOrigin<AppEnv>({
      origin: new URL(resource.url).origin,
      refuse: refuseWith(queueRule),
    }),
    readSite: sameOrigin<AppEnv>({
      origin: new URL(resource.url).origin,
      navigation: true,
      refuse: refuseWith("Read ops reports from this site's own page."),
    }),
    /** The JSON of a write from this site, or the answer that refuses its size. */
    writeBody: async <Path extends string>(
      c: Context<AppEnv, Path>,
    ): Promise<{ body: unknown } | Response> => {
      // A session cookie with no Origin, which the global guard refuses too.
      if (await origin(c, async () => {}))
        throw invalid("origin", queueRule, 403);
      try {
        await boundBody(c, async () => {});
      } catch (error) {
        if (!(error instanceof HTTPException) || error.status !== 413)
          throw error;
        c.header("connection", "close");
        return c.json(
          {
            ...bodyTooLargeRefusal.parse(await error.getResponse().json()),
            field: "body",
            value: null,
            rule: `The JSON body must be at most ${String(MAX_BODY_BYTES)} bytes.`,
            suggestion: "Send a smaller JSON body.",
          },
          413,
        );
      }
      try {
        return { body: await c.req.json() };
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw invalid("body", "Send a valid JSON object.");
      }
    },
  };
}
