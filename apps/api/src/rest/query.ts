import type { Principal } from "../access/principal.js";
import type { QueryResultLinks } from "../services/query-result-links.js";
import { Hono } from "hono";
import {
  withQueryResponse,
  bufferedQueryResponse,
  type QueryResponseOptions,
} from "../http/query-response.js";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { sameOrigin } from "../http/same-origin.js";
import type { QueryValue } from "../semantic/types.js";
import { MASKS } from "../services/masking.js";
import {
  bufferQueryAnswer,
  unavailable,
  ServiceError,
  type QueryService,
} from "../services/query.js";
import {
  describe,
  emptyQuery,
  jsonBody,
  queryInput,
  type RestEnv,
  validate,
} from "./validation.js";

const queryValue: z.ZodType<QueryValue> = z
  .lazy(() =>
    z.union([
      z.string(),
      z.boolean(),
      z.null(),
      z.array(queryValue),
      z.record(z.string(), queryValue),
    ]),
  )
  .meta({ id: "QueryValue" });
export const queryAnswer = z.object({
  result_id: z.string(),
  csv_url: z.string(),
  csv_expires_at: z.iso.datetime(),
  total_rows: z.number().int(),
  next_cursor: z.string().nullable(),
  aql: z.string().optional(),
  request_id: z.uuid(),
  sql_hash: z.string(),
  columns: z.array(
    z.object({
      name: z.string(),
      fieldName: z.string(),
      label: z.string(),
      adhoc: z.boolean(),
      isMeasure: z.boolean(),
      modelId: z.string().optional(),
      aggregation: z.string().optional(),
      date_grain: z.enum(["day", "month", "year"]).optional(),
      semantic_type: z
        .enum([
          "bit",
          "date",
          "datetime",
          "json",
          "number",
          "text",
          "truefalse",
          "unknown",
        ])
        .optional(),
      arrow_type: z
        .object({
          type: z.string(),
          label: z.string(),
          unit: z.string().optional(),
          timezone: z.string().optional(),
          precision: z.union([z.number(), z.string()]).optional(),
          scale: z.number().optional(),
          bit_width: z.number().optional(),
        })
        .optional(),
      db_type: z.string().optional(),
    }),
  ),
  result: z.object({
    fields: z.array(z.string()),
    records: z.array(z.array(queryValue)),
  }),
  masked_fields: z
    .array(
      z.object({
        field: z.string(),
        tag: z.string(),
        // A denied field is refused, never masked, so deny never appears.
        mask: z.enum(MASKS).exclude(["deny"]),
        semantic_field: z
          .string()
          .optional()
          .describe(
            "The dimension, measure or metric behind the column, as model.field or a dataset metric's name. Absent for an ad hoc expression.",
          ),
      }),
    )
    .optional()
    .describe(
      "Output columns this caller sees masked, one entry per masked policy tag, with the mask applied. Absent when nothing is masked.",
    ),
  has_more: z.boolean(),
  timings: z.object({
    steps: z.array(z.object({ step: z.string(), start_ms: z.number() })),
    end_ms: z.number(),
  }),
  link: z.string().nullable(),
  warnings: z.array(
    z.union([
      z.object({
        code: z.enum(["warnings_incomplete", "warnings_not_checked"]),
        suggestion: z.string(),
      }),
      z.object({
        code: z.enum(["filter_not_applied", "breakdown_not_applied"]),
        field: z.string(),
        metric: z.string(),
        suggestion: z.string(),
      }),
      z.object({
        code: z.literal("filter_applied_through_relationship"),
        field: z.string(),
        metric: z.string(),
        relationship: z.string(),
        message: z.string(),
        suggestion: z.string(),
      }),
      z.object({
        code: z.literal("repeated_total"),
        message: z.string(),
        field: z.string(),
        value: z.union([z.string(), z.number(), z.boolean()]),
        rule: z.string(),
        suggestion: z.string(),
      }),
    ]),
  ),
});

export function queryRoutes(
  authenticate: Authenticate,
  resource: Resource,
  queries: QueryService,
  links: QueryResultLinks,
  responseOptions: QueryResponseOptions = {},
) {
  const routes = new Hono<RestEnv>();
  routes.post(
    "/query",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    sameOrigin<RestEnv>({
      origin: new URL(resource.url).origin,
      refuse: (c) =>
        c.json(
          { error: "A query can only be made from this site's own page." },
          403,
        ),
    }),
    jsonBody("Send a valid JSON object with dataset, aql and optional limit."),
    describe("query", queryAnswer),
    validate("query", emptyQuery),
    validate(
      "json",
      queryInput.extend({
        page_size: z.number().int().min(1).max(1000).optional(),
        sort: z.string().optional(),
      }),
    ),
    (c) =>
      withQueryResponse(
        c.env,
        c.req.raw.signal,
        async (responseSignal) =>
          answer(c, async () => {
            const input = c.req.valid("json");
            const scope = c.get("principal").page_export;
            if (scope) {
              const transforms = input.input ?? {
                filters: [],
                conditions: [],
                sorts: [],
                dateDrills: [],
              };
              input.input = {
                ...transforms,
                conditions: [
                  ...transforms.conditions,
                  ...scope.conditions
                    .filter((entry) => entry.dataset === input.dataset)
                    .map((entry) => ({ expr: entry.condition })),
                ],
              };
            }
            let body: Buffer | undefined;
            await queries
              .queryDataset(c.get("principal"), input, {
                responseSignal,
                async prepareAnswer(answer, heldSignal) {
                  const prepared = await prepareQueryAnswer(
                    answer,
                    c.get("principal"),
                    links,
                    heldSignal,
                  );
                  body = prepared.body;
                  heldSignal?.addEventListener(
                    "abort",
                    () => {
                      if (responseSignal?.aborted) body = undefined;
                    },
                    { once: true },
                  );
                  return prepared.release;
                },
              })
              .catch((error: unknown) => {
                if (error instanceof ServiceError && error.retryAfter)
                  c.header("Retry-After", String(error.retryAfter));
                throw error;
              });
            if (!body) throw new Error("Query did not prepare its response");
            return bufferedQueryResponse(body, {
              "content-type": "application/json",
              "cache-control": "no-store",
            });
          }),
        responseOptions,
      ),
  );
  return routes;
}

// A fixed-size credential envelope is charged before its database insert can wait.
const CSV_LINK_ENVELOPE = {
  csv_url: "/api/v1/downloads/mb_dl_" + "x".repeat(43) + ".csv",
  csv_expires_at: "1970-01-01T00:00:00.000Z",
};
const CSV_LINK_BYTES = Buffer.byteLength(JSON.stringify(CSV_LINK_ENVELOPE)) - 1;

export async function prepareQueryAnswer(
  answer: { result_id: string },
  principal: Principal,
  links: QueryResultLinks,
  signal?: AbortSignal,
  reserve?: (envelope: Record<string, unknown>) => () => void,
) {
  if (principal.kind !== "anonymous" && !principal.connection)
    throw unavailable();
  const release = reserve
    ? reserve({ ...answer, ...CSV_LINK_ENVELOPE })
    : bufferQueryAnswer(
        answer,
        Buffer.byteLength(JSON.stringify(answer)) + CSV_LINK_BYTES,
        signal,
      );
  try {
    const csv = await links.mint(
      answer.result_id,
      principal,
      principal.connection,
    );
    signal?.throwIfAborted();
    Object.assign(answer, { csv_url: csv.url, csv_expires_at: csv.expiresAt });
    return { body: Buffer.from(JSON.stringify(answer)), release };
  } catch (error) {
    release();
    throw error;
  }
}
