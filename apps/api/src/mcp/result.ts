import { formatResultCell, type CalendarGrain } from "@metrics-book/charts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Principal } from "../access/principal.js";
import type { AppDeps } from "../app.js";
import { loggedRefusal, refusalFields } from "../http/refusal-log.js";
import type { Logger } from "../log.js";
import type { MetricRows } from "../services/metric-rows.js";
import { ServiceError, queryDateGrains } from "../services/query.js";

export type ToolServices = Required<
  Pick<AppDeps, "catalog" | "search" | "queries" | "reports">
> &
  Pick<
    AppDeps,
    | "pageExports"
    | "book"
    | "myMetrics"
    | "goals"
    | "personalAlerts"
    | "questions"
    | "syncRequests"
    | "recordService"
    | "assistantCalls"
  > & { metricRows?: MetricRows };
export type ToolContext = {
  services: ToolServices;
  /** This deployment's own origin, for a link an answer carries. */
  origin?: string;
  tools: Map<string, (input: unknown) => Promise<CallToolResult>>;
  principal: Principal;
  logger: Logger;
  requestId: string;
  responseSignal?: AbortSignal;
};
export const ANNOTATIONS = { readOnlyHint: true, openWorldHint: false };

export function successfulToolResult(
  structuredContent: Record<string, unknown>,
  dateGrains: Record<string, CalendarGrain> = {},
): CallToolResult {
  const text = { ...structuredContent };
  const { columns, result } = structuredContent;
  const grains =
    typeof structuredContent.aql === "string"
      ? queryDateGrains(structuredContent.aql)
      : {};
  Object.assign(grains, dateGrains);
  if (
    Array.isArray(columns) &&
    columns.some(
      (column: unknown) =>
        typeof column === "object" &&
        column !== null &&
        "semantic_type" in column &&
        column.semantic_type === "date",
    ) &&
    typeof result === "object" &&
    result !== null &&
    "fields" in result &&
    Array.isArray(result.fields) &&
    "records" in result &&
    Array.isArray(result.records)
  ) {
    const fields: unknown[] = result.fields;
    const byName = new Map(
      columns.map((column: unknown) => [
        typeof column === "object" && column !== null && "name" in column
          ? column.name
          : undefined,
        column,
      ]),
    );
    text.result = {
      ...result,
      records: result.records.map((row: unknown) =>
        Array.isArray(row)
          ? row.map((cell: unknown, index) => {
              const column: unknown = byName.get(fields[index]);
              if (
                typeof column !== "object" ||
                column === null ||
                !("semantic_type" in column) ||
                column.semantic_type !== "date"
              )
                return cell;
              const name =
                "name" in column && typeof column.name === "string"
                  ? column.name
                  : "";
              const storedGrain =
                "date_grain" in column ? column.date_grain : undefined;
              return formatResultCell(
                cell,
                { semantic_type: "date" },
                (storedGrain === "day" ||
                storedGrain === "month" ||
                storedGrain === "year"
                  ? storedGrain
                  : undefined) ??
                  grains[name] ??
                  ("modelId" in column && "fieldName" in column
                    ? grains[
                        `${String(column.modelId)}.${String(column.fieldName)}`
                      ]
                    : undefined),
              );
            })
          : row,
      ),
    };
  }
  return {
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(text) }],
  };
}
export function redactCsvCredential<T extends string | number | boolean | null>(
  value: T,
): T | "[redacted]" {
  return typeof value === "string" && value.includes("mb_dl_")
    ? "[redacted]"
    : value;
}

export async function toolResult(
  { logger, requestId }: Pick<ToolContext, "logger" | "requestId">,
  work: () => Promise<Record<string, unknown>>,
): Promise<CallToolResult> {
  try {
    const structuredContent = await work();
    return successfulToolResult(structuredContent);
  } catch (error) {
    if (error instanceof ServiceError) {
      if (loggedRefusal(error))
        logger.warn("refused", {
          request_id: requestId,
          ...refusalFields(error),
        });
      const result = {
        isError: true,
        content: [
          {
            type: "text",
            text: redactCsvCredential(
              error.detail === undefined
                ? error.message
                : `${error.message}\n\nThe query engine said: ${error.detail.message}`,
            ),
          },
        ],
        structuredContent: {
          code: error.code,
          field: redactCsvCredential(error.field),
          value: redactCsvCredential(error.value),
          rule: redactCsvCredential(error.rule),
          suggestion: redactCsvCredential(error.suggestion),
          ...(error.detail !== undefined && { detail: error.detail }),
          ...(error.code === "answer_budget_full" && {
            retry_after_seconds: error.retryAfter,
          }),
        },
      } satisfies CallToolResult;
      return [
        "answer_budget_full",
        "answer_over_share",
        "answer_too_large",
      ].includes(error.code)
        ? { ...result, ...successfulToolResult(result.structuredContent) }
        : result;
    }
    // An arbitrary error can carry credentials, including SDK requestInfo.
    logger.error("MCP tool failed", { request_id: requestId });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `An internal error occurred. Quote request ${requestId} when asking for help.`,
        },
      ],
      structuredContent: {
        code: "internal",
        request_id: requestId,
        field: null,
        value: null,
        rule: null,
        suggestion: "Retry, or ask for help with the request id.",
      },
    };
  }
}
