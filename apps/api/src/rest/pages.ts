import { Hono, type MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { action, navigationTeams, recordType } from "../access/page-catalog.js";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { catalogArea } from "../access/page-catalog.js";
import type { createPageService } from "../services/pages.js";
import {
  pagePlanAnswer,
  pageReadInput,
  type PageRead,
} from "../services/page-read.js";
import { holdAnonymousAdmission } from "../http/anonymous-limits.js";
import {
  streamedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import { pageMetricDescriptor } from "../services/catalog-shapes.js";
import { pageDataFreshness } from "../services/page-freshness.js";
import {
  describe,
  emptyQuery,
  reportInput,
  type RestEnv,
  validate,
} from "./validation.js";

const metric = z.object({ metric: z.string(), dataset: z.string() });
const exportsAnswer = z.array(z.enum(["present", "markdown", "pdf", "pptx"]));
const shellAnswer = z.object({
  groups: z.array(
    z.object({
      name: z.string(),
      teams: navigationTeams.optional(),
      /** True on the one group that is the Metrics Book; its pages are the guides, the first the start guide. */
      book: z.literal(true).optional(),
      pages: z.array(
        z.object({
          app: z.literal("goals").optional(),
          path: z.string(),
          title: z.string(),
          kind: z.enum(["dashboard", "guide"]),
          /** The sub pages the person may view, in tab order. */
          subpages: z.array(
            z.object({ path: z.string(), title: z.string(), tab: z.string() }),
          ),
          /** Computed by mb build for a guide; left out when the catalog has none. */
          reading_minutes: z.number().optional(),
          badge: metric.nullable(),
        }),
      ),
    }),
  ),
  filters: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["period", "compare", "currency", "dimension"]),
      dimension: z.string().optional(),
      default: z.json().optional(),
    }),
  ),
  /**
   * The key numbers the project leads its home with, in its order, each one
   * the reader may see. Left out when the project names none: the home then
   * shows the tier:north_star metrics.
   */
  home: z.object({ metrics: z.array(metric) }).optional(),
  exports: exportsAnswer,
  csv: z.boolean(),
});
const pageAnswer = z.object({
  reference_date: z.iso.date().optional(),
  /** When the inputs of the page's metrics the viewer may see last loaded; `behind` after 36 hours. */
  data_freshness: pageDataFreshness.optional(),
  metric_descriptors: z
    .object({
      viewer: z.string(),
      items: z.record(z.string(), pageMetricDescriptor),
    })
    .optional(),
  actions: z.array(action).optional(),
  record_types: z
    .array(
      z.object(recordType.shape).pick({
        name: true,
        entity: true,
        key: true,
        fields: true,
        attach: true,
        labels: true,
      }),
    )
    .optional(),
  path: z.string(),
  title: z.string(),
  /**
   * The page's family, the same on every page of it: the parent's title, then
   * the parent's tab and the tabs of the sub pages the person may view. Null
   * when the person sees no sub page in it.
   */
  family: z
    .object({
      title: z.string(),
      tabs: z.array(z.object({ path: z.string(), tab: z.string() })),
    })
    .nullable(),
  subtitle: z.string(),
  /** The page's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  kind: z.enum(["dashboard", "guide"]),
  /** Computed by mb build for a guide. */
  reading_minutes: z.number().optional(),
  filter_definitions: shellAnswer.shape.filters.optional(),
  areas: z.array(catalogArea).optional(),
  parameter: z
    .object({ name: z.string(), dimension: z.string(), value: z.string() })
    .nullable(),
  filters: z.array(z.string()),
  exports: exportsAnswer,
  csv: z.boolean(),
  sections: z.array(
    z.object({
      title: z.string().optional(),
      blocks: z.array(z.record(z.string(), z.json())),
    }),
  ),
});

const NDJSON = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export function pageRoutes(
  authenticate: Authenticate,
  resource: Resource,
  pages: ReturnType<typeof createPageService>,
  read?: PageRead,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  routes.get(
    "/shell",
    credential,
    describe("get_shell", shellAnswer),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(await pages.getShell(c.get("principal"), c.get("requestId"))),
      ),
  );
  routes.get(
    "/pages/:path{.+?}",
    credential,
    describe("get_page", pageAnswer),
    validate("param", reportInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await pages.getPage(
            c.get("principal"),
            c.req.valid("param").path,
            c.get("requestId"),
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  if (read !== undefined)
    routes.post(
      "/pages/:path{.+?}/read",
      credential,
      describe("read_page", pagePlanAnswer),
      describeRoute({
        operationId: "read_page",
        responses: {
          200: {
            description:
              'One read of the page\'s data: with "plan": true the planned queries, run nothing; otherwise NDJSON, one {block, part, answer} or {block, part, error} line per part as its query lands, then {done: true, queries, timings}. An anonymous read stops with an error line once its next line would pass the anonymous answer bytes.',
            content: {
              "application/json": { schema: resolver(pagePlanAnswer) },
              "application/x-ndjson": { schema: resolver(z.string()) },
            },
          },
        },
      }),
      validate("param", reportInput),
      validate("query", emptyQuery),
      validate("json", pageReadInput),
      (c) =>
        withQueryResponse(
          c.env,
          c.req.raw.signal,
          (responseSignal) =>
            answer(c, async () => {
              const input = c.req.valid("json");
              const started = await read.start(
                c.get("principal"),
                c.req.valid("param").path,
                input,
                c.get("requestId"),
              );
              if (input.plan)
                return c.json(started.plan, 200, {
                  "cache-control": "no-store",
                });
              // Every caller's lines stream as their queries land, top of the
              // page first. An anonymous visitor's admission and query lanes
              // stay held until the stream ends: after the done line, on a
              // client abort or on a failure. Nothing below can fail first.
              const stream = streamedQueryResponse(
                NDJSON,
                responseSignal ?? c.req.raw.signal,
              );
              const release = holdAnonymousAdmission();
              started
                .run(
                  (each) => stream.write(`${JSON.stringify(each)}\n`),
                  stream.signal,
                )
                .then(
                  () => {
                    stream.close();
                  },
                  (error: unknown) => {
                    stream.abort(error);
                  },
                )
                .finally(release)
                .catch(() => undefined);
              return stream.response;
            }),
          // The stream applies the send rule to the client's reading alone.
          { shouldLimitSend: () => false },
        ),
    );
  return routes;
}
