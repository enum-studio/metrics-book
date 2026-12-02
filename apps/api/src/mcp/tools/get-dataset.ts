import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { nameInput } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

export function getDataset(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "get_dataset",
    {
      description:
        "Read a dataset's models, relationships, dimensions, metrics and freshness. Use get_metric for metric detail, then query with these fields and joins.",
      inputSchema: nameInput.strict(),
      annotations: ANNOTATIONS,
    },
    (input) => context.services.catalog.getDataset(context.principal, input),
  );
}
