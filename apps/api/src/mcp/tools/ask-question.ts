import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { questionInput } from "../../services/question-shapes.js";
import { registerTool } from "../register.js";
import type { ToolContext } from "../result.js";

/**
 * The one MCP tool that files something: a question for the signed-in person,
 * routed to the resource's owner. It writes no definition (rule 6), needs the
 * person's explicit questions:write consent, refuses a service account and is
 * rate limited per person
 * (docs/specs/2026-11-30-saved-usage-questions-adoption.md, S3).
 */
export function askQuestion(server: McpServer, context: ToolContext) {
  const service = context.services.questions;
  if (!service) return;
  registerTool(
    server,
    context,
    "ask_question",
    {
      description:
        "Ask the owner of a metric, dataset, page or report a question for the signed-in person. Search first and read the definitions with get_metric, get_dataset, get_page or get_report; ask only when they do not answer it. resource_key is the bare name: dataset.metric, a dataset, a page path or a report path ending .html. The question is routed to the business owner, else the owning team, else the admins, and shows as asked through this agent. Requires explicit questions:write consent; without it the refusal questions.scope_required asks the person to reconnect with that scope. At most 10 an hour.",
      inputSchema: questionInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input) => service.ask(context.principal, context.requestId, input),
  );
}
