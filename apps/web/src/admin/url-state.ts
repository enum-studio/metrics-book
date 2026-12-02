import type { SearchSchemaInput } from "@tanstack/react-router";
import type { AuditFilters } from "./data";

export function peopleSearch(search: { q?: unknown } & SearchSchemaInput): {
  q?: string;
} {
  return typeof search.q === "string" && search.q !== "" ? { q: search.q } : {};
}

export const AUDIT_FIELDS = [
  "principal",
  "decision",
  "via",
  "from",
  "to",
  "cursor",
] as const;
export function auditSearch(
  search: { [K in keyof AuditFilters]?: unknown } & SearchSchemaInput,
): AuditFilters {
  return Object.fromEntries(
    AUDIT_FIELDS.flatMap((key) =>
      typeof search[key] === "string" && search[key] !== ""
        ? [[key, search[key]]]
        : [],
    ),
  );
}

export const USAGE_REPORT_RANGES = ["7d", "30d", "90d"] as const;
/** The Usage report range: 30 days unless the link says 7 or 90. */
export function usageReportSearch(
  search: { range?: unknown } & SearchSchemaInput,
): { range: (typeof USAGE_REPORT_RANGES)[number] } {
  return {
    range: USAGE_REPORT_RANGES.find((range) => range === search.range) ?? "30d",
  };
}
