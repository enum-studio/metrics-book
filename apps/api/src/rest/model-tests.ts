import { Hono } from "hono";
import { z } from "zod";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import {
  TEST_STATUSES,
  type createModelTestsService,
} from "../services/model-tests.js";
import { withheldFields } from "../services/lineage-untagged.js";
import { describe, validate, type RestEnv, callers } from "./validation.js";
// Who may call this: any credential the resource takes
callers("any", "get_model_tests");

const modelInput = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u),
});
const modelTestsQuery = z.strictObject({
  history: z
    .string()
    .regex(/^(?:[0-9]|[12][0-9]|30)$/u)
    .default("10")
    .transform(Number),
});
const status = z.enum(TEST_STATUSES);
const time = z.iso.datetime();
const counts = z.strictObject({
  pass: z.number().int(),
  warn: z.number().int(),
  fail: z.number().int(),
  error: z.number().int(),
  skipped: z.number().int(),
});
const result = z
  .strictObject({
    run_id: z.uuid(),
    status,
    failures: z.number().int().nullable(),
    message: z.string().nullable(),
    execution_ms: z.number().int(),
    recorded_at: time,
  })
  .nullable();
const modelTestsAnswer = z.strictObject({
  model: z.string(),
  details: z.enum(["full", "status"]),
  details_reason: z.enum(["anonymous", "no_scope", "access"]).nullable(),
  latest_build: z
    .strictObject({
      run_id: z.uuid(),
      finished_at: time,
      counts,
      report_url: z.string().nullable(),
    })
    .nullable(),
  served_build: z
    .strictObject({
      run_id: z.uuid(),
      published_at: time,
      counts,
      report_url: z.string().nullable(),
    })
    .nullable(),
  tests: z.array(
    z.strictObject({
      id: z.string(),
      column: z.string().nullable(),
      name: z.string(),
      namespace: z.string().nullable(),
      kind: z.enum(["generic", "singular"]),
      severity: z.enum(["error", "warn"]),
      target: z
        .strictObject({ model: z.string(), column: z.string() })
        .nullable(),
      arguments: z.record(z.string(), z.unknown()).nullable(),
      description: z.string().nullable(),
      code: z
        .strictObject({
          raw_code: z.string().nullable(),
          compiled_code: z.string().nullable(),
        })
        .nullable(),
      latest: result,
      served: result,
      history: z.array(
        z.strictObject({ run_id: z.uuid(), status, recorded_at: time }),
      ),
    }),
  ),
  withheld_fields: withheldFields,
});

export function modelTestsRoutes(
  authenticate: Authenticate,
  resource: Resource,
  modelTests: ReturnType<typeof createModelTestsService>,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/catalog/models/:name/tests",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe(
      "get_model_tests",
      "Get a model's tests and their results",
      modelTestsAnswer,
    ),
    validate("param", modelInput),
    validate("query", modelTestsQuery),
    (c) =>
      answer(c, async () => {
        const result = await modelTests(
          c.get("principal"),
          c.req.valid("param").name,
          c.req.valid("query").history,
          c.get("requestId"),
        );
        return c.json(result, 200, {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
      }),
  );
  return routes;
}
