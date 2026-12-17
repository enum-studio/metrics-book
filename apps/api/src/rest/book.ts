import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import { type BookService, DIRECTIONS } from "../services/book.js";
import type { MetricExplain } from "../services/metric-explain.js";
import { valuesReadOrigin } from "./metric-values.js";
import { describe, type RestEnv, validate, callers } from "./validation.js";
// Who may call these: any credential the resource takes
callers(
  "any",
  "get_book",
  "get_book_area",
  "get_metric_bridge",
  "get_metric_drivers",
);

const hidden = z.object({ visible: z.literal(false) });
const decimal = z.string().nullable();
/** The dates the answer read: the asked range, else a guide's last 90 days against the same days a year before. */
const period = z.object({
  from: z.string(),
  to: z.string(),
  comparison_from: z.string().nullable(),
  comparison_to: z.string().nullable(),
});
/** Its name on tiles, chart labels and table headings; left out without one. */
const shortName = { short_name: z.string().optional() };
const bridgeLine = z.union([
  z.object({
    visible: z.literal(true),
    dataset: z.string(),
    metric: z.string(),
    label: z.string().nullable(),
    ...shortName,
    kind: z.enum(["start", "step", "subtotal"]),
    sign: z.union([z.literal(1), z.literal(-1)]).nullable(),
    value: decimal,
    comparison: decimal,
    /** The line's value over the start line's value. */
    share: z.number().nullable(),
  }),
  hidden,
]);
export const bridgeAnswer = z
  .object({
    dataset: z.string(),
    metric: z.string(),
    label: z.string().nullable(),
    ...shortName,
    period,
    /** True when the 40-line cap or the depth cap left lines out. */
    truncated: z.boolean(),
    lines: z.array(bridgeLine),
  })
  .meta({ id: "MetricBridge" });
export const driversAnswer = z
  .object({
    dataset: z.string(),
    metric: z.string(),
    label: z.string().nullable(),
    ...shortName,
    period,
    current: decimal,
    prior: decimal,
    /** The change as a fraction of the prior value. */
    change: z.number().nullable(),
    sentence: z.string().nullable(),
    terms: z.array(
      z.union([
        z.object({
          visible: z.literal(true),
          dataset: z.string(),
          metric: z.string(),
          label: z.string().nullable(),
          ...shortName,
          current: decimal,
          prior: decimal,
          /** The term's part of the parent's change, a fraction like change. */
          points: z.number().nullable(),
        }),
        hidden,
      ]),
    ),
    influences: z.array(
      z.union([
        z.object({
          visible: z.literal(true),
          dataset: z.string(),
          metric: z.string(),
          label: z.string().nullable(),
          ...shortName,
          direction: z
            .enum(["same way", "opposite way", "either way"])
            .nullable(),
          reason: z.string().nullable(),
          current: decimal,
          prior: decimal,
        }),
        hidden,
      ]),
    ),
  })
  .meta({ id: "MetricDrivers" });
/** A metric's values over the answer's period; null when it has no date, its read was refused or failed, it is masked, or the cap left it out. */
const metricValue = {
  value: decimal,
  comparison: decimal,
  /** The change as a fraction of the comparison. */
  change: z.number().nullable(),
  /** The metric's own number format, such as "[$€]#,##0.00"; null without one. */
  format: z.string().nullable(),
  /** The metric's direction: tag; null without one. */
  direction: z.enum(DIRECTIONS).nullable(),
};
const bookMetric = z.object({
  dataset: z.string(),
  metric: z.string(),
  label: z.string().nullable(),
  ...metricValue,
});
/** True when the listed metrics span more than 20 datasets: the rest read null. */
const valuesTruncated = z.boolean();
export const bookAnswer = z
  .object({
    guides: z.array(
      z.object({
        path: z.string(),
        title: z.string(),
        subtitle: z.string(),
        reading_minutes: z.number().nullable(),
        /** The metric of the guide's first equation block; null without one or when the caller may not see it. */
        headline: z
          .object({
            dataset: z.string(),
            metric: z.string(),
            label: z.string().nullable(),
            ...metricValue,
          })
          .nullable(),
      }),
    ),
    areas: z.array(
      z.object({
        name: z.string(),
        label: z.string(),
        line: z.string().nullable(),
        question: z.string(),
        order: z.number().nullable(),
        headline: z.array(bookMetric),
        metric_count: z.number(),
        reading_minutes: z.number().nullable(),
      }),
    ),
    team: z
      .object({
        role: z.string(),
        heading: z.string().nullable(),
        areas: z.array(z.string()),
      })
      .nullable(),
    period,
    values_truncated: valuesTruncated,
    /** False when the request sent values=false: every value is null and no metric was read. */
    values_read: z.boolean(),
  })
  .meta({ id: "Book" });
const tierMetric = bookMetric.extend({
  summary: z.string().nullable(),
  importance: z.string().nullable(),
});
export const areaAnswer = z
  .object({
    ...bookAnswer.shape.areas.element.shape,
    owner: z.string().nullable(),
    /** The area's plan_ metrics the caller may see; the count line links them to the Budget tab. */
    plan_metrics: z.array(bookMetric),
    sum: z
      .object({
        metric: bookMetric,
        terms: z.array(
          z.union([
            z.object({
              visible: z.literal(true),
              label: z.string(),
              sign: z.union([z.literal(1), z.literal(-1)]),
            }),
            hidden,
          ]),
        ),
      })
      .nullable(),
    tiers: z.array(
      z.object({
        tier: z.string(),
        heading: z.string(),
        metrics: z.array(tierMetric),
      }),
    ),
    period,
    values_truncated: valuesTruncated,
  })
  .meta({ id: "BookArea" });

const name = z.string().min(1).max(200);
const refInput = z.object({ dataset: name, metric: name });
const DAY = 86_400_000;
/** At most ten years in one range, as a page's own periods are. */
const LONGEST_DAYS = 3660;
const isoDate = z.iso.date();
const span = (from: string, to: string) =>
  (Date.parse(to) - Date.parse(from)) / DAY;
const rangeQuery = z
  .strictObject({
    from: isoDate.optional(),
    to: isoDate.optional(),
    compare_from: isoDate.optional(),
    compare_to: isoDate.optional(),
  })
  .refine((input) => (input.from === undefined) === (input.to === undefined), {
    message:
      "Send from and to together, or neither for the last 90 days against the same days a year before.",
    path: ["to"],
  })
  .refine(
    (input) => input.from !== undefined || input.compare_from === undefined,
    {
      message: "Send compare_from and compare_to only with from and to.",
      path: ["compare_from"],
    },
  )
  .refine(
    (input) =>
      (input.compare_from === undefined) === (input.compare_to === undefined),
    {
      message: "Send compare_from and compare_to together, or neither.",
      path: ["compare_to"],
    },
  )
  .refine(
    (input) =>
      input.from === undefined ||
      input.to === undefined ||
      (span(input.from, input.to) >= 0 &&
        span(input.from, input.to) <= LONGEST_DAYS),
    {
      message: `Send a from on or before to, at most ${String(LONGEST_DAYS)} days apart.`,
      path: ["to"],
    },
  )
  .refine(
    (input) =>
      input.compare_from === undefined ||
      input.compare_to === undefined ||
      (span(input.compare_from, input.compare_to) >= 0 &&
        span(input.compare_from, input.compare_to) <= LONGEST_DAYS),
    {
      message: `Send a compare_from on or before compare_to, at most ${String(LONGEST_DAYS)} days apart.`,
      path: ["compare_to"],
    },
  );
const bookQuery = z.strictObject({
  team: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/u)
    .optional(),
  /** "false" answers the guides and areas without values: no metric is read, so it is fast and spends no query allowance. */
  values: z.enum(["true", "false"]).optional(),
});

/** GET /metrics/{dataset}/{metric}/bridge and /drivers: thin adapters over the explain service. */
export function metricExplainRoutes(
  authenticate: Authenticate,
  resource: Resource,
  explain: MetricExplain,
) {
  const routes = new Hono<RestEnv>();
  const sameSite = valuesReadOrigin(resource);
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return sameSite(c, next);
  };
  for (const [kind, schema, doc] of [
    ["bridge", bridgeAnswer, "Get the bridge between two periods of a metric"],
    ["drivers", driversAnswer, "Get what drove a metric's change"],
  ] as const)
    routes.get(
      `/metrics/:dataset/:metric/${kind}`,
      credential,
      describe(`get_metric_${kind}`, doc, schema, 200, [502]),
      validate("param", refInput),
      validate("query", rangeQuery),
      (c) =>
        withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
          answer(c, async () => {
            const query = c.req.valid("query");
            // Without dates, the service reads a guide's default period.
            const ranges =
              query.from === undefined || query.to === undefined
                ? undefined
                : {
                    current: { start: query.from, end: query.to },
                    comparison:
                      query.compare_from !== undefined &&
                      query.compare_to !== undefined
                        ? { start: query.compare_from, end: query.compare_to }
                        : null,
                  };
            const read = await explain[kind](
              c.get("principal"),
              c.req.valid("param"),
              ranges,
              { requestId: c.get("requestId"), responseSignal },
            );
            return bufferedQueryResponse(Buffer.from(JSON.stringify(read)), {
              "content-type": "application/json",
              "cache-control": "no-store",
            });
          }),
        ),
    );
  return routes;
}

const areaParam = z.strictObject({
  area: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
});

/** GET /book and /book/areas/{area}: the Metrics Book's guides, areas and a team's areas, and one area page. */
export function bookRoutes(
  authenticate: Authenticate,
  resource: Resource,
  book: BookService,
) {
  const routes = new Hono<RestEnv>();
  // The answers carry metric values, so they refuse a cross-site page as the
  // values routes do.
  const sameSite = valuesReadOrigin(resource);
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return sameSite(c, next);
  };
  routes.get(
    "/book",
    credential,
    describe("get_book", "Get the book", bookAnswer),
    validate("query", bookQuery),
    (c) =>
      answer(c, async () => {
        const { team, values } = c.req.valid("query");
        return c.json(
          await book.read(
            c.get("principal"),
            { ...(team !== undefined && { team }), values: values !== "false" },
            c.get("requestId"),
          ),
          200,
          { "cache-control": "no-store" },
        );
      }),
  );
  routes.get(
    "/book/areas/:area",
    credential,
    describe("get_book_area", "Get one area of the book", areaAnswer),
    validate("param", areaParam),
    (c) =>
      answer(c, async () =>
        c.json(
          await book.readArea(
            c.get("principal"),
            c.req.valid("param").area,
            c.get("requestId"),
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  return routes;
}
