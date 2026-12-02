import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { nameInput } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

export function getTerm(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "get_term",
    {
      description:
        "Read a business term by a search name or alias. Follow its related metrics with get_metric before using them in query.",
      inputSchema: nameInput.strict(),
      annotations: ANNOTATIONS,
    },
    (input) => context.services.catalog.getTerm(context.principal, input),
  );
}
