import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { datasetInput } from "../../rest/validation.js";
import {
  datasetFields,
  datasetOutline,
} from "../../services/dataset-outline.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

export function getDataset(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "get_dataset",
    {
      description:
        'Read what a dataset holds: its metrics, its models with their fields, relationships and freshness, one line each. A metric\'s not_the_same_as says how it differs from its look-alikes: read it before you choose one, then use get_metric for its detail. A field with more: true has more text, such as what an empty value means: call again with fields, such as ["orders.channel"], to read all of it for the fields you picked, at most 50 in one call. truncated: true means a list was cut, and a field past the cut has no summary. Then query with these fields and joins.',
      inputSchema: datasetInput.strict(),
      annotations: ANNOTATIONS,
    },
    async ({ name, fields }) => {
      const answer = await context.services.catalog.getDataset(
        context.principal,
        { name },
      );
      return fields ? datasetFields(answer, fields) : datasetOutline(answer);
    },
  );
}
