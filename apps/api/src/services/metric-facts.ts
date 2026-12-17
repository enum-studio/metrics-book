import { withHeaderMetrics } from "./page-metric-names.js";
import type { CatalogPage, PageCatalog } from "../access/page-catalog.js";
import { pageResourceOf } from "../access/page-catalog.js";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { areaShown, inArea } from "./area-rule.js";
import { catalogTag } from "./catalog-tree.js";
import type { ModelTestsAnswer } from "./model-tests.js";
import { wholeFigures } from "./page-figures.js";
import { visibleHint, visibleHeader, visibleSections } from "./pages.js";
import type { DatasetCatalog } from "./query.js";
import { authorizeInChunks, visibleDatasets } from "./visibility.js";

/** The facts the metric definition page shows beside its sections (guides G6). */
export type TreeEdge = {
  operator: "sum" | "product" | "ratio";
  children: (
    | {
        visible: true;
        dataset: string;
        metric: string;
        label: string | null;
        date: string | null;
        sign: 1 | -1;
      }
    | { visible: false }
  )[];
};

/**
 * The metric's own sum, product and ratio edges as one reader may see them.
 * An edge with any child this reader may not see answers only that it is
 * there, with no visible sibling, as the tree and `where_it_sits` withhold an
 * incomplete edge.
 */
export function treeEdgesOf(
  edges: readonly {
    operator: "sum" | "product" | "ratio" | "influences";
    children: TreeEdge["children"];
  }[],
): TreeEdge[] {
  return edges.flatMap((edge) =>
    edge.operator === "influences"
      ? []
      : [
          {
            operator: edge.operator,
            children: edge.children.every((child) => child.visible)
              ? edge.children
              : [{ visible: false as const }],
          },
        ],
  );
}

/** The team of a metric's `budget:<team>` tag, else null. */
/**
 * Whether this channel may carry an email: only a person's own browser
 * session and `mb`, the first-party CLI. MCP, another OAuth client, an API
 * key, the public demo, an export renderer and an impersonating admin get a
 * person's name at most (docs/specs/2026-11-07-people-access.md).
 */
function emailChannel(principal: Principal): boolean {
  if (
    principal.kind !== "person" ||
    principal.impersonation !== undefined ||
    principal.page_export !== undefined ||
    principal.alert_test !== undefined
  )
    return false;
  const connection = principal.connection;
  if (principal.via === "browser") return connection?.kind === "session";
  return (
    (principal.via === "api" || principal.via === "cli") &&
    principal.client_id === "mb-cli" &&
    connection?.kind === "oauth" &&
    connection.id === "mb-cli"
  );
}

/**
 * The technical owner `access/domains.yml` declares for the metric's domain,
 * as this caller may read it: a team name crosses every channel, an email
 * only a person's own browser session and `mb`. Undefined leaves it out.
 */
export function technicalOwnerFor(
  principal: Principal,
  owner: string | null | undefined,
): string | null | undefined {
  if (owner === undefined || owner === null || !owner.includes("@"))
    return owner;
  return emailChannel(principal) ? owner : undefined;
}

export function budgetOwnerOf(tags: readonly string[]): string | null {
  const teams = tags
    .filter((tag) => tag.startsWith("budget:"))
    .map((tag) => tag.slice("budget:".length));
  return teams.length === 1 ? (teams[0] ?? null) : null;
}

/**
 * Every string a block holds, however deep: prose text, titles, captions. A
 * custom block's settings are its script's own words, so they name nothing.
 */
function strings(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value))
    for (const entry of value) strings(entry, found);
  else if (typeof value === "object" && value !== null)
    for (const [key, entry] of Object.entries(value))
      if (key !== "settings") strings(entry, found);
  return found;
}

const LINK = /\[\[([^[\]\n]*)\]\]/gu;

/** The metrics a page names, read once for any number of questions. */
type PageNames = {
  /** `dataset.metric`, from a block's reference, a column or a full link. */
  full: ReadonlySet<string>;
  /** A bare `[[key]]`, which means the metric of that name in a dataset the page reads. */
  bare: ReadonlySet<string>;
  datasets: ReadonlySet<string | undefined>;
};
type NamingPage = Pick<CatalogPage, "sections" | "hint">;

/**
 * The metrics a page names: in a block's metric reference, or in a `[[link]]`
 * of its prose or a hint.
 */
function namesOf(page: NamingPage): PageNames {
  const full = new Set<string>();
  const bare = new Set<string>();
  const datasets = new Set<string | undefined>();
  const link = (text: string) => {
    for (const [, key = ""] of text.matchAll(LINK))
      (key.includes(".") ? full : bare).add(key);
  };
  link(page.hint ?? "");
  for (const { blocks, hint } of page.sections) {
    link(hint ?? "");
    for (const block of blocks)
      for (const inputs of Object.values(block)) {
        for (const dataset of inputs.datasets ?? []) datasets.add(dataset);
        for (const entry of [
          inputs.metric,
          ...(inputs.metrics ?? []),
          ...(Array.isArray(inputs.columns) ? inputs.columns : []),
        ]) {
          if (typeof entry !== "object" || !("dataset" in entry)) continue;
          datasets.add(entry.dataset);
          if ("metric" in entry) full.add(`${entry.dataset}.${entry.metric}`);
        }
        for (const text of strings(inputs)) link(text);
      }
  }
  return { full, bare, datasets };
}

/** A page with its header's metrics among its blocks', which name them alike. */
const withHeader = (page: CatalogPage, header: CatalogPage["header"]) => ({
  ...page,
  sections: withHeaderMetrics(page.sections, header),
});

export type MetricRef = { dataset: string; metric: string };

const namesAny = (names: PageNames, metrics: readonly MetricRef[]) =>
  metrics.some(
    ({ dataset, metric }) =>
      names.full.has(`${dataset}.${metric}`) ||
      // Never the one of that name in another dataset.
      (names.bare.has(metric) && names.datasets.has(dataset)),
  );

/** Whether a page names the metric in a block's metric reference, or in a `[[link]]` of its prose or a hint. */
export const pageNames = (
  page: NamingPage,
  dataset: string,
  metric: string,
): boolean => namesAny(namesOf(page), [{ dataset, metric }]);

/**
 * The pages naming any of these metrics that this reader may see, guides and
 * dashboards alike. A page is shown to whoever the shell shows it to: Cerbos
 * decides it on its path, shell group and audience, as `getShell` does.
 * A figure limited by a `where` names nothing, for any reader: a mask or a row
 * rule may take it off the page for this one (page-figures.ts).
 */
export async function pagesNaming(
  deps: {
    pages: PageCatalog;
    authorizer: Authorizer;
    catalog: DatasetCatalog;
  },
  principal: Principal,
  metrics: readonly MetricRef[],
): Promise<{ path: string; title: string; kind: CatalogPage["kind"] }[]> {
  const inShell = new Set(
    deps.pages.shell.groups.flatMap((group) =>
      // The goals app entry is navigation, not a page.
      group.pages.flatMap((entry) =>
        typeof entry === "string"
          ? [entry]
          : "app" in entry
            ? []
            : [entry.page],
      ),
    ),
  );
  const candidates = deps.pages.pages.filter(
    (page) =>
      inShell.has(page.path) &&
      namesAny(namesOf(withHeader(page, page.header)), metrics),
  );
  if (candidates.length === 0) return [];
  // A block the page service would drop for this reader names nothing here.
  const [describable, queryable] = await Promise.all([
    visibleDatasets(deps.authorizer, deps.catalog, principal),
    visibleDatasets(deps.authorizer, deps.catalog, principal, "query"),
  ]);
  const shown = new Set(describable);
  const asked = new Set(queryable);
  const sections = wholeFigures(
    candidates.map((page) =>
      visibleSections(
        withHeader(page, visibleHeader(page.header, shown, asked)).sections,
        shown,
        asked,
      ),
    ),
  );
  const named = candidates.filter((page, index) =>
    namesAny(
      namesOf({
        ...visibleHint(page, shown),
        sections: sections[index] ?? [],
      }),
      metrics,
    ),
  );
  if (named.length === 0) return [];
  const resourceOf = pageResourceOf(deps.pages);
  const decisions = await authorizeInChunks(
    deps.authorizer,
    principal,
    "view",
    named.map(resourceOf),
  );
  return named.flatMap((page, index) =>
    decisions[index]
      ? [{ path: page.path, title: page.title, kind: page.kind }]
      : [],
  );
}

/**
 * The area a metric belongs to, by the Metrics Book's own rule
 * (`areaShown` in area-rule.ts): an area owns the metrics whose one `domain:`
 * tag is the area's name or starts with it and a dot, and it is named only
 * where the book shows it to this reader. `visibleCount` answers how many of
 * the area's declared headline metrics the reader may see.
 */
export async function areaOfMetric(
  areas: PageCatalog["areas"],
  attrs: unknown,
  visibleCount: (
    refs: readonly { dataset: string; metric: string }[],
  ) => Promise<number>,
): Promise<{ name: string; label: string } | null> {
  const domain = catalogTag(attrs, "domain");
  const found = (areas ?? []).find((area) => inArea(domain, area.name));
  if (found === undefined) return null;
  // The reader sees this metric, which is one of the area's own.
  const shown = areaShown(
    found,
    found.metrics === undefined ? 0 : await visibleCount(found.metrics),
    1,
  );
  return shown ? { name: found.name, label: found.label } : null;
}

export type MetricTrust = {
  tests: {
    passing: number;
    failing: number;
    total: number;
    last_run_at: string | null;
  };
};

/** The latest result of every test the reader may see on each mart the metric reads. */
export function trustOf(answers: readonly ModelTestsAnswer[]): MetricTrust {
  const latest = answers.flatMap((answer) =>
    answer.tests.flatMap((test) => (test.latest === null ? [] : [test.latest])),
  );
  return {
    tests: {
      passing: latest.filter((result) => result.status === "pass").length,
      failing: latest.filter(
        (result) => result.status === "fail" || result.status === "error",
      ).length,
      total: latest.length,
      last_run_at:
        latest
          .map((result) => result.recorded_at)
          .sort()
          .at(-1) ?? null,
    },
  };
}
