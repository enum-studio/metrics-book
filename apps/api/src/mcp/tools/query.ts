import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { queryInput } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";
import { currentTiming, seesTiming } from "../../http/timing.js";

export const queryToolInput = queryInput.extend({
  page_size: z.number().int().min(1).max(1000).optional(),
  sort: z
    .string()
    .max(8192, "Use at most 8192 characters for sort.")
    .optional(),
  measure: z
    .boolean()
    .optional()
    .describe(
      "Add timing: where this call's time went, as total_ms, warehouse_ms (SQL running in the warehouse), overhead_ms (everything else) and each stage's calls and wall time.",
    ),
});

export function query(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "query",
    {
      description:
        "Run read-only AQL on a dataset inspected with get_dataset and get_metric, then read the first page. When you need every row, download csv_url into your workspace instead of paging everything into context. A value a policy tag hides from you is masked and listed in masked_fields, a sha256 value reads h_ and 16 hex characters, and a query using a masked field where its mask does not hold is refused with masked_field_filter, masked_field_use or masked_field_denied and a suggestion. While a field is masked for you, AQL calling a SQL passthrough function (sql_*, agg_*, ai_*) is refused with masked_field_passthrough: use AQL functions instead.",
      inputSchema: queryToolInput,
      annotations: ANNOTATIONS,
    },
    async ({ measure, ...input }) => {
      const answer = await context.services.queries.queryDataset(
        context.principal,
        input,
      );
      const timing = currentTiming();
      return measure === true &&
        timing !== undefined &&
        seesTiming(context.principal)
        ? { ...answer, timing: timing.summary() }
        : answer;
    },
  );
}
