import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { toolResult, redactCsvCredential, type ToolContext } from "./result.js";
import { inputEcho } from "./input-echo.js";

function invalidInput(
  input: unknown,
  issues: z.core.$ZodIssue[],
): CallToolResult {
  const issue = issues[0];
  const field = String(
    issue?.path[0] ??
      (issue?.code === "unrecognized_keys" ? issue.keys[0] : undefined) ??
      "json",
  );
  const value: unknown =
    typeof input === "object" && input !== null
      ? Object.entries(input).find(([key]) => key === field)?.[1]
      : input;
  return {
    isError: true,
    content: [{ type: "text", text: "The request contains an invalid input." }],
    structuredContent: {
      code: "invalid_input",
      field: redactCsvCredential(field),
      value: redactCsvCredential(inputEcho(value)),
      rule: redactCsvCredential(
        issue?.message ?? "Use the documented request shape.",
      ).slice(0, 120),
      suggestion: "Correct this field to satisfy the rule and retry.",
    },
  };
}

export function registerTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  context: ToolContext,
  name: string,
  config: {
    title?: string;
    description: string;
    inputSchema: z.ZodObject<Shape>;
    annotations: ToolAnnotations;
  },
  work: (
    input: z.output<z.ZodObject<Shape>>,
  ) => Promise<Record<string, unknown>>,
  admit?: (input: unknown) => Promise<void>,
) {
  const execute = executing(context, config.inputSchema, work, admit);
  context.tools.set(name, execute);
  // Retain the SDK's discovery metadata; dispatch below owns validation refusals.
  server.registerTool(name, config, (input: unknown) => execute(input));
}

/** What runs a tool once its input holds: the shape is refused in the words every tool uses. */
export function executing<Schema extends z.ZodObject>(
  context: ToolContext,
  schema: Schema,
  work: (input: z.output<Schema>) => Promise<Record<string, unknown>>,
  admit?: (input: unknown) => Promise<void>,
) {
  return async (input: unknown) => {
    if (admit) {
      const refused = await toolResult(context, async () => {
        await admit(input);
        return {};
      });
      if (refused.isError) return refused;
    }
    const result = await schema.safeParseAsync(
      input === undefined ? {} : input,
    );
    if (!result.success) return invalidInput(input, result.error.issues);
    return toolResult(context, () => work(result.data));
  };
}
