import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";
import type { PersonalAlert } from "./personal-alert-data";

export type NotificationSettings =
  paths["/api/v1/me/notification-settings"]["get"]["responses"][200]["content"]["application/json"];

export const notificationSettingsQuery = queryOptions({
  queryKey: ["notification-settings"],
  queryFn: () => read(api.GET("/api/v1/me/notification-settings")),
});

/** The question events a person routes, as the settings API lists them. */
export const QUESTION_EVENTS: NotificationSettings["questions"] = [
  { name: "question:asked", label: "A question is sent to you" },
  {
    name: "question:answered",
    label: "A question you asked or own is answered",
  },
  { name: "question:verified", label: "Your question or answer is verified" },
];

export const DEMO_ALERT_RULES: NotificationSettings["rules"] = [
  {
    name: "net_sales_down",
    metric: "ecommerce_sales.total_net_sales_excl_vat",
    severity: "warning",
    grain: "week",
    when: { change: "-10%", against: "prior_period" },
  },
  {
    name: "example_gross_margin_down",
    metric: "ecommerce_profit.gross_margin_rate",
    severity: "warning",
    grain: "month",
    when: { outside: "expected" },
  },
  {
    name: "example_return_rate_up",
    metric: "ecommerce_returns.return_rate_items",
    severity: "info",
    grain: "week",
    when: { change: "+10%", against: "prior_period" },
  },
];

export const DEMO_PERSONAL_ALERT: PersonalAlert = {
  id: "e932f4b9-1035-4efa-b651-afb0e618e372",
  name: "personal_e932f4b910354efab651afb0e618e372",
  label: "Weekly orders drop",
  metric: "ecommerce_sales.number_of_orders",
  when: { change: "-10%", against: "prior_period" },
  grain: "week",
  severity: "warning",
  filters: [],
  by: null,
  max_messages: null,
  enabled: true,
  channels: ["inbox"],
  last_checked_at: null,
  checking: false,
  check_failed: false,
  check_retries: false,
};

type SettingsRule = NotificationSettings["rules"][number];
/** A Slack channel an alert names, with what became of its newest message. */
export type ChannelState = NonNullable<SettingsRule["slack_channels"]>[number];
// Project rules carry no source; personal and team rules name theirs.
export const isProjectRule = (rule: SettingsRule) =>
  rule.source !== "personal" && rule.source !== "team";
