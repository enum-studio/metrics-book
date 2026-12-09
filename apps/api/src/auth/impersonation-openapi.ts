import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { grantShape } from "../access/database-access.js";
import {
  authRefusal,
  authMessageRefusal,
  bodyTooLargeRefusal,
  originRefusal,
  refusal,
  uriTooLongRefusal,
} from "../rest/validation.js";
import {
  impersonationStartBody,
  impersonationStopBody,
} from "./impersonation.js";

const identity = z.object({ id: z.string(), email: z.string() });
const context = z
  .union([
    z.null(),
    z.object({ ended: z.literal(true), id: z.string() }),
    z.object({
      actor: identity,
      target: identity,
      remaining_seconds: z.number().int().nonnegative(),
      principal: grantShape.extend({
        kind: z.literal("person"),
        id: z.string(),
        via: z.literal("browser"),
        client_id: z.null(),
        connection: z.object({ kind: z.literal("session"), id: z.string() }),
        impersonation: z.object({
          id: z.string(),
          actor_person_id: z.string(),
          actor_session_id: z.string(),
          expires_at: z.iso.datetime(),
        }),
      }),
    }),
  ])
  .meta({ id: "ImpersonationContext" });
const coded = (codes: [string, ...string[]], id: string) =>
  z.object({ code: z.enum(codes), message: z.string() }).meta({ id });
const readOnly = z
  .object({
    error: z.literal("forbidden"),
    code: z.literal("access.impersonation_read_only"),
  })
  .meta({ id: "ImpersonationReadOnlyRefusal" });
const unavailable = z
  .object({ unavailable: z.literal(true) })
  .meta({ id: "ImpersonationUnavailableRefusal" });
const rateLimited = z
  .object({
    error: z.literal("rate_limited").optional(),
    message: z.string(),
    retry_after: z.number().int().optional(),
  })
  .meta({ id: "ImpersonationRateLimitRefusal" });
const response = (schema: z.ZodType, description: string) => ({
  description,
  content: { "application/json": { schema: resolver(schema) } },
});

// Better Auth handles these routes; this registration supplies only generator metadata.
export function impersonationRouteSchemas() {
  const routes = new Hono();
  for (const [action, method, body, result] of [
    [
      "start",
      "POST",
      impersonationStartBody,
      z.object({ started: z.literal(true) }),
    ],
    [
      "stop",
      "POST",
      impersonationStopBody.unwrap(),
      z.object({
        return_to: z
          .string()
          .describe(
            "Where the browser goes: the landing a sign-in uses (the home, the first served section or /signed-in), or /sign-in.",
          ),
      }),
    ],
    ["context", "GET", undefined, context],
  ] as const) {
    routes.on(
      method,
      `/impersonation/${action}`,
      describeRoute({
        operationId: `${action}_impersonation`,
        description:
          "Browser only. Requires signed session cookies; Authorization headers are refused. POST requests require same-origin CSRF admission. Impersonation is read only and ends within 15 minutes.",
        security: [{ sessionCookie: [] }],
        ...(body === undefined
          ? {}
          : {
              requestBody: {
                required: action === "start",
                content: {
                  "application/json": {
                    schema: resolver(body),
                  },
                },
              },
            }),
        responses: {
          200: response(result, "The browser impersonation state."),
          400: response(
            coded(
              ["VALIDATION_ERROR", "BAD_REQUEST"],
              "ImpersonationInputRefusal",
            ),
            "Invalid JSON or request body.",
          ),
          401: response(
            authRefusal,
            "Missing or expired cookie session, or missing stop context. Empty body from Better Auth; anonymous credential preflight returns unauthorized for an Authorization header it cannot verify.",
          ),
          403: response(
            z.union([
              originRefusal,
              authRefusal,
              readOnly,
              coded(
                [
                  "access.impersonation_read_only",
                  "INVALID_ORIGIN",
                  "MISSING_OR_NULL_ORIGIN",
                  "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
                ],
                "ImpersonationForbiddenRefusal",
              ),
            ]),
            "An Authorization header on an impersonation route (empty body from Better Auth), origin or CSRF refused, actor cannot impersonate, nested impersonation, ended context, or credential preflight forbidden.",
          ),
          ...(action === "start"
            ? {
                404: response(
                  coded(["not_found"], "ImpersonationTargetRefusal"),
                  "Target missing, inactive, or has admin permissions. May have an empty body if the user no longer exists.",
                ),
              }
            : {}),
          413: response(bodyTooLargeRefusal, "Request body too large."),
          414: response(uriTooLongRefusal, "Request URL too long."),
          415: response(
            coded(["UNSUPPORTED_MEDIA_TYPE"], "ImpersonationMediaRefusal"),
            "Unsupported request content type.",
          ),
          429: response(
            z.union([rateLimited, refusal]),
            "Request limit reached: rate_limited, demo_rate_limited, demo_auth_limited, or demo_busy. Retry-After gives seconds to wait; a stop handled directly by the guard may retain Better Auth's message-only body and X-Retry-After header.",
          ),
          500: response(authRefusal, "Unexpected failure: internal."),
          503: response(
            z.union([
              authRefusal,
              authMessageRefusal,
              refusal,
              unavailable,
              coded(["unavailable"], "ImpersonationAuditRefusal"),
            ]),
            "Policy, audit, or credential service unavailable: unavailable. Anonymous disk admission: demo_disk_low.",
          ),
        },
      }),
    );
  }
  return routes;
}
