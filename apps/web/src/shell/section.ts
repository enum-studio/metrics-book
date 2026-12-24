import { nodeId } from "../catalog/lineage/node-id";

/**
 * The menu's sections, in the menu's order. The top bar names the one a page
 * belongs to on narrow screens, and the left column marks it as current.
 */
export const RESOURCE_SECTIONS = [
  { to: "/catalog/metrics", label: "Metrics" },
  { to: "/catalog/terms", label: "Terms" },
  { to: "/catalog/datasets", label: "Datasets" },
  { to: "/catalog/models", label: "dbt models" },
  { to: "/catalog/data-sources", label: "Data sources" },
  { to: "/catalog/reverse-etl", label: "Reverse ETL" },
  { to: "/catalog/policy-tags", label: "Policy tags" },
  { to: "/catalog", label: "Catalog" },
] as const;

export type ResourceSection = (typeof RESOURCE_SECTIONS)[number];

const OTHER_SECTIONS = {
  home: { to: "/", label: "Home" },
  guides: { to: "/guides", label: "Guides" },
  goals: { to: "/goals", label: "Goals" },
  saved: { to: "/saved", label: "Your space" },
  questions: { to: "/questions", label: "Questions" },
  search: { to: "/search", label: "Search" },
  alerts: { to: "/inbox", label: "Alerts" },
  sent: { to: "/sent", label: "Sent" },
  settings: { to: "/settings", label: "Settings" },
} as const;

export type Section =
  ResourceSection | (typeof OTHER_SECTIONS)[keyof typeof OTHER_SECTIONS];

/** Every section the top bar can name, each with the route it opens. */
export const ALL_SECTIONS: readonly Section[] = [
  ...RESOURCE_SECTIONS,
  ...Object.values(OTHER_SECTIONS),
];

/** A lineage node from a source pipeline, which Data sources lists. */
export function sourceLineageNode(node: string | undefined) {
  return node !== undefined &&
    /^(?:source|resource|raw_table|raw_column):/u.test(node)
    ? node
    : undefined;
}

function find(to: ResourceSection["to"]) {
  return RESOURCE_SECTIONS.find((section) => section.to === to);
}

/** The resource list a page belongs to, as its own breadcrumb names it. */
export function resourceSection(
  path: string,
  node?: string,
): ResourceSection | undefined {
  if (sourceLineageNode(node) !== undefined)
    return find("/catalog/data-sources");
  if (node !== undefined && nodeId(node).startsWith("dbt_model:"))
    return find("/catalog/models");
  // Catalog comes last, so a section inside it is found before it.
  return RESOURCE_SECTIONS.find(
    ({ to }) => path === to || path.startsWith(to + "/"),
  );
}

/**
 * The section the top bar names for a path, or none for a project page. On a
 * narrow screen the bar says "Guides" or "Saved" and the page's own large
 * heading steps aside, so the content starts higher. Guides holds its
 * overview, the Metrics Book, the core's guides under `/pages/help/` and
 * every address in `guides`: the pages of the shell's Guides tree and the
 * book group's guides, which only the shell knows.
 */
export function sectionOf(
  path: string,
  node?: string,
  guides: ReadonlySet<string> = new Set(),
): Section | undefined {
  const trimmed = path.replace(/(.)\/$/u, "$1");
  if (
    trimmed === "/guides" ||
    /^\/(book|pages\/help)(\/|$)/u.test(trimmed) ||
    guides.has(trimmed)
  )
    return OTHER_SECTIONS.guides;
  if (trimmed === "/") return OTHER_SECTIONS.home;
  if (/^\/(settings|admin)(\/|$)/u.test(trimmed))
    return OTHER_SECTIONS.settings;
  if (trimmed === "/search") return OTHER_SECTIONS.search;
  // What an assistant asks for is answered under Alerts, where it waits.
  if (trimmed === "/inbox" || trimmed.startsWith("/requests/"))
    return OTHER_SECTIONS.alerts;
  if (trimmed === "/sent") return OTHER_SECTIONS.sent;
  for (const own of ["goals", "saved", "questions"] as const) {
    const section = OTHER_SECTIONS[own];
    if (trimmed === section.to || trimmed.startsWith(section.to + "/"))
      return section;
  }
  return resourceSection(trimmed, node);
}
