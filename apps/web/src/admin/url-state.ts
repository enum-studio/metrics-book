import type { SearchSchemaInput } from "@tanstack/react-router";
import type { AuditFilters } from "./data";

export function peopleSearch(search: { q?: unknown } & SearchSchemaInput): {
  q?: string;
} {
  return typeof search.q === "string" && search.q !== "" ? { q: search.q } : {};
}

const SHOWN = ["invited", "suspended", "no-access"] as const;
export type PeopleShown = (typeof SHOWN)[number];
/** The Access page: the tab, who is listed and what is searched for. The first of each needs no name. */
export type AccessSearch = { tab?: "rules"; show?: PeopleShown; q?: string };
export function accessSearch(
  search: { tab?: unknown; show?: unknown; q?: unknown } & SearchSchemaInput,
): AccessSearch {
  const show = SHOWN.find((each) => each === search.show);
  return {
    ...(search.tab === "rules" && { tab: "rules" }),
    ...(show !== undefined && { show }),
    ...peopleSearch(search),
  };
}
/** An address of the People page as it was, in the Access page's words. */
export function peoplePageSearch(
  search: { q?: unknown; view?: unknown } & SearchSchemaInput,
): AccessSearch {
  return {
    ...(search.view === "automatic" && { tab: "rules" }),
    ...(search.view === "no-access" && { show: "no-access" }),
    ...peopleSearch(search),
  };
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
