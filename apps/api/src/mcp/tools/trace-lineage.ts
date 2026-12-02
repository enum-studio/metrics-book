import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { lineageQuery, nodeInput } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

export function traceLineage(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "trace_lineage",
    {
      description:
        "Trace a node id from search upstream, downstream or both. Call trace_lineage again on a returned node to explore further, or get_metric for its definition.",
      inputSchema: lineageQuery.extend({
        ...nodeInput.shape,
        depth: lineageQuery.shape.depth
          .unwrap()
          .clone({ ...lineageQuery.shape.depth.unwrap().def, coerce: false })
          .default(lineageQuery.shape.depth.def.defaultValue),
      }),
      annotations: ANNOTATIONS,
    },
    (input) => context.services.catalog.traceLineage(context.principal, input),
  );
}
