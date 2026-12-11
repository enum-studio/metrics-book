import { ANONYMOUS_LIMITS } from "../config.js";
import type { Principal } from "../access/principal.js";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { describeRoute, resolver } from "hono-openapi";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import { ServiceError, type QueryService } from "../services/query.js";
import {
  describe,
  emptyQuery,
  validate,
  type RestEnv,
  callers,
} from "./validation.js";
import { prepareQueryAnswer, queryAnswer } from "./query.js";
import type { QueryResultLinks } from "../services/query-result-links.js";
// Who may call these: any credential the resource takes
callers("any", "read_query_result", "download_query_result");

export const pageInput = z.strictObject({
  cursor: z.string().optional(),
  page_size: z.coerce.number().int().min(1).max(1000).default(100),
  sort: z.string().optional(),
});
export function queryResultRoutes(
  authenticate: Authenticate,
  resource: Resource,
  queries: QueryService,
  links: QueryResultLinks,
) {
  const routes = new Hono<RestEnv>();
  const credential = async (
    c: Parameters<Authenticate>[0],
    next: () => Promise<void>,
  ) => {
    c.set("principal", await authenticate(c, resource));
    await next();
  };
  routes.get(
    "/query-results/:csv_id{[^\\x2f]+\\.csv}",
    credential,
    describe(
      "download_query_result",
      {
        summary: "Download a stored query result as CSV",
        description:
          "Answers 409 when the stored result is gone; run the query again.",
      },
      z.string(),
      200,
      [409],
    ),
    describeRoute({
      responses: {
        200: {
          description: "The complete stored result as RFC 4180 CSV.",
          content: { "text/csv": { schema: resolver(z.string()) } },
        },
      },
    }),
    validate("query", emptyQuery),
    (c) =>
      downloadResponse(
        c,
        queries,
        c.get("principal"),
        c.req.param("csv_id").slice(0, -4),
        () => authenticate(c, resource, "revalidate"),
      ),
  );
  routes.get(
    "/query-results/:id",
    credential,
    describe(
      "read_query_result",
      "Read a page of a stored query result",
      queryAnswer.pick({
        result_id: true,
        csv_url: true,
        csv_expires_at: true,
        total_rows: true,
        next_cursor: true,
        columns: true,
        result: true,
        masked_fields: true,
      }),
    ),
    validate("query", pageInput),
    (c) =>
      withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
        answer(c, async () => {
          let body: Buffer | undefined;
          await queries
            .readQueryPage(
              c.get("principal"),
              c.req.param("id"),
              c.req.valid("query"),
              {
                responseSignal,
                refreshPrincipal: () => authenticate(c, resource, "revalidate"),
                async prepareAnswer(answer, signal) {
                  const prepared = await prepareQueryAnswer(
                    answer,
                    c.get("principal"),
                    links,
                    signal,
                  );
                  body = prepared.body;
                  return prepared.release;
                },
              },
            )
            .catch((error: unknown) => {
              if (error instanceof ServiceError && error.retryAfter)
                c.header("Retry-After", String(error.retryAfter));
              throw error;
            });
          if (!body) throw new Error("Page did not prepare its response");
          return bufferedQueryResponse(body, {
            "content-type": "application/json",
            "cache-control": "no-store",
          });
        }),
      ),
  );
  return routes;
}

export function downloadResponse(
  c: Context<RestEnv>,
  queries: QueryService,
  principal: Principal,
  id: string,
  refreshPrincipal?: () => Promise<Principal | undefined>,
) {
  return withQueryResponse(c.env, c.req.raw.signal, (signal, waitForWrite) =>
    answer(c, async () => {
      const source = await queries
        .downloadQueryResult(principal, id, { signal, refreshPrincipal })
        .catch((error: unknown) => {
          if (error instanceof ServiceError && error.retryAfter)
            c.header("Retry-After", String(error.retryAfter));
          throw error;
        });
      const iterator = source[Symbol.asyncIterator]();
      let firstChunk = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopTimer = () => {
        clearTimeout(timer);
      };
      const cancel = () => {
        stopTimer();
        void iterator
          .return?.()
          .catch((error: unknown) => streamController?.error(error));
      };
      let streamController:
        ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            streamController = controller;
            if (principal.kind === "anonymous")
              timer = setTimeout(() => {
                controller.error(
                  new Error("Anonymous CSV reader exceeded thirty seconds"),
                );
                cancel();
              }, ANONYMOUS_LIMITS.csvMs);
            if (signal?.aborted) cancel();
            else
              signal?.addEventListener("abort", cancel, {
                once: true,
              });
          },
          async pull(controller) {
            try {
              // Hono can pull extra chunks to size an unstarted response.
              if (!firstChunk && waitForWrite) await waitForWrite();
              firstChunk = false;
              const chunk = await iterator.next();
              if (chunk.done) {
                stopTimer();
                signal?.removeEventListener("abort", cancel);
                controller.close();
              } else controller.enqueue(chunk.value);
            } catch (error) {
              signal?.removeEventListener("abort", cancel);
              cancel();
              controller.error(error);
            }
          },
          async cancel() {
            stopTimer();
            signal?.removeEventListener("abort", cancel);
            await iterator.return?.();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="query-result.csv"',
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    }),
  );
}
