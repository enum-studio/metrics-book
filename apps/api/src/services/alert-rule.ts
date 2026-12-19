import { z } from "zod";
import {
  alertCondition,
  alertMaxMessages,
  type CatalogAlertRule,
} from "../access/page-catalog.js";
import { alertField, alertFilters, type AlertFilter } from "./alert-fields.js";

export const storedAlertFields = z.object({
  metric: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/u),
  condition: alertCondition,
  grain: z.enum(["day", "week", "month"]),
  severity: z.enum(["info", "warning", "critical"]),
  filters: alertFilters.default([]),
  breakdown: alertField.nullable().default(null),
  max_messages: alertMaxMessages.nullable().default(null),
});
/**
 * A rule as the alert service evaluates it: a project rule, or a personal or
 * team rule, which alone may carry filters. Project rules in alerts/*.yml
 * keep their own schema.
 */
export type EvaluatedAlertRule = CatalogAlertRule & {
  filters?: readonly AlertFilter[];
};
export function alertRule(
  stored: z.input<typeof storedAlertFields>,
  name: string,
  notify: string[] = [],
): EvaluatedAlertRule {
  const [dataset, metric] = stored.metric.split(".");
  if (!dataset || !metric) throw new Error("Invalid stored alert metric");
  const filters = stored.filters ?? [];
  return {
    name,
    metric: { dataset, metric },
    when: stored.condition,
    grain: stored.grain,
    severity: stored.severity,
    notify,
    ...(stored.max_messages && { max_messages: stored.max_messages }),
    ...(filters.length > 0 && { filters }),
    // One breakdown leaves an empty value out, as skip_empty does.
    ...(stored.breakdown && { by: [stored.breakdown], skip_empty: true }),
  };
}
