import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  alertRuleDraftInput,
  draftAlertRule,
} from "../../services/alert-rule-draft.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";

export function draftAlert(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "draft_alert_rule",
    {
      description:
        'Prepare a project YAML alert rule for a metric you can read. Use get_metric to identify the metric. Use when.change with a signed percentage and against for changes from the prior period or year, when.above or when.below for a threshold (add when.at_most to above, or when.at_least to below, for a range that stops at an inclusive bound, so one metric carries two severities as two rules, never a second metric that goes empty above a bound), or when.outside: expected for an expected range. Set max_messages, such as {count: 3, per: "week"}, to send each person at most that many emails and that many Slack messages, and each Slack channel at most that many messages, a calendar day, week or month. Returns the draft path, YAML and steps to review and deploy it through Git. This tool prepares a draft without activating the rule.',
      inputSchema: alertRuleDraftInput,
      annotations: ANNOTATIONS,
    },
    (input) =>
      draftAlertRule(context.services.catalog, context.principal, input),
  );
}
