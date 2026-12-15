import {
  DEFAULT_NUMBER_BRAND,
  formatValue,
  type NumberBrand,
} from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { metricQuery } from "../catalog/values/queries";
import { brandQuery } from "../shell/brand";
import { sentence } from "../shell/text";
import type { NotificationSettings } from "./notification-data";
type AlertRule = NotificationSettings["rules"][number];
export const PERIOD_LABELS = { day: "Daily", week: "Weekly", month: "Monthly" };

/** Writes a threshold the way the metric's own numbers are written. */
export type ThresholdFormat = (value: number | string) => string;
/** The brand's plain number format, with separators, before the metric's own is known. */
export const plainThreshold: ThresholdFormat = (value) =>
  threshold(value, null, DEFAULT_NUMBER_BRAND);
/** A whole threshold shows no cents it does not have; others keep the metric's decimals. */
function threshold(
  value: number | string,
  format: string | null,
  brand: NumberBrand,
) {
  return Number.isInteger(Number(value))
    ? formatValue(value, format, {
        ...brand,
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      })
    : formatValue(value, format, brand);
}

/**
 * The formatter the KPI tiles use (`formatValue`) with the metric's own format
 * from its catalog entry and the brand's locale and currency. While either is
 * loading or unavailable it writes the brand's plain format, never the raw number.
 */
export function useThresholdFormat(metric: string | null): ThresholdFormat {
  const entry = useQuery({
    ...metricQuery(metric ?? ""),
    enabled: metric !== null,
  });
  const brand = useQuery(brandQuery);
  const format = entry.data?.format;
  const numbers = brand.data ?? DEFAULT_NUMBER_BRAND;
  if (format === undefined || brand.data === undefined)
    return (value) => threshold(value, null, numbers);
  return (value) => threshold(value, format, numbers);
}

export function ConditionText({
  metric,
  when,
}: {
  metric: string | null;
  when: NonNullable<AlertRule["when"]>;
}) {
  // Only a threshold has a number to write, so only it reads the metric.
  const numeric = "above" in when || "below" in when;
  return (
    <>{conditionSummary(when, useThresholdFormat(numeric ? metric : null))}</>
  );
}

export function conditionSummary(
  condition: NonNullable<AlertRule["when"]>,
  format: ThresholdFormat = plainThreshold,
) {
  if ("change" in condition) {
    const directions = { "-": "Drops", "+": "Rises", "±": "Changes by" };
    const sign = condition.change[0];
    const direction =
      sign === "-" || sign === "+" || sign === "±"
        ? directions[sign]
        : "Changes by";
    const change = condition.change.replace(/^[+\-±]/u, "");
    const comparison =
      condition.against === "prior_period"
        ? "the previous period"
        : "last year";
    return `${direction} ${change} or more compared with ${comparison}`;
  }
  if ("above" in condition)
    return `Above ${format(condition.above)}${condition.at_most === undefined ? "" : ` and at most ${format(condition.at_most)}`}`;
  if ("below" in condition)
    return `Below ${format(condition.below)}${condition.at_least === undefined ? "" : ` and at least ${format(condition.at_least)}`}`;
  return "Outside the expected range";
}

export function RuleMetric({ name, label }: { name: string; label?: string }) {
  const [dataset, metric] = name.split(".");
  if (!dataset || !metric) return <span title={name}>{sentence(name)}</span>;
  return (
    <Link
      className="link"
      to="/catalog/metrics/$dataset/$metric"
      params={{ dataset, metric }}
      title={name}
    >
      {label ?? sentence(metric)}
    </Link>
  );
}
