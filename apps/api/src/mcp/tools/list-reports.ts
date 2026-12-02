import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { emptyQuery } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

export function listReports(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "list_reports",
    {
      description:
        "List reports you may view and the questions they answer. Call get_report with a returned path for detail and its link.",
      inputSchema: emptyQuery,
      annotations: ANNOTATIONS,
    },
    async () => ({
      reports: await context.services.reports.listReports(context.principal),
    }),
  );
}
