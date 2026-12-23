import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  recipientAddress,
  recipientQuery,
  personalAlertId,
  personalAlertInput,
} from "../../services/personal-alerts.js";
import { emptyQuery } from "../../rest/validation.js";
import { registerTool } from "../register.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";

export function personalAlertTools(server: McpServer, context: ToolContext) {
  const service = context.services.personalAlerts;
  if (!service) return;
  const { principal, requestId } = context;
  registerTool(
    server,
    context,
    "list_alert_recipients",
    {
      description:
        "List active people available for a shared alert, each with an id and a name, which can be null. Use person:<id> in draft_alert_rule. Continue with next_cursor when present. With email, the whole address of one person, it answers with that person, or with nobody; use it when their name is null.",
      inputSchema: recipientQuery
        .extend(recipientAddress.partial().shape)
        .refine(
          ({ cursor, email }) => cursor === undefined || email === undefined,
          {
            path: ["cursor"],
            error:
              "Send email or cursor, not both: email answers with one person or nobody.",
          },
        ),
      annotations: ANNOTATIONS,
    },
    ({ cursor, email }) =>
      email === undefined
        ? service.recipients(principal, requestId, cursor)
        : service.findRecipient(principal, requestId, { email }),
  );
  registerTool(
    server,
    context,
    "list_personal_alerts",
    {
      description:
        "List your personal alerts and their IDs. Use get_metric to inspect a referenced metric.",
      inputSchema: emptyQuery,
      annotations: ANNOTATIONS,
    },
    () => service.list(principal, requestId),
  );
  registerTool(
    server,
    context,
    "create_personal_alert",
    {
      description:
        'Activate an alert for your own account. Use get_metric to resolve the qualified metric name. A threshold is when.above or when.below; add when.at_most to above, or when.at_least to below, for a range, such as above 50 and at most 100. To watch part of the metric, add filters, up to 5 of {field, values}, each keeping rows whose field is one of 1 to 20 values; to check each value of one dimension, set by. A filter value with no rows in a period never triggers the alert, and a breakdown over 1000 values fails each check. Every field must be in the metric\'s split_by from get_metric and readable by you unmasked. Requires explicit alerts:write consent. Set channels to null to use your defaults or [] to mute this alert. Set max_messages, such as {count: 3, per: "week"}, to get at most that many emails and that many Slack messages of this alert a calendar day, week or month; the last one says so, and the inbox shows what was held back, unread.',
      inputSchema: personalAlertInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input) => service.create(principal, requestId, input),
    (input) => service.admit(principal, requestId, "create", input),
  );
  registerTool(
    server,
    context,
    "remove_personal_alert",
    {
      description:
        "Remove your personal alert using its ID from list_personal_alerts. Requires explicit alerts:write consent.",
      inputSchema: personalAlertId,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) => service.remove(principal, requestId, input),
    (input) => service.admit(principal, requestId, "remove", input),
  );
}
