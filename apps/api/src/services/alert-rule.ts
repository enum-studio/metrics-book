import { z } from "zod";
import {
  alertCondition,
  type CatalogAlertRule,
} from "../access/page-catalog.js";

export const storedAlertFields = z.object({
  metric: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/u),
  condition: alertCondition,
  grain: z.enum(["day", "week", "month"]),
  severity: z.enum(["info", "warning", "critical"]),
});
export function alertRule(
  stored: z.infer<typeof storedAlertFields>,
  name: string,
  notify: string[] = [],
): CatalogAlertRule {
  const [dataset, metric] = stored.metric.split(".");
  if (!dataset || !metric) throw new Error("Invalid stored alert metric");
  return {
    name,
    metric: { dataset, metric },
    when: stored.condition,
    grain: stored.grain,
    severity: stored.severity,
    notify,
  };
}
