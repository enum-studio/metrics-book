import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  decodeCursor,
  DEFAULT_GAP_LIMIT,
  MAX_GAP_LIMIT,
  QUALITY_KINDS,
  QUALITY_WHO,
  qualityAnswer,
  qualityResourceKey,
  qualityResourceAnswer,
  type QualityService,
  validQualityKey,
} from "../services/quality.js";
import {
  describe,
  emptyQuery,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "get_quality", "get_resource_quality");

const qualityQuery = z.strictObject({
  who: z.enum(QUALITY_WHO).optional(),
  type: z.enum(QUALITY_KINDS).optional(),
  area: z
    .string()
    .min(1)
    .max(100)
    .refine((value) => value.isWellFormed() && !/\p{Cc}/u.test(value))
    .optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/u)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_GAP_LIMIT))
    .default(DEFAULT_GAP_LIMIT),
  cursor: z
    .string()
    .max(1024)
    .transform((value, context) => {
      const cursor = decodeCursor(value);
      if (cursor === null) {
        context.addIssue({
          code: "custom",
          message: "Use the next_cursor of the previous page.",
        });
        return z.NEVER;
      }
      return cursor;
    })
    .optional(),
});
const resourceInput = z
  .object({
    kind: z.enum(QUALITY_KINDS),
    key: qualityResourceKey,
  })
  .refine(validQualityKey, {
    path: ["key"],
    message: "Use the resource's catalog name.",
  });

/** The quality score: thin adapters over services/quality.ts, each checking its own credential. */
export function qualityRoutes(
  authenticate: Authenticate,
  resource: Resource,
  quality: QualityService,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  routes.get(
    "/quality",
    credential,
    describe("get_quality", "List data quality results", qualityAnswer),
    validate("query", qualityQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await quality.overview(
            c.get("principal"),
            c.req.valid("query"),
            c.get("requestId"),
          ),
        ),
      ),
  );
  routes.get(
    // A page's key is its path, so the key takes the rest of the address.
    "/quality/:kind/:key{.+}",
    credential,
    describe(
      "get_resource_quality",
      "Get the data quality of one resource",
      qualityResourceAnswer,
    ),
    validate("param", resourceInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await quality.resource(
            c.get("principal"),
            c.req.valid("param"),
            c.get("requestId"),
          ),
        ),
      ),
  );
  return routes;
}
