import { LABEL_NAME } from "../access/labels.js";
import { engineDetailShape } from "../semantic/engine-errors.js";
import { queryTransforms } from "../semantic/query-input.js";
import { shownRow } from "../services/action-row-shown.js";
import { SERVICE_CODES } from "../services/codes.js";
import { inputEcho } from "../services/input-echo.js";
import type { Context, MiddlewareHandler } from "hono";
import { describeRoute, resolver, validator } from "hono-openapi";
import { z } from "zod";
import type { AppEnv } from "../app.js";
import { DEFAULT_DEPTH, MAX_DEPTH } from "../services/catalog.js";
import { DIRECTIONS, LEVELS } from "../services/catalog-shapes.js";
import { ROW_CAP } from "../semantic/engine.js";
import {
  MODEL_FILTERS,
  MODEL_LIST_DEFAULT,
  MODEL_LIST_LIMIT,
} from "../services/catalog-models.js";

export type RestEnv = AppEnv;
export const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => value.trim() !== "" && value.isWellFormed(),
      "Use non-empty, well-formed text.",
    );
export const nameInput = z.object({ name: text(1024) });
/** A dataset, and the fields to read in full, each `model.field` or its id. */
export const datasetInput = nameInput.extend({
  fields: z
    .array(
      z
        .string()
        .max(256)
        .regex(
          /^(?:dimension:)?[A-Za-z_]\w*\.[A-Za-z_]\w*$/u,
          "Name a field as model.field.",
        ),
    )
    .min(1, "Name at least one field.")
    .max(50, "Name at most 50 fields in one call.")
    .optional(),
});
/** A dbt model, by the name dbt gives it. */
export const modelNameInput = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u),
});
export const nodeInput = z.object({ node: text(1024) });
export const reportInput = z.object({ path: text(1024) });
export const emptyQuery = z.strictObject({});
export const searchInput = z.strictObject({
  q: text(8192),
  kinds: z
    .string()
    .transform((value) => value.split(","))
    .pipe(
      z.array(
        z.enum([
          "metric",
          "dimension",
          "dataset",
          "term",
          "report",
          "page",
          "entity",
          "block",
          "model",
          "column",
          "source",
        ]),
      ),
    )
    .optional(),
  include_templates: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  /** Any of these labels, comma separated, as labels.yml declares them. */
  labels: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(z.string().regex(LABEL_NAME)).min(1).max(20))
    .optional(),
});
export const catalogTreeQuery = z.strictObject({
  include_models: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  model_offset: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
});
/** A folder of the dbt project from dbt_project.yml: no dot segment, no empty segment. */
const modelFolderPath = z
  .string()
  .max(1024)
  .regex(
    /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}){0,31})?$/u,
    "Use a folder path such as models/staging, with no leading or trailing slash and no dot segment.",
  );
const modelPage = {
  offset: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MODEL_LIST_LIMIT)
    .default(MODEL_LIST_DEFAULT),
};
export const modelFolderQuery = z.strictObject({
  path: modelFolderPath.default(""),
  /** "true" adds every folder below `path`, so one answer draws the tree. */
  descendants: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  ...modelPage,
});
export const modelListQuery = z.strictObject({
  q: text(200)
    .refine(
      (value) => !/\p{Cc}/u.test(value),
      "Use text without control characters.",
    )
    .optional(),
  only: z.enum(MODEL_FILTERS).optional(),
  path: modelFolderPath.optional(),
  ...modelPage,
});
export const lineageQuery = z.strictObject({
  direction: z.enum(DIRECTIONS),
  level: z.enum(LEVELS),
  depth: z.coerce.number().int().min(1).max(MAX_DEPTH).default(DEFAULT_DEPTH),
  up_depth: z.coerce.number().int().min(0).max(MAX_DEPTH).optional(),
  down_depth: z.coerce.number().int().min(0).max(MAX_DEPTH).optional(),
  expanded: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  include_metrics: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  compare: text(1024).optional(),
});
export const queryInput = z.strictObject({
  dataset: text(128),
  aql: text(100_000),
  limit: z.number().int().min(1).max(ROW_CAP.max).optional(),
  input: queryTransforms.optional(),
});
/**
 * Every code a refusal's `error` can carry: the service codes (codes.ts, the
 * list the docs table and the MCP tools share) and the one the request
 * validators answer. The OpenAPI schema takes it from here, so the generated
 * client types carry it.
 */
export const REFUSAL_CODES = [...SERVICE_CODES, "invalid_input"] as const;
export const refusal = z
  .object({
    error: z.enum(REFUSAL_CODES),
    message: z.string(),
    field: z.string().nullable(),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    rule: z.string().nullable(),
    suggestion: z.string().nullable(),
    team: z.string().optional(),
    apart: z
      .array(
        z.object({
          places: z.array(z.number().int()),
          repeats: z.array(z.number().int()).optional(),
        }),
      )
      .optional()
      .describe(
        "With measures_not_together: the queries to send instead. places are the measures of each, by their place in the query. A query with repeats only repeats totals: fill each in by the breakdowns named there, by their place, or in every row where none is named. Fill the one that names most first. Where some are named, add one row for each of their values that no row has, with the other breakdowns empty; fill no total into such a row by a breakdown it leaves empty.",
      ),
    detail: engineDetailShape.optional(),
    /** A press's row, its name and the values it would send, where it is to be confirmed. */
    row: shownRow.optional(),
    /** The columns of the row a press is refused for, with what the catalog calls each. */
    columns: z
      .array(z.object({ name: z.string(), label: z.string().optional() }))
      .optional(),
  })
  .meta({ id: "Refusal" });
export const authRefusal = z
  .strictObject({ error: z.string() })
  .meta({ id: "AuthRefusal" });
export const authMessageRefusal = z
  .strictObject({ error: z.string(), message: z.string() })
  .meta({ id: "AuthMessageRefusal" });
export const originRefusal = z
  .strictObject({
    error: z.literal("origin_refused"),
    message: z.string(),
  })
  .meta({ id: "OriginRefusal" });
export const bodyTooLargeRefusal = z
  .strictObject({
    error: z.literal("body_too_large"),
    message: z
      .string()
      .regex(/^A request body can be at most [0-9]+ bytes\.$/u),
  })
  .meta({ id: "BodyTooLargeRefusal" });
export const uriTooLongRefusal = z
  .strictObject({ error: z.literal("uri_too_long") })
  .meta({ id: "UriTooLongRefusal" });

export function invalidInput(
  c: Context,
  field: string,
  value: unknown,
  rule: string,
  suggestion = "Correct this field to satisfy the rule and retry.",
) {
  return c.json(
    {
      error: "invalid_input",
      message: "The request contains an invalid input.",
      field: field.slice(0, 120),
      value: inputEcho(value),
      rule: rule.slice(0, 120),
      suggestion,
    },
    400,
  );
}

export function validate<
  T extends z.ZodType,
  Target extends "query" | "param" | "json" | "header",
>(target: Target, schema: T, suggestion?: string) {
  return validator<T, Target, RestEnv, string>(target, schema, (result, c) => {
    if (result.success) return;
    const issue = result.error[0];
    const segment = issue?.path?.[0];
    const unknownKey: unknown =
      issue && "keys" in issue && Array.isArray(issue.keys)
        ? issue.keys[0]
        : undefined;
    const field = String(
      typeof segment === "object"
        ? segment.key
        : (segment ?? (typeof unknownKey === "string" ? unknownKey : target)),
    );
    const data: unknown = result.data;
    const value: unknown =
      typeof data === "object" && data !== null
        ? Object.entries(data).find(([key]) => key === field)?.[1]
        : data;
    return invalidInput(
      c,
      field,
      value,
      issue?.message ?? "Use the documented request shape.",
      suggestion,
    );
  });
}

/**
 * What a reader of the contract sees on an operation: a one-line summary that
 * starts with a verb, and a description where the behaviour is not obvious.
 */
export type OperationDoc =
  string | { readonly summary: string; readonly description: string };

export function operationDoc(doc: OperationDoc) {
  return typeof doc === "string" ? { summary: doc } : doc;
}

/** An operation only a browser session may call (the code that checks it is `requireSession`). */
export const SESSION_ONLY = [{ sessionCookie: [] }];

/**
 * Who may call an operation, beyond what authenticate.ts decides for every
 * route (a declared app's token only reads, readsOnlyRequest): the check its
 * service makes. The OpenAPI document's security is built from it
 * (openapi-contract.ts); openapi-contract.test.ts pins a sample of each
 * kind.
 *
 * - any: a person's session, the CLI, a declared app on a read, a service
 *   account.
 * - no_app: the same without a declared app: a person's session, the CLI or
 *   a service account. The stack's operations refuse a client of someone
 *   else's making (ops-action.ts).
 * - person: any without a service account; the service refuses any
 *   principal that is not a person.
 * - own_sign_in: a person's own browser session or the CLI (ownSignIn in
 *   services/pins.ts and its copies).
 * - session: a person's browser session alone (requireSession, or a service that
 *   answers anyone else as if nothing were there, assistant-requests.ts).
 * - session_or_app_profile: a browser session, or a declared app's token that
 *   holds profile and the resource's read scope (viaAppWithProfile in
 *   services/preferences.ts; authenticate asks every token for the scope).
 * - session_or_service_account: a person's own browser session, or a service
 *   account's credential (an app's server, services/app-reads.ts).
 * - service_account: a service account's credential alone (an app's server,
 *   services/app-work.ts).
 * - renderer: the page export renderer alone, with the one-time render ticket
 *   the API gave it (auth/page-export-render.ts); no other caller holds one.
 */
export type Callers =
  | "any"
  | "no_app"
  | "person"
  | "own_sign_in"
  | "session"
  | "session_or_app_profile"
  | "session_or_service_account"
  | "service_account"
  | "renderer";

/** The operations whose callers a route module declares (Callers); every operation must have one. */
export const operationCallers = new Map<string, Callers>();

/** Declares who may call these operations, beside the routes that serve them. */
export function callers(kind: Callers, ...operationIds: string[]): void {
  for (const id of operationIds) operationCallers.set(id, kind);
}

/** The statuses the method, body and parameters cannot predict. */
export type ExtraStatus = 409 | 502;

/**
 * The operations whose error list `describe` and `describeAdmin` wrote, with
 * the extra statuses each keeps. `finishOperations` prunes the rest to what
 * the operation can return (openapi-contract.ts). An operation with its own
 * hand-written list is not here and is left as written.
 */
export const derivedErrors = new Map<string, readonly ExtraStatus[]>();

/**
 * The OAuth scopes an operation needs besides the resource's own, by
 * operation id: the restricted scope its service checks. The document lists them
 * on the operation's `oauth2` requirement (openapi-contract.ts).
 */
export const operationScopes = new Map<string, readonly string[]>();

/**
 * Describes an operation. Every operation lists the errors every route can
 * return; the ones that depend on what the route does (404, 409, 413, 414,
 * 502) are listed here and pruned per operation when the document is made:
 * 413 needs a request body, 414 a parameter, 404 a path parameter, a query
 * parameter or a body, 409 a method that changes state, 502 a call to the
 * query engine. `also` names a 409 on a read or a 502 the rules cannot see.
 */
export function describe(
  operationId: string,
  doc: OperationDoc,
  schema: z.ZodType,
  success: 200 | 202 = 200,
  also: readonly ExtraStatus[] = [],
) {
  const json = (shape: z.ZodType) => ({
    "application/json": { schema: resolver(shape) },
  });
  const either = (first: z.ZodType, second: z.ZodType) =>
    json(z.union([first, second]));
  derivedErrors.set(operationId, [...also]);
  return describeRoute({
    operationId,
    ...operationDoc(doc),
    responses: {
      [success]: {
        description: "The authorized result.",
        content: json(schema),
      },
      400: { description: "Invalid input.", content: json(refusal) },
      413: {
        description: "The request body is too large.",
        content: json(bodyTooLargeRefusal),
      },
      414: {
        description: "The request URL is too long.",
        content: json(uriTooLongRefusal),
      },
      401: {
        description: "A valid API credential is required.",
        content: json(authRefusal),
      },
      403: {
        description: "The caller is not allowed.",
        content: json(z.union([refusal, authRefusal, originRefusal])),
      },
      404: {
        description: "Missing or unavailable to this caller.",
        content: json(refusal),
      },
      409: {
        description: "The request conflicts with current state.",
        content: json(refusal),
      },
      429: {
        description: "The request limit was reached.",
        content: either(refusal, authMessageRefusal),
      },
      500: {
        description: "The request failed.",
        content: either(refusal, authRefusal),
      },
      502: {
        description: "A required service failed.",
        content: json(refusal),
      },
      503: {
        description: "A required service is unavailable.",
        content: either(refusal, authMessageRefusal),
      },
    },
  });
}

export function jsonBody(
  rule: string,
  suggestion?: string,
): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    try {
      await c.req.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return invalidInput(c, "body", null, rule, suggestion);
    }
    return next();
  };
}
