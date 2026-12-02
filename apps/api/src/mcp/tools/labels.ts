import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { emptyQuery, nameInput } from "../../rest/validation.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

/** The running syncs the caller may read, read as the REST routes read them. */
function liveSyncNames({ services, principal, requestId }: ToolContext) {
  const { syncRequests } = services;
  return (
    syncRequests &&
    (async () =>
      new Set(
        (await syncRequests.list({ principal, requestId })).syncs,
      ) as ReadonlySet<string>)
  );
}

/** Labels organize and never decide access (docs/decisions/labels.md). */
export function labelTools(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "list_labels",
    {
      description:
        "List the project's labels, each with when to use it and how many resources you may see carry it, by kind. Filter search by labels, or call get_label with a returned name.",
      inputSchema: emptyQuery,
      annotations: ANNOTATIONS,
    },
    () =>
      context.services.catalog.listLabels(
        context.principal,
        liveSyncNames(context),
      ),
  );
  registerTool(
    server,
    context,
    "get_label",
    {
      description:
        "Read one label and the resources you may see that carry it. Follow a metric with get_metric, a dataset with get_dataset and a report with get_report.",
      inputSchema: nameInput.strict(),
      annotations: ANNOTATIONS,
    },
    (input) =>
      context.services.catalog.getLabel(
        context.principal,
        input,
        liveSyncNames(context),
      ),
  );
}
