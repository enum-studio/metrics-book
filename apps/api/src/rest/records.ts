import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { readRecordKeys } from "../services/record-keys.js";
import { recordAnswer } from "../services/record-shapes.js";
import {
  FIND_PAGE_DEFAULT,
  FIND_PAGE_MAX,
  FIND_WHERE_MAX,
  type RecordAdmission,
  type RecordService,
  wordedForApp,
} from "../services/records.js";
import {
  describe,
  invalidInput,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "get_record_history", "list_records", "find_records");

const recordsAnswer = z.object({ records: z.array(recordAnswer) });
const findAnswer = z.object({
  records: z.array(recordAnswer),
  next_cursor: z
    .string()
    .nullable()
    .describe(
      "Send as cursor to read the next page; null on the last page. A page can hold fewer than page_size records while it is set.",
    ),
});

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
const appInput = text(128)
  .optional()
  .describe(
    "The name of a project's app whose page will be told the answer, which is another origin. The caller has to be in their own browser session and able to open the app, else the answer is 404 app_not_found, and while the app is paused it is 409 apps.paused. A type the app's file does not list answers like a type that does not exist.",
  );
const historyInput = z.object({ type: text(128), id: text(64) });
const NAMED = [
  "keys",
  "keys_json",
  "metric",
  "from",
  "to",
  "include_narrower",
  "app",
];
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
    app: appInput,
  })
  .catchall(text(1024))
  .refine(
    (value) =>
      Object.keys(value).every(
        (name) => NAMED.includes(name) || name.startsWith("narrow."),
      ),
    "Use keys, or metric, from, to, include_narrower and narrow.<dimension>.",
  );
const CURSOR = /^s1\.[A-Za-z0-9_-]{100,200}$/u;
const FIND_NAMED = [
  "metric",
  "from",
  "to",
  "key",
  "page_size",
  "cursor",
  "app",
];
/** where.<field>=<option> filters, metric with from and to, key, page_size and cursor. */
const findQuery = z
  .object({
    metric: text(256).optional(),
    from: date.optional(),
    to: date.optional(),
    key: text(1024).optional(),
    page_size: z
      .string()
      .regex(/^[1-9]\d{0,2}$/u, "Use a whole number.")
      .refine(
        (value) => Number(value) <= FIND_PAGE_MAX,
        `Use at most ${String(FIND_PAGE_MAX)}.`,
      )
      .optional(),
    cursor: z
      .string()
      .max(200)
      .regex(CURSOR, "Send the next_cursor of the page before, unchanged.")
      .optional(),
    app: appInput,
  })
  .catchall(text(256))
  .refine(
    (value) =>
      Object.keys(value).every(
        (name) =>
          FIND_NAMED.includes(name) ||
          (name.startsWith("where.") &&
            /^[a-z][a-z0-9_]*$/u.test(name.slice(6))),
      ),
    "Use where.<field>, metric, from, to, key, page_size and cursor.",
  );
const emptyHistoryQuery = z.strictObject({});

export function recordRoutes(
  authenticate: Authenticate,
  resource: Resource,
  records: RecordService,
  /** Counts a browser session's reads; main.ts always gives one. */
  admit: RecordAdmission = () => Promise.resolve(),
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
        await admit(c.get("principal"), c.get("requestId"), type);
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
    "/records/:type/find",
    credential,
    describe(
      "find_records",
      {
        summary: "Find records of a type by filter",
        description:
          "One page of the shown records of a type, most recently updated first. Filter with where.<field>=<option> (a choice field's declared option, at most four), and for an attach type metric with from and to, or for an entity type key. Read on with cursor until next_cursor is null. The read of GET /records/{type}: the same decision, row rules and masking. A type whose records are targets is not listed. With app the answer is for the page of that app: without key, a type whose key carries a policy tag is refused (403 forbidden), also for a caller who may see it.",
      },
      findAnswer,
    ),
    validate("param", typeInput),
    validate("query", findQuery),
    (c) =>
      answer(c, async () => {
        const { type } = c.req.valid("param");
        await admit(c.get("principal"), c.get("requestId"), type);
        const { metric, from, to, key, page_size, cursor, app, ...rest } =
          c.req.valid("query");
        if ((from === undefined) !== (to === undefined))
          return invalidInput(
            c,
            from === undefined ? "from" : "to",
            undefined,
            "from and to together, or neither",
            "Send both dates, or drop the one.",
          );
        if (from !== undefined && to !== undefined && from > to)
          return invalidInput(
            c,
            "from",
            from,
            "from is not after to",
            "Send from on or before to.",
          );
        if (from !== undefined && metric === undefined)
          return invalidInput(
            c,
            "metric",
            undefined,
            "metric with from and to",
            "Send metric, with the bare metric name.",
          );
        const where = Object.fromEntries(
          Object.entries(rest).map(([name, value]) => [name.slice(6), value]),
        );
        if (Object.keys(where).length > FIND_WHERE_MAX)
          return invalidInput(
            c,
            "where",
            undefined,
            `at most ${String(FIND_WHERE_MAX)} where filters`,
            "Filter by fewer fields.",
          );
        return c.json(
          await wordedForApp(
            app,
            records.find(
              c.get("principal"),
              type,
              {
                where,
                ...(metric !== undefined && { metric }),
                ...(from !== undefined && { from }),
                ...(to !== undefined && { to }),
                ...(key !== undefined && { key }),
                pageSize:
                  page_size === undefined
                    ? FIND_PAGE_DEFAULT
                    : Number(page_size),
                ...(cursor !== undefined && { cursor }),
                ...(app !== undefined && { app }),
              },
              c.get("requestId"),
            ),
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
        await admit(c.get("principal"), c.get("requestId"), type);
        const {
          keys,
          keys_json,
          metric,
          from,
          to,
          include_narrower,
          app,
          ...rest
        } = c.req.valid("query");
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
            await wordedForApp(
              app,
              records.listByKeys(principal, type, parsed, requestId, app),
            ),
          );
        }
        // An app's page reads by key here. Its narrow values would leave otherwise.
        if (app !== undefined)
          return invalidInput(
            c,
            "app",
            undefined,
            "app with keys or keys_json",
            "Send the keys, or list the records with GET /api/v1/records/{type}/find.",
          );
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
