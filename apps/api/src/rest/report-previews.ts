import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { sameOrigin } from "../http/same-origin.js";
import { withPreviewResponse } from "../http/report-preview-response.js";
import { bufferedQueryResponse } from "../http/query-response.js";
import { ServiceError } from "../services/query.js";
import type { createReportPreviews } from "../services/report-previews.js";
import type { Mode } from "../brand/load.js";
import {
  describe,
  reportInput,
  validate,
  type RestEnv,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "get_report_preview", "get_page_preview");

export const REPORT_PREVIEW_PATH = "/reports/:path{.+\\.html}/preview";
export function reportPreviewRoutes(
  authenticate: Authenticate,
  resource: Resource,
  previews: ReturnType<typeof createReportPreviews>,
  deadlineMs?: number,
  modes: readonly [Mode, ...Mode[]] = ["light", "dark"],
  route = {
    path: REPORT_PREVIEW_PATH,
    operationId: "get_report_preview",
    summary: "Get a PNG preview of a report",
    metadata: false,
  },
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    route.path,
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    sameOrigin<RestEnv>({
      origin: new URL(resource.url).origin,
      navigation: true,
      // People only, as the route has always checked: a service account's
      // key or an anonymous visitor gives another site no cookie to borrow.
      applies: (c) => c.get("principal").kind === "person",
      refuse: (c) =>
        answer(c, () =>
          Promise.reject(
            new ServiceError(
              403,
              "forbidden",
              "A preview request must come from this site's own page.",
            ),
          ),
        ),
    }),
    describe(route.operationId, route.summary, z.string()),
    describeRoute({
      responses: {
        200: {
          description: "The stored preview for one held audience role.",
          headers: {
            ...(route.metadata && {
              "X-Preview-Rendered-At": {
                description: "UTC time the stored PNG was rendered.",
                schema: { type: "string", format: "date-time" },
              },
              "X-Preview-Git-Sha": {
                description: "Deployed SHA that supplied the stored PNG.",
                schema: { type: "string" },
              },
            }),
            "X-Report-Role": {
              description: "The audience role used for this preview.",
              schema: { type: "string", pattern: "^[a-z][a-z0-9_]*$" },
            },
          },
          content: {
            "image/png": {
              schema: resolver(z.string().meta({ format: "binary" })),
            },
          },
        },
      },
    }),
    validate("param", reportInput),
    validate("query", z.strictObject({ theme: z.enum(["light", "dark"]) })),
    (c) =>
      answer(c, () =>
        withPreviewResponse(
          c.env,
          c.req.raw.signal,
          async () => {
            c.set("previewAudited", true);
            let role: string | undefined;
            let metadata: { rendered_at: string; git_sha: string } | undefined;
            const png = await previews.get(
              c.get("principal"),
              c.req.valid("param").path,
              modes.length === 1 ? modes[0] : c.req.valid("query").theme,
              c.get("requestId"),
              (selected, evidence) => {
                role = selected;
                metadata = evidence;
              },
            );
            return {
              response: bufferedQueryResponse(png, {
                "x-request-id": c.get("requestId"),
                ...(role !== undefined && { "x-report-role": role }),
                ...(route.metadata &&
                  metadata !== undefined && {
                    "x-preview-rendered-at": metadata.rendered_at,
                    "x-preview-git-sha": metadata.git_sha,
                  }),
                "content-type": "image/png",
                "cache-control": "private, no-store",
                "x-content-type-options": "nosniff",
              }),
              bytes: png.byteLength,
            };
          },
          deadlineMs,
        ).catch((error: unknown) => {
          if (error instanceof ServiceError && error.retryAfter !== undefined)
            c.header("Retry-After", String(error.retryAfter));
          throw error;
        }),
      ),
  );
  return routes;
}
