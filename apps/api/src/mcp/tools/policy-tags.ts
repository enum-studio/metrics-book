import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { emptyQuery, nameInput } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

/** Policy tags change in git; these only read (services/policy-tag-catalog.ts). */
export function policyTagTools(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "list_policy_tags",
    {
      description:
        "List the project's column policy tags: what each covers, the mask a reader without access gets, whether totals still work, whether you get the mask, and how many columns, fields and metrics you may see carry it. Also lists the columns the catalog flagged, each with a suggestion. Call get_policy_tag with a returned name.",
      inputSchema: emptyQuery,
      annotations: ANNOTATIONS,
    },
    () => context.services.catalog.listPolicyTags(context.principal),
  );
  registerTool(
    server,
    context,
    "get_policy_tag",
    {
      description:
        "Read one policy tag: when it applies, examples, every column, field and metric you may see that carries it, the columns declassified from it with their reasons, and the roles that see the real values. Follow a metric with get_metric and a dataset with get_dataset.",
      inputSchema: nameInput.strict(),
      annotations: ANNOTATIONS,
    },
    (input) => context.services.catalog.getPolicyTag(context.principal, input),
  );
}
