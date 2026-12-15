import type { CatalogPage } from "../access/page-catalog.js";
import type { Queryable } from "./freshness.js";
import { firstSentence } from "./metric-text.js";
import type { SearchAnchor } from "./search-shapes.js";

/**
 * Finds reports by what they are for. Pages live in the build catalog, not in
 * catalog_node, so the caller's own pages go into the query as its input: the
 * statement never holds a page Cerbos did not allow, and a hidden one changes
 * no rank and no count.
 *
 * Words are matched by their stem and without filler words, so "which area
 * should we recruit in next" looks for area, recruit and next. A page counts
 * when it holds at least half of them, and both when there are only two.
 */
export const PAGE_SEARCH_SQL = `with asked as (
  select tsvector_to_array(to_tsvector('english', $2)) as words
), wanted as (
  select words, cardinality(words) as total,
         (select string_agg('''' || replace(replace(word, '\\', '\\\\'), '''', '''''') || '''', ' | ')
            from unnest(words) as word)::tsquery as query
    from asked
), pages as (
  select path, lower(title) = lower($2) or lower(path) = lower($2) or 'page:' || lower(path) = lower($2) as exact,
         setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', purpose), 'B') as words
    from jsonb_to_recordset($1::jsonb) as page(path text, title text, purpose text)
), matched as (
  select path, exact, coalesce(ts_rank(pages.words, query), 0) as weight, total,
         (select count(*) from unnest(wanted.words) as word where word = any(tsvector_to_array(pages.words))) as found
    from pages cross join wanted
)
select path, exact from matched
 where exact or (found > 0 and found * 2 >= total and (total <> 2 or found = 2))
 order by exact desc, found desc, weight desc, path
 limit $3`;

/** The answers as one text, in the page's order. */
const purposeOf = (page: CatalogPage) =>
  (page.about ?? []).flat().map(({ text }) => text);

/**
 * What finds a page: its title, and what it is for. A sub page without answers
 * of its own carries its parent's in the catalog, so it is found by its title
 * and the parent by the answers, not both by one sentence.
 */
function searchedText(page: CatalogPage, pages: readonly CatalogPage[]) {
  const parent = pages.find(({ path }) => path === page.parent);
  return parent !== undefined &&
    JSON.stringify(parent.about) === JSON.stringify(page.about)
    ? ""
    : purposeOf(page).join("\n");
}

export type PageHits = { anchors: SearchAnchor[]; truncated: boolean };

/**
 * The best of `visible` for the query, scored as a catalog hit of the same
 * rank is, so the two lists merge. `visible` holds only pages the caller may
 * open.
 */
export async function searchPages(
  db: Queryable,
  visible: readonly CatalogPage[],
  {
    query,
    labels,
    limit,
    rank,
  }: {
    query: string;
    labels: readonly string[] | undefined;
    limit: number;
    rank: (position: number) => number;
  },
): Promise<PageHits> {
  // A guide is read, not decided on: it answers no question of its own.
  const searched = visible.filter(
    (page) =>
      page.kind !== "guide" &&
      (labels === undefined ||
        labels.some((label) => page.labels?.includes(label) === true)),
  );
  if (searched.length === 0) return { anchors: [], truncated: false };
  const { rows } = await db.query<{ path: string; exact: boolean }>(
    PAGE_SEARCH_SQL,
    [
      JSON.stringify(
        searched.map((page) => ({
          path: page.path,
          title: page.title,
          purpose: searchedText(page, visible),
        })),
      ),
      query,
      limit + 1,
    ],
  );
  const byPath = new Map(searched.map((page) => [page.path, page]));
  return {
    truncated: rows.length > limit,
    anchors: rows.slice(0, limit).flatMap(({ path, exact }, index) => {
      const page = byPath.get(path);
      if (page === undefined) return [];
      return [
        {
          kind: "page" as const,
          id: `page:${path}`,
          name: page.title,
          summary: firstSentence(purposeOf(page)[0] ?? page.subtitle),
          aliases: [],
          labels: page.labels ?? [],
          score: rank(index + 1) + (exact ? 1 : 0),
          from_template: false,
        },
      ];
    }),
  };
}

/**
 * One list, best first. A library template is offered only when nothing of the
 * project matches, and a page is the project's.
 */
export function mergeHits(
  catalog: PageHits,
  pages: PageHits,
  { limit, templates }: { limit: number; templates: boolean },
): PageHits {
  const library = ({ id }: SearchAnchor) => id.startsWith("template:");
  const dropped = !templates && pages.anchors.length > 0;
  const own = catalog.anchors.filter((hit) => !library(hit));
  const merged = [
    // Stable: a catalog hit stays before a page of the same score.
    ...[...own, ...pages.anchors].sort((one, other) => other.score - one.score),
    ...(dropped ? [] : catalog.anchors.filter(library)),
  ];
  return {
    anchors: merged.slice(0, limit),
    truncated:
      (catalog.truncated && !(dropped && own.length === 0)) ||
      pages.truncated ||
      merged.length > limit,
  };
}
