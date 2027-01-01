import { linkTarget } from "../services/links.js";
import type { Principal } from "../access/principal.js";
import {
  resultPath,
  servesResultPath,
  type QueryResultLinks,
} from "../services/query-result-links.js";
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
import { type QueryValue, TRANSFORM_GRAINS } from "../semantic/types.js";
import { MASKS } from "../services/masking.js";
import { queryTransforms } from "../semantic/query-input.js";
import { governedInput, queryOptionFields } from "./query-options.js";
import {
  bufferQueryAnswer,
  unavailable,
  ServiceError,
  type QueryService,
} from "../services/query.js";
import {
  describe,
  emptyQuery,
  invalidInput,
  jsonBody,
  queryInput,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
// Who may call this: any credential the resource takes
callers("any", "query");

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
      transform: z
        .object({
          kind: z.literal("date_trunc"),
          grain: z.enum(TRANSFORM_GRAINS),
        })
        .optional()
        .describe(
          "The function of its field the column shows: date_trunc with its grain, as AQL's field | month() writes it, so a value stands for that whole period. Absent when the column shows the field itself, as a date by day does, when it is masked, when row rules limit the rows this caller may read, and for a grain this API does not know.",
        ),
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
  link_target: linkTarget,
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
    describe(
      "query",
      {
        summary: "Run a query on a dataset",
        description:
          "Takes AQL and a dataset. The first page of rows and a link to the full result as CSV come back; later pages come from read_query_result.",
      },
      queryAnswer,
      200,
      [502],
    ),
    validate("query", emptyQuery),
    validate(
      "json",
      queryInput.extend({
        input: queryTransforms.extend(queryOptionFields).optional(),
        page_size: z.number().int().min(1).max(1000).optional(),
        sort: z.string().optional(),
      }),
    ),
    (c) => {
      // The SDK's options are checked here, where the project's week start is
      // known, and leave the input before the query service sees it.
      const body = c.req.valid("json");
      const governed = governedInput(body.input, queries.weekStarts);
      if ("refusal" in governed) {
        const { field, value, rule, suggestion } = governed.refusal;
        return invalidInput(c, field, value, rule, suggestion);
      }
      const input = { ...body, input: governed.input };
      return withQueryResponse(
        c.env,
        c.req.raw.signal,
        async (responseSignal) =>
          answer(c, async () => {
            // The query service adds a page export's pinned periods itself.
            let body: Buffer | undefined;
            await queries
              .queryDataset(c.get("principal"), input, {
                responseSignal,
                overRest: true,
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
      );
    },
  );
  return routes;
}

// A link of the same size as the one minted is charged before its database
// insert can wait: a bearer link, or the result's own path for a session.
const EXPIRES_AT = "1970-01-01T00:00:00.000Z";
const BEARER_LINK = {
  csv_url: "/api/v1/downloads/mb_dl_" + "x".repeat(43) + ".csv",
  csv_expires_at: EXPIRES_AT,
};
const linkEnvelope = (resultId: string, principal: Principal) =>
  servesResultPath(principal)
    ? { csv_url: resultPath(resultId), csv_expires_at: EXPIRES_AT }
    : BEARER_LINK;

export async function prepareQueryAnswer(
  answer: { result_id: string },
  principal: Principal,
  links: QueryResultLinks,
  signal?: AbortSignal,
  reserve?: (envelope: Record<string, unknown>) => () => void,
) {
  if (principal.kind !== "anonymous" && !principal.connection)
    throw unavailable();
  const envelope = linkEnvelope(answer.result_id, principal);
  const release = reserve
    ? reserve({ ...answer, ...envelope })
    : bufferQueryAnswer(
        answer,
        // The answer's closing brace becomes the comma before the link.
        Buffer.byteLength(JSON.stringify(answer)) +
          Buffer.byteLength(JSON.stringify(envelope)) -
          1,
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
