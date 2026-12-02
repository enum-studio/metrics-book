export const ALERT_METRIC = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?$/;

export const ALERT_RULE_STARTERS = [
  {
    id: "metric_drop",
    title: "Metric drops",
    description: "Watch for a percentage drop from the prior period.",
    draft: { condition: "decrease", threshold: "10", grain: "week" },
    demo: {
      name: "net_sales_down",
      metric: "ecommerce_sales.total_net_sales_excl_vat",
    },
  },
  {
    id: "above_threshold",
    title: "Above a threshold",
    description: "Watch for a metric crossing a fixed limit.",
    draft: { condition: "above", threshold: "100", grain: "week" },
    demo: {
      name: "example_high_order_count",
      metric: "ecommerce_sales.number_of_orders",
    },
  },
  {
    id: "outside_expected_range",
    title: "Outside expected range",
    description: "Watch for values outside the metric’s expected bounds.",
    draft: { condition: "outside", threshold: "", grain: "month" },
    demo: {
      name: "example_margin_outside_range",
      metric: "ecommerce_profit.gross_margin_rate",
    },
  },
] as const;

export type AlertRuleStarter = (typeof ALERT_RULE_STARTERS)[number]["id"];

export function alertRuleStarter(value: unknown) {
  return ALERT_RULE_STARTERS.find(({ id }) => id === value);
}
