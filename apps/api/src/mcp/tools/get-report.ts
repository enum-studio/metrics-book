import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reportInput } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

export function getReport(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "get_report",
    {
      description:
        "Read a report from list_reports or search, including its metrics, datasets and link. Call get_metric or get_dataset to understand the numbers it uses.",
      inputSchema: reportInput.strict(),
      annotations: ANNOTATIONS,
    },
    (input) =>
      context.services.reports.getReport(context.principal, input.path),
  );
}
