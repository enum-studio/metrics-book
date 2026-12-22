import { ANONYMOUS_LIMITS } from "../config.js";
import { demoRefusal } from "../http/anonymous-limits.js";
import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import { Hono, type MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { answer } from "../admin/routes.js";
import type { PageExports } from "../services/page-exports.js";
import type { createPageExportRender } from "../auth/page-export-render.js";
import {
  describe,
  reportInput,
  validate,
  emptyQuery,
  type RestEnv,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "export_page", "get_page_export");
callers("renderer", "exchange_page_export_render");

export const pageExportInput = z.strictObject({
  format: z.enum(["present", "markdown", "pdf", "pptx", "png"]),
  block: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/u)
    .optional()
    .describe(
      "A PNG's one block, by its place on the page: `<section>.<block>`, both counted from 0. Sent with format png only.",
    ),
  width: z
    .number()
    .optional()
    .describe(
      "A PNG's width in pixels, the block's own on the reader's screen, a whole number from 160 to 2000. Sent with format png only.",
    ),
  window_width: z
    .number()
    .optional()
    .describe(
      "The width in pixels of the window the reader has the block in, a whole number from 320 to 4000: a PNG is laid out for it, as a phone's or a desktop's page. Without it, a window that suits `width`. Sent with format png only.",
    ),
  filters: z
    .record(
      z.string().max(1024),
      z.union([z.string().max(8192), z.array(z.string().max(8192)).max(100)]),
    )
    .optional(),
  parameter: z.string().min(1).max(1024).optional(),
  theme: z.enum(["light", "dark"]).optional(),
});
export const pagePresentAnswer = z.object({
  format: z.literal("present"),
  page: z.string(),
});
export function pageExportRoutes(
  authenticate: Authenticate,
  resource: Resource,
  exports: PageExports,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  let activeMarkdown = 0;
  const pending = z.object({
    export_id: z.uuid(),
    status: z.enum(["pending", "running", "done", "failed"]),
    reason: z
      .enum(["render_failed", "grant_expired", "invalid_pdf", "too_large"])
      .nullable()
      .optional(),
  });
  // Greedy, as the page read's route: a lazy path stops at a segment that
  // only starts with "export" and finds no route.
  routes.post(
    "/pages/:path{.+}/export",
    credential,
    describe(
      "export_page",
      {
        summary: "Export a page as a document, or one block as a picture",
        description:
          "Answers 202 while the export renders; read it with get_page_export.",
      },
      pending,
      202,
    ),
    describeRoute({
      operationId: "export_page",
      responses: {
        200: {
          description: "The authorized Markdown or Present receipt.",
          content: {
            "text/markdown": { schema: resolver(z.string()) },
            "application/json": { schema: resolver(pagePresentAnswer) },
          },
        },
        202: {
          description: "The export is queued. Poll get_page_export.",
          content: { "application/json": { schema: resolver(pending) } },
        },
      },
    }),
    validate("param", reportInput),
    validate("query", emptyQuery),
    validate("json", pageExportInput),
    (c) => {
      const principal = c.get("principal");
      const input = c.req.valid("json");
      const publicMarkdown =
        principal.kind === "anonymous" && input.format === "markdown";
      const run = (responseSignal?: AbortSignal) =>
        answer(c, async () => {
          let release: (() => void) | undefined;
          if (publicMarkdown) {
            if (
              responseSignal?.aborted ||
              activeMarkdown >= ANONYMOUS_LIMITS.concurrent
            )
              throw demoRefusal(
                "demo_busy",
                activeMarkdown,
                "Public Markdown export capacity is full.",
              );
            activeMarkdown++;
            const done = () => {
              responseSignal?.removeEventListener("abort", done);
              activeMarkdown--;
              release = undefined;
            };
            release = done;
            responseSignal?.addEventListener("abort", done, { once: true });
          }
          try {
            const result = await exports.export(
              principal,
              c.req.valid("param").path,
              input,
              c.get("requestId"),
              responseSignal ?? c.req.raw.signal,
            );
            if ("export_id" in result) return c.json(result, 202);
            if ("format" in result) {
              c.header("Cache-Control", "no-store");
              return c.json(result, 200);
            }
            const headers = {
              "Content-Type": "text/markdown; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            };
            if (!publicMarkdown) return c.body(result.markdown, 200, headers);
            const response = bufferedQueryResponse(
              Buffer.from(result.markdown),
              headers,
            );
            if (responseSignal === undefined) release?.();
            return response;
          } catch (error) {
            release?.();
            throw error;
          }
        });
      return publicMarkdown
        ? withQueryResponse(c.env, c.req.raw.signal, run)
        : run();
    },
  );
  routes.get(
    "/page-exports/:id",
    credential,
    describe(
      "get_page_export",
      {
        summary: "Get a page export",
        description: "Answers 202 while the export renders.",
      },
      pending,
      202,
    ),
    describeRoute({
      responses: {
        200: {
          description:
            "The completed export. Every download rechecks authorization.",
          content: {
            "application/pdf": { schema: { type: "string", format: "binary" } },
            "application/vnd.openxmlformats-officedocument.presentationml.presentation":
              { schema: { type: "string", format: "binary" } },
            "image/png": { schema: { type: "string", format: "binary" } },
          },
        },
        202: {
          description: "Still queued. Poll this resource again.",
          content: { "application/json": { schema: resolver(pending) } },
        },
      },
    }),
    validate("param", z.object({ id: z.uuid() })),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const result = await exports.get(
          c.get("principal"),
          c.req.valid("param").id,
          c.get("requestId"),
        );
        if (result.file !== null) {
          const [type, extension] =
            result.format === "pptx"
              ? [
                  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                  "pptx",
                ]
              : result.format === "png"
                ? ["image/png", "png"]
                : ["application/pdf", "pdf"];
          return c.body(new Uint8Array(result.file), 200, {
            "Content-Type": type,
            "Content-Disposition": `attachment; filename="page.${extension}"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
        }
        return c.json(
          {
            export_id: result.id,
            status: result.status,
            reason: result.reason,
          },
          202,
        );
      }),
  );
  return routes;
}

export function pageExportRenderRoutes(
  render: ReturnType<typeof createPageExportRender>,
) {
  const routes = new Hono<RestEnv>();
  routes.post(
    "/page-export-render/exchange",
    describe(
      "exchange_page_export_render",
      {
        summary: "Exchange a render ticket for a render token",
        description: "For the page export renderer only.",
      },
      z.object({
        access_token: z.string(),
        token_type: z.literal("Bearer"),
        expires_in: z.number(),
      }),
    ),
    validate("query", emptyQuery),
    async (c) => {
      const authorization = c.req.header("authorization") ?? "";
      return c.json(
        await render.exchange(
          authorization.startsWith("Bearer ") ? authorization.slice(7) : "",
        ),
      );
    },
  );
  return routes;
}
