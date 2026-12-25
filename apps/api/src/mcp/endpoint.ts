import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  JSONRPCRequestSchema,
  JSONRPCResponseSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  Implementation,
  RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { Context, Handler, MiddlewareHandler } from "hono";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { AppEnv } from "../app.js";
import type { Logger } from "../log.js";
import { describeError } from "../auth/database-errors.js";
import { AuditUnavailable } from "../audit/audit-log.js";
import { loggedRefusal, refusalFields } from "../http/refusal-log.js";
import {
  toolResult,
  redactCsvCredential,
  successfulToolResult,
  type ToolContext,
  type ToolServices,
} from "./result.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { prepareQueryAnswer } from "../rest/query.js";
import type { QueryResultLinks } from "../services/query-result-links.js";
import type { QueryPage } from "../services/query.js";
import { QUERY_MCP_MAX_BYTES } from "../semantic/engine.js";
import { myMetrics } from "./tools/my-metrics.js";
import { getGoals } from "./tools/get-goals.js";
import { search } from "./tools/search.js";
import { getMetric } from "./tools/get-metric.js";
import { draftAlert } from "./tools/draft-alert-rule.js";
import { personalAlertTools } from "./tools/personal-alerts.js";
import { askQuestion } from "./tools/ask-question.js";
import { getDataset } from "./tools/get-dataset.js";
import { getTerm } from "./tools/get-term.js";
import { labelTools } from "./tools/labels.js";
import { policyTagTools } from "./tools/policy-tags.js";
import { traceLineage } from "./tools/trace-lineage.js";
import { query, queryToolInput } from "./tools/query.js";
import { getMetricRows } from "./tools/get-metric-rows.js";
import { getQueryPage, queryPageInput } from "./tools/get-query-page.js";
import {
  withQueryResponse,
  bufferedQueryResponse,
  type QueryResponseOptions,
} from "../http/query-response.js";
import { listReports } from "./tools/list-reports.js";
import { getPage } from "./tools/get-page.js";
import { getReport } from "./tools/get-report.js";
import { INSTRUCTIONS } from "./server-info.js";
import { executing, registerTool } from "./register.js";
import type { ProjectTool } from "../services/assistant-calls.js";

import {
  bufferQueryAnswer,
  AnswerBudgetFull,
  refuseQueryAnswers,
  ServiceError,
} from "../services/query.js";
type Services = ToolServices & {
  info: Implementation;
  logger: Logger;
  links: QueryResultLinks;
};

/**
 * What a project's tool reaches is a service or an app of theirs, so its world is open.
 * One that asks for a change says that it is no read, though it waits for the person.
 */
const projectAnnotations = ({ reads }: ProjectTool) => ({
  readOnlyHint: reads,
  openWorldHint: true,
  ...(!reads && { destructiveHint: true, idempotentHint: true }),
});

const asksForList = (body: unknown) =>
  (Array.isArray(body) ? body : [body]).some((each) => {
    const request = JSONRPCRequestSchema.safeParse(each);
    return request.success && request.data.method === "tools/list";
  });

/** The project's tool a call names, once the four said yes to it; undefined for no such. */
async function projectTool(context: ToolContext, name: string) {
  let tool: ProjectTool | null | undefined;
  try {
    tool = await context.services.assistantCalls?.open(
      context.principal,
      context.requestId,
      name,
    );
  } catch (error) {
    // Nobody could say whether it is there: the same words for any name.
    return () => toolResult(context, () => Promise.reject(error as Error));
  }
  if (!tool) return undefined;
  const { inputSchema, run } = tool;
  return executing(context, inputSchema, (input) =>
    run(input, context.responseSignal),
  );
}

const toolResponseBuffer = (result: CallToolResult, id: RequestId) =>
  Buffer.from(JSON.stringify({ result, jsonrpc: "2.0", id }));

function queryErrorFields(error: unknown) {
  return Object.fromEntries(
    Object.entries(describeError(error)).map(([key, value]) => [
      key,
      redactCsvCredential(value),
    ]),
  );
}

/** Every tool the endpoint serves; one whose service a deployment lacks registers nothing. */
export const TOOL_REGISTRARS = [
  search,
  getMetric,
  draftAlert,
  personalAlertTools,
  askQuestion,
  getPage,
  getDataset,
  getTerm,
  labelTools,
  policyTagTools,
  traceLineage,
  query,
  getQueryPage,
  getMetricRows,
  listReports,
  getReport,
  myMetrics,
  getGoals,
];

/**
 * The transport spec: a present Origin that is not ours is a 403. Registered
 * ahead of the gate, so it holds for a request with no credential too, before
 * anything else is learned about the caller. No Origin is a client that is no
 * browser. No CORS is served, so no other site's page reads an answer.
 */
export function refuseForeignOrigin(origin: string): MiddlewareHandler {
  return async (c, next) => {
    const sent = c.req.header("origin");
    if (sent !== undefined && sent !== origin)
      return c.json({ error: "forbidden" }, 403);
    return next();
  };
}

/**
 * The MCP connector, Streamable HTTP in the SDK's stateless mode: each POST
 * is its own server and transport, answered as one JSON document, and
 * nothing is kept between requests (the api holds no state; sessions are
 * Postgres's). There is no server-to-client stream, so GET and DELETE answer
 * 405, which the transport allows. Who is calling is settled first, whatever
 * the method, so a stranger learns nothing about the route from its answer.
 *
 * An info-only configuration supports the authentication and branding harnesses.
 * The application supplies the same services that its REST adapters use.
 */
export function mcpEndpoint(
  authenticate: Authenticate,
  resource: Resource,
  services: Services | Implementation,
  responseOptions: QueryResponseOptions = {},
): Handler<AppEnv> {
  const { origin, host } = new URL(resource.url);
  const pageResult = (answer: Record<string, unknown>) => {
    if (typeof answer.csv_url !== "string")
      throw new Error("Query answer has no CSV link");
    answer.csv_url = new URL(answer.csv_url, origin).href;
    return successfulToolResult(answer);
  };
  const handle = async (
    c: Context<AppEnv>,
    responseSignal: AbortSignal | undefined,
    onQuery: () => void,
  ) => {
    const principal = await authenticate(c, resource);
    if (c.req.method !== "POST") return c.body(null, 405, { allow: "POST" });
    let parsedBody: unknown;
    try {
      parsedBody = await c.req.raw.clone().json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // The transport answers malformed JSON with its protocol-level parse error.
    }
    const buffers = new Map<RequestId, Buffer>();
    const releases: (() => void)[] = [];
    const answers: object[] = [];
    const state: { failure?: AnswerBudgetFull } = {};
    const contexts = new Map<RequestId, object>();
    const sizing = new Map<RequestId, object>();
    const attemptedBytes = new Map<RequestId, number>();
    const attemptedSize = () =>
      [...attemptedBytes.values()].reduce(
        (sum, size) => sum + size,
        attemptedBytes.size + 1,
      );
    let batch = false;
    const originalArguments = new Map<RequestId, { value: unknown }>();
    const server = new McpServer(
      "info" in services ? services.info : services,
      { instructions: INSTRUCTIONS },
    );
    const store = (
      result: CallToolResult,
      owner: object,
      requestId: RequestId,
      heldSignal = responseSignal,
    ) => {
      const body = toolResponseBuffer(result, requestId);
      attemptedBytes.set(
        requestId,
        Math.max(body.byteLength, attemptedBytes.get(requestId) ?? 0),
      );
      let release: () => void;
      try {
        if (!sizing.has(requestId))
          sizing.set(requestId, bufferQueryAnswer(owner, body.byteLength));
        if (batch) bufferQueryAnswer([...sizing.values()], attemptedSize());
        release = bufferQueryAnswer(owner, body.byteLength, heldSignal);
        releases.push(release);
        answers.push(release);
        buffers.set(requestId, body);
        heldSignal?.addEventListener(
          "abort",
          () => {
            if (responseSignal?.aborted) buffers.delete(requestId);
          },
          { once: true },
        );
        return release;
      } catch (error) {
        if (error instanceof AnswerBudgetFull) state.failure = error;
        throw error;
      } finally {
        // A failed batch cannot retain buffers while an item's refusal audit waits.
        if (batch && state.failure) {
          for (const release of releases) release();
          buffers.clear();
        }
      }
    };
    if ("info" in services) {
      const context: ToolContext = {
        tools: new Map(),
        services,
        origin,
        principal,
        logger: services.logger,
        requestId: c.get("requestId"),
        responseSignal,
      };
      for (const register of TOOL_REGISTRARS) register(server, context);
      // The list alone holds the project's own. A call asks for the one it names, also
      // beside a list in one batch, so each is counted and answered as one sent alone.
      const listed = new Set<string>();
      if (c.req.header("host") === host && asksForList(parsedBody))
        for (const tool of (await services.assistantCalls?.list(
          principal,
          context.requestId,
        )) ?? [])
          if (!context.tools.has(tool.name)) {
            listed.add(tool.name);
            registerTool(
              server,
              context,
              tool.name,
              {
                title: tool.title,
                description: tool.description,
                inputSchema: tool.inputSchema,
                annotations: projectAnnotations(tool),
              },
              (input) => tool.run(input, responseSignal),
            );
          }
      // The SDK's default handler discards structured validation refusals.
      server.server.setRequestHandler(
        CallToolRequestSchema,
        async (request, { requestId }) => {
          if (request.params.task !== undefined)
            throw new McpError(
              ErrorCode.InvalidParams,
              "These tools do not support tasks.",
            );
          const execute =
            (listed.has(request.params.name)
              ? undefined
              : context.tools.get(request.params.name)) ??
            (await projectTool(context, request.params.name));
          if (execute === undefined)
            throw new McpError(
              ErrorCode.InvalidParams,
              "Unknown tool. Use tools/list to choose a tool.",
            );
          const isQuery = request.params.name === "query";
          const isPage = request.params.name === "get_query_page";
          if (
            isQuery ||
            isPage ||
            request.params.name === "get_metric_rows" ||
            (principal.kind === "anonymous" &&
              request.params.name === "get_page")
          )
            onQuery();
          const original = originalArguments.get(requestId);
          const input =
            original === undefined ? request.params.arguments : original.value;
          const parsed = isQuery ? queryToolInput.safeParse(input) : undefined;
          const parsedPage = isPage
            ? queryPageInput.safeParse(input)
            : undefined;
          const fallback =
            isQuery || isPage
              ? services.queries.responseContext(
                  principal,
                  c.get("requestId"),
                  {
                    input: parsed?.success ? parsed.data : undefined,
                    rpcId: requestId,
                  },
                )
              : undefined;
          if (fallback) contexts.set(requestId, fallback);
          const result =
            parsed?.success || parsedPage?.success
              ? await toolResult(context, async () => {
                  try {
                    const options = {
                      responseSignal,
                      refreshPrincipal: () =>
                        authenticate(c, resource, "revalidate"),
                      answerMaxBytes: QUERY_MCP_MAX_BYTES,
                      answerEnvelopeBytes:
                        Buffer.byteLength(JSON.stringify(requestId)) +
                        2 * Buffer.byteLength(origin),
                      prepareAnswer: async (
                        answer: QueryPage,
                        heldSignal?: AbortSignal,
                      ) => {
                        const prepared = await prepareQueryAnswer(
                          answer,
                          principal,
                          services.links,
                          heldSignal,
                          (envelope) =>
                            store(
                              pageResult(envelope),
                              answer,
                              requestId,
                              heldSignal,
                            ),
                        );
                        if (!state.failure)
                          buffers.set(
                            requestId,
                            toolResponseBuffer(pageResult(answer), requestId),
                          );
                        return prepared.release;
                      },
                    };
                    if (parsed?.success)
                      await services.queries.queryDataset(
                        principal,
                        parsed.data,
                        options,
                      );
                    else if (parsedPage?.success) {
                      const { result_id, ...page } = parsedPage.data;
                      await services.queries.readQueryPage(
                        principal,
                        result_id,
                        page,
                        options,
                      );
                    }
                  } catch (error) {
                    buffers.delete(requestId);
                    if (responseSignal?.aborted) {
                      if (error instanceof Error && error.name === "AbortError")
                        return {};
                      services.logger.error("Query response failed", {
                        request_id: context.requestId,
                        ...queryErrorFields(error),
                      });
                    }
                    if (error instanceof ServiceError && error.retryAfter)
                      c.header("Retry-After", String(error.retryAfter));
                    throw error;
                  }
                  return {};
                })
              : await execute(input);
          if (responseSignal?.aborted) return result;
          if (buffers.has(requestId)) return {};
          if (!fallback) return result;
          try {
            store(result, fallback, requestId);
          } catch (error) {
            if (!(error instanceof AnswerBudgetFull)) throw error;
          }
          return {};
        },
      );
    }
    // Also against DNS rebinding: the Host must be the public one, which the
    // reverse proxy passes through.
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      /* eslint-disable @typescript-eslint/no-deprecated -- the SDK wants this done in front of it; it stays until our own check does the same */
      enableDnsRebindingProtection: true,
      allowedHosts: [host],
      allowedOrigins: [origin],
      /* eslint-enable @typescript-eslint/no-deprecated */
    });
    await server.connect(transport);
    try {
      const normalize = (body: unknown): unknown => {
        const request = JSONRPCRequestSchema.safeParse(body);
        if (request.success && request.data.method === "tools/call") {
          const args = request.data.params?.arguments;
          if (
            args !== undefined &&
            (args === null || typeof args !== "object" || Array.isArray(args))
          ) {
            // Preserve each call's input while the SDK validates its envelope,
            // Host and Origin. A batch shares a principal, never its arguments.
            originalArguments.set(request.data.id, { value: args });
            return {
              ...request.data,
              params: { ...request.data.params, arguments: {} },
            };
          }
        }
        return body;
      };
      batch = Array.isArray(parsedBody);
      if (Array.isArray(parsedBody) && c.req.header("host") === host) {
        const ids = parsedBody
          .map((value) => JSONRPCRequestSchema.safeParse(value))
          .filter((value) => value.success)
          .map((value) => value.data.id);
        if (new Set(ids).size !== ids.length)
          return c.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: ErrorCode.InvalidRequest,
                message: "Invalid Request: duplicate id.",
              },
            },
            400,
          );
      }
      parsedBody = Array.isArray(parsedBody)
        ? parsedBody.map(normalize)
        : normalize(parsedBody);
      const response = await transport.handleRequest(c.req.raw, { parsedBody });
      responseSignal?.throwIfAborted();
      if ("info" in services)
        response.headers.set("X-Request-Id", c.get("requestId"));
      if (response.status !== 200 || (buffers.size === 0 && !state.failure))
        return response;
      const envelope: unknown = await response.json();
      const refuse = async (failure: AnswerBudgetFull) => {
        for (const release of releases) release();
        buffers.clear();
        const refusal = await refuseQueryAnswers(
          [...answers, ...contexts.values()],
          failure,
          responseSignal,
        ).catch((error: unknown) => {
          if (!(error instanceof ServiceError)) throw error;
          if ("info" in services)
            services.logger.error("Query response failed", {
              request_id: c.get("requestId"),
              ...queryErrorFields(
                error.cause instanceof AuditUnavailable
                  ? error.cause.cause
                  : error.cause,
              ),
            });
          return error;
        });
        c.header(
          "Retry-After",
          refusal.retryAfter ? String(refusal.retryAfter) : undefined,
        );
        const { code, field, value, rule, suggestion } = refusal;
        const data = {
          code,
          field,
          value,
          rule,
          suggestion,
          ...(code === "answer_budget_full" && {
            retry_after_seconds: refusal.retryAfter,
          }),
        };
        if (!Array.isArray(envelope) && "info" in services) {
          const result = await toolResult(
            { logger: services.logger, requestId: c.get("requestId") },
            () => Promise.reject(refusal),
          );
          result.structuredContent = data;
          return c.json({
            jsonrpc: "2.0",
            id: JSONRPCResponseSchema.parse(envelope).id,
            result,
          });
        }
        // A batch is refused whole, outside toolResult: its one refused
        // line is written here.
        if ("info" in services && loggedRefusal(refusal))
          services.logger.warn("refused", {
            request_id: c.get("requestId"),
            ...refusalFields(refusal),
          });
        const dropped = (entry: unknown) => {
          const parsed = JSONRPCResponseSchema.parse(entry);
          return {
            jsonrpc: "2.0",
            id: parsed.id,
            error: {
              code: ErrorCode.InternalError,
              message: refusal.message,
              data,
            },
          };
        };
        return c.json(
          Array.isArray(envelope) ? envelope.map(dropped) : dropped(envelope),
          200,
        );
      };
      if (state.failure) {
        try {
          if (batch) bufferQueryAnswer([...sizing.values()], attemptedSize());
        } catch (error) {
          if (error instanceof AnswerBudgetFull) state.failure = error;
          else throw error;
        }
        return await refuse(state.failure);
      }
      const replace = (value: unknown) => {
        const parsed = JSONRPCResponseSchema.safeParse(value);
        return (
          (parsed.success &&
            parsed.data.id !== undefined &&
            buffers.get(parsed.data.id)) ||
          Buffer.from(JSON.stringify(value))
        );
      };
      const values = Array.isArray(envelope) ? envelope : [envelope];
      const pieces = values.flatMap((value, index) =>
        index === 0 ? [replace(value)] : [Buffer.from(","), replace(value)],
      );
      if (Array.isArray(envelope)) {
        pieces.unshift(Buffer.from("["));
        pieces.push(Buffer.from("]"));
      }
      for (const release of releases) release();
      let body: Buffer | undefined;
      try {
        bufferQueryAnswer(
          answers,
          pieces.reduce((sum, piece) => sum + piece.byteLength, 0),
          responseSignal,
        );
        body = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
      } catch (error) {
        if (!(error instanceof AnswerBudgetFull)) throw error;
        buffers.clear();
        pieces.length = 0;
        return await refuse(error);
      }
      buffers.clear();
      pieces.length = 0;
      return body ? bufferedQueryResponse(body, response.headers) : response;
    } finally {
      await server.close();
    }
  };
  return async (c) => {
    c.header("cache-control", "no-store");
    let queried = false;
    const response = await withQueryResponse(
      c.env,
      c.req.raw.signal,
      (responseSignal) =>
        handle(c, responseSignal, () => {
          queried = true;
        }),
      { ...responseOptions, shouldLimitSend: () => queried },
    );
    response.headers.set("cache-control", "no-store");
    return response;
  };
}
