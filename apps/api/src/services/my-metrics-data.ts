import type { CatalogAlertRule, CatalogPage } from "../access/page-catalog.js";
import { catalogTag } from "./catalog-tree.js";

export function metricComparison(
  compare: string | undefined,
  shellDefault: unknown,
) {
  if (compare !== undefined) return compare;
  if (shellDefault === "prior_period") return "previous_period";
  if (shellDefault === "prior_year") return "last_year";
  return typeof shellDefault === "string" ? shellDefault : undefined;
}

function mentions(value: unknown, dataset: string, metric: string): boolean {
  if (Array.isArray(value))
    return value.some((entry) => mentions(entry, dataset, metric));
  if (typeof value !== "object" || value === null) return false;
  if (
    "dataset" in value &&
    value.dataset === dataset &&
    "metric" in value &&
    value.metric === metric
  )
    return true;
  return Object.values(value).some((entry) => mentions(entry, dataset, metric));
}

/** Sections have already passed the page service's page and dataset checks. */
export function pageMentionsMetric(
  sections: CatalogPage["sections"],
  metric: { dataset: string; name: string; tags: string[] },
  rules: readonly CatalogAlertRule[],
): boolean {
  return (
    mentions(sections, metric.dataset, metric.name) ||
    sections.some((section) =>
      section.blocks.some((block) =>
        Object.entries(block).some(([kind, input]) => {
          const ruleNames = input.rules;
          if (kind === "alerts" && Array.isArray(ruleNames))
            return rules.some(
              (rule) =>
                ruleNames.includes(rule.name) &&
                rule.metric.dataset === metric.dataset &&
                rule.metric.metric === metric.name,
            );
          const domain = catalogTag({ tags: metric.tags }, "domain") ?? "";
          if (kind === "metrics" || kind === "metric_list")
            return (
              typeof input.area !== "string" ||
              domain === input.area ||
              domain.startsWith(`${input.area}.`)
            );
          return (
            kind === "areas" &&
            catalogTag({ tags: metric.tags }, "tier") === "north_star" &&
            (!Array.isArray(input.areas) ||
              input.areas.includes(domain.split(".")[0] ?? ""))
          );
        }),
      ),
    )
  );
}
