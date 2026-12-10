import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { readRecordKeys } from "../services/record-keys.js";
import { recordAnswer } from "../services/record-shapes.js";
import type { RecordService } from "../services/records.js";
import {
  describe,
  invalidInput,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "get_record_history", "list_records");

const recordsAnswer = z.object({ records: z.array(recordAnswer) });

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed(), "Use well-formed text.");
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u, "Use a date as YYYY-MM-DD.")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return (
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().startsWith(value)
    );
  }, "Use a date that exists.");
const typeInput = z.object({ type: text(128) });
const historyInput = z.object({ type: text(128), id: text(64) });
const NAMED = ["keys", "keys_json", "metric", "from", "to", "include_narrower"];
/** keys, or metric with from and to, and narrow.<dimension> values; a key is at most 1024 characters. */
const readQuery = z
  .object({
    keys: text(1024 * 201).optional(),
    keys_json: text(200 * (1024 * 6 + 3) + 2).optional(),
    metric: text(256).optional(),
    from: date.optional(),
    to: date.optional(),
    include_narrower: z
      .enum(["true", "false"])
      .optional()
      .describe(
        "true also answers records narrowed on a dimension no narrow.<dimension> names: a note on one market shows on the all-markets chart.",
      ),
  })
  .catchall(text(1024))
  .refine(
    (value) =>
      Object.keys(value).every(
        (name) => NAMED.includes(name) || name.startsWith("narrow."),
      ),
    "Use keys, or metric, from, to, include_narrower and narrow.<dimension>.",
  );
const emptyHistoryQuery = z.strictObject({});

export function recordRoutes(
  authenticate: Authenticate,
  resource: Resource,
  records: RecordService,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  routes.get(
    "/records/:type/:id/history",
    credential,
    describe(
      "get_record_history",
      "Get the history of a record",
      recordsAnswer,
    ),
    validate("param", historyInput),
    validate("query", emptyHistoryQuery),
    (c) =>
      answer(c, async () => {
        const { type, id } = c.req.valid("param");
        return c.json(
          await records.history(
            c.get("principal"),
            type,
            id,
            c.get("requestId"),
          ),
        );
      }),
  );
  routes.get(
    "/records/:type",
    credential,
    describe("list_records", "List records of a type", recordsAnswer),
    validate("param", typeInput),
    validate("query", readQuery),
    (c) =>
      answer(c, async () => {
        const { type } = c.req.valid("param");
        const { keys, keys_json, metric, from, to, include_narrower, ...rest } =
          c.req.valid("query");
        const principal = c.get("principal");
        const requestId = c.get("requestId");
        if (keys !== undefined || keys_json !== undefined) {
          const parsed = readRecordKeys(
            new URL(c.req.url).searchParams,
            Number.POSITIVE_INFINITY,
          );
          if (parsed === null)
            return invalidInput(
              c,
              keys_json === undefined ? "keys" : "keys_json",
              undefined,
              "one list of 1 to 200 nonempty keys, each at most 1024 characters",
              "Send keys_json as a JSON array of entity keys.",
            );
          return c.json(
            await records.listByKeys(principal, type, parsed, requestId),
          );
        }
        const missing = (["metric", "from", "to"] as const).find(
          (name) => ({ metric, from, to })[name] === undefined,
        );
        if (missing !== undefined)
          return invalidInput(
            c,
            missing,
            undefined,
            "keys, or metric, from and to",
            "Send keys for an entity type, or metric, from and to for an attach type.",
          );
        const narrow = Object.fromEntries(
          Object.entries(rest).map(([name, value]) => [
            name.slice("narrow.".length),
            value,
          ]),
        );
        return c.json(
          await records.listByAttachment(
            principal,
            type,
            {
              metric: metric ?? "",
              from: from ?? "",
              to: to ?? "",
              narrow,
              narrower: include_narrower === "true",
            },
            requestId,
          ),
        );
      }),
  );
  return routes;
}
