import { ACCESS_WRITE_SCOPE } from "../auth/oauth.js";
import { callers } from "../rest/validation.js";
import { type Context, type Input, Hono } from "hono";
import { describeRoute, resolver, uniqueSymbol } from "hono-openapi";
import { z } from "zod";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  authMessageRefusal,
  authRefusal,
  bodyTooLargeRefusal,
  derivedErrors,
  SESSION_ONLY,
  operationScopes,
  type OperationDoc,
  operationDoc,
  originRefusal,
  refusal,
  uriTooLongRefusal,
} from "../rest/validation.js";
import { loggedRefusal } from "../http/refusal-log.js";
import { ServiceError } from "../services/query.js";
import type { ServiceAccountKeys } from "../services/service-account-keys.js";
import {
  addedKey,
  apiKeyBody,
  createdApiKey,
  publicJwk,
  revokedApiKey,
  revokedKey,
} from "./shapes.js";

// Who may call these (createAdminActions in services/admin-action.ts decides): a person's own browser session or the CLI, never a service account or another client.
callers(
  "own_sign_in",
  "add_service_account_key",
  "revoke_service_account_key",
  "create_service_account_api_key",
  "revoke_service_account_api_key",
);

/** An anonymous principal has the same response as an absent credential. */
export function credentialRefusal(
  c: Context<AppEnv>,
  principal: { kind: string },
): Response | null {
  return principal.kind === "person" || principal.kind === "service_account"
    ? null
    : c.json({ error: "unauthorized" }, 401);
}

/**
 * Runs the work and answers a ServiceError as {error, message, field, value,
 * rule, suggestion}, null where unknown, so a caller always finds the same six
 * keys; anything else is not ours to answer.
 */
export async function answer<Path extends string, Data extends Input>(
  c: Context<AppEnv, Path, Data>,
  work: () => Promise<Response>,
) {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    if (loggedRefusal(error)) c.set("refusal", error);
    if (error.retryAfter !== undefined)
      c.header("Retry-After", String(error.retryAfter));
    return c.json(
      {
        error: error.code,
        message: error.message,
        field: error.field,
        value: error.value,
        rule: error.rule,
        suggestion: error.suggestion,
        ...(error.team !== undefined && { team: error.team }),
        ...(error.apart !== undefined && { apart: error.apart }),
        ...(error.detail !== undefined && { detail: error.detail }),
        ...(error.row !== undefined && { row: error.row }),
        ...(error.columns !== undefined && { columns: error.columns }),
      },
      error.status,
      { "cache-control": "no-store" },
    );
  }
}

export function describeAdmin<Path extends string>(
  operationId: string,
  doc: OperationDoc,
  success: 200 | 201 | 202,
  handler: (c: Context<AppEnv, Path>) => Promise<Response>,
  schemas?: {
    response: z.ZodType;
    /** What the success answer is sent as, where it is not application/json. */
    mediaType?: string;
    body?: z.ZodType;
    parameters?: Parameters<typeof describeRoute>[0]["parameters"];
    session?: boolean;
    /** The restricted scope the service checks, besides the resource's own. */
    scope?: string;
    description?: string;
    /** The route answers 501 for a target it does not send to yet. */
    notImplemented?: boolean;
    accepted?: boolean;
  },
): (c: Context<AppEnv, Path>) => Promise<Response> {
  const errors = (description: string, schema: z.ZodType) => ({
    description,
    content: { "application/json": { schema: resolver(schema) } },
  });
  derivedErrors.set(operationId, []);
  if (schemas?.scope !== undefined)
    operationScopes.set(operationId, [schemas.scope]);
  const description = describeRoute({
    operationId,
    ...operationDoc(doc),
    ...(schemas?.description === undefined
      ? {}
      : { description: schemas.description }),
    ...(schemas?.session === true && { security: SESSION_ONLY }),
    ...(schemas?.parameters !== undefined && {
      parameters: schemas.parameters,
    }),
    ...(schemas?.body !== undefined && {
      requestBody: {
        required: !schemas.body.safeParse(undefined).success,
        content: { "application/json": { schema: resolver(schemas.body) } },
      },
    }),
    responses: {
      [success]: {
        description:
          success === 202
            ? "Queued for the isolated jobs lane."
            : "The authorized result.",
        ...(schemas?.response !== undefined && {
          content: {
            [schemas.mediaType ?? "application/json"]: {
              schema: resolver(schemas.response),
            },
          },
        }),
      },
      ...(schemas?.accepted === true && {
        202: {
          description: "Queued for the isolated jobs lane.",
          content: {
            "application/json": { schema: resolver(schemas.response) },
          },
        },
      }),
      400: errors("The request is invalid.", refusal),
      413: errors("The request body is too large.", bodyTooLargeRefusal),
      414: errors("The request URL is too long.", uriTooLongRefusal),
      401: errors("A valid API credential is required.", authRefusal),
      403: errors(
        "The caller is not allowed.",
        z.union([refusal, authRefusal, originRefusal]),
      ),
      404: errors("Missing or unavailable to this caller.", refusal),
      409: errors("The request conflicts with current state.", refusal),
      429: errors(
        "The request limit was reached.",
        z.union([refusal, authMessageRefusal]),
      ),
      500: errors("The request failed.", z.union([refusal, authRefusal])),
      ...(schemas?.notImplemented === true && {
        501: errors("The target is not sent to yet.", refusal),
      }),
      502: errors("A required service failed.", refusal),
      503: errors(
        "A required service is unavailable.",
        z.union([refusal, authMessageRefusal]),
      ),
    },
  });
  // Keeping the metadata on one handler preserves the route table's one entry per operation.
  Object.defineProperty(handler, uniqueSymbol, {
    value: Reflect.get(description, uniqueSymbol),
  });
  return handler;
}

/**
 * /api/v1/admin: thin adapters over the key service, which asks Cerbos and
 * writes the audit rows. Each route checks its own credential first. A
 * refusal is a stable code and what to do next (see answer).
 */
export function adminRoutes(
  authenticate: Authenticate,
  resource: Resource,
  keys: ServiceAccountKeys,
  /** The answer to a request a browser made from another site, or null (app.ts). */
  crossSite: (c: Context) => Response | null,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.post(
    "/service-accounts/:name/keys",
    describeAdmin(
      "add_service_account_key",
      "Add a public key to a service account",
      201,
      async (c: Context<AppEnv, "/service-accounts/:name/keys">) => {
        const principal = await authenticate(c, resource);
        const refusal = crossSite(c);
        if (refusal !== null) return refusal;
        return answer(c, async () => {
          const body: unknown = await c.req.json().catch(() => undefined);
          const added = await keys.add(
            principal,
            c.get("requestId"),
            c.req.param("name"),
            body,
          );
          return c.json(added, 201, { "cache-control": "no-store" });
        });
      },
      { response: addedKey, body: publicJwk, scope: ACCESS_WRITE_SCOPE },
    ),
  );

  routes.delete(
    "/service-accounts/:name/keys/:kid",
    describeAdmin(
      "revoke_service_account_key",
      "Revoke a service account public key",
      200,
      async (c: Context<AppEnv, "/service-accounts/:name/keys/:kid">) => {
        const principal = await authenticate(c, resource);
        const refusal = crossSite(c);
        if (refusal !== null) return refusal;
        return answer(c, async () =>
          c.json(
            await keys.revoke(
              principal,
              c.get("requestId"),
              c.req.param("name"),
              c.req.param("kid"),
            ),
            200,
            { "cache-control": "no-store" },
          ),
        );
      },
      { response: revokedKey, scope: ACCESS_WRITE_SCOPE },
    ),
  );

  // The only answer that ever holds an API key: shown once, never stored.
  routes.post(
    "/service-accounts/:name/api-keys",
    describeAdmin(
      "create_service_account_api_key",
      {
        summary: "Create an API key for a service account",
        description:
          "The secret is in this answer only. The API stores a digest.",
      },
      201,
      async (c: Context<AppEnv, "/service-accounts/:name/api-keys">) => {
        const principal = await authenticate(c, resource);
        const refusal = crossSite(c);
        if (refusal !== null) return refusal;
        return answer(c, async () => {
          const created = await keys.createApiKey(
            principal,
            c.get("requestId"),
            c.req.param("name"),
            await c.req.text(),
          );
          return c.json(created, 201, { "cache-control": "no-store" });
        });
      },
      { response: createdApiKey, body: apiKeyBody, scope: ACCESS_WRITE_SCOPE },
    ),
  );

  routes.delete(
    "/service-accounts/:name/api-keys/:id",
    describeAdmin(
      "revoke_service_account_api_key",
      "Revoke a service account API key",
      200,
      async (c: Context<AppEnv, "/service-accounts/:name/api-keys/:id">) => {
        const principal = await authenticate(c, resource);
        const refusal = crossSite(c);
        if (refusal !== null) return refusal;
        return answer(c, async () =>
          c.json(
            await keys.revokeApiKey(
              principal,
              c.get("requestId"),
              c.req.param("name"),
              c.req.param("id"),
            ),
            200,
            { "cache-control": "no-store" },
          ),
        );
      },
      { response: revokedApiKey, scope: ACCESS_WRITE_SCOPE },
    ),
  );

  return routes;
}
