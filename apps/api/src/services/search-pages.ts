import type { CatalogPage } from "../access/page-catalog.js";
import type { Queryable } from "./freshness.js";
import { firstSentence } from "./metric-text.js";
import { ownAbout, questionsOf } from "./page-about.js";
import type { SearchAnchor } from "./search-shapes.js";

/**
 * Finds reports by what they are for. Pages live in the build catalog, not in
 * catalog_node, so the caller's own pages go into the query as its input: the
 * statement never holds a page Cerbos did not allow, and a hidden one changes
 * no rank and no count.
 *
 * Words are matched by their stem and without filler words, so "which area
 * should we recruit in next" looks for area, recruit and next. A page counts
 * when it holds at least half of them, and both when there are only two. At most
 * 64 words count, the first by the alphabet, and each page is read into words
 * once, so a query of the longest length stays far from the statement timeout.
 */
export const PAGE_SEARCH_SQL = `with asked as (
  select (tsvector_to_array(to_tsvector('english', $2)))[1:64] as words
), wanted as materialized (
  select words, cardinality(words) as total,
         (select string_agg('''' || replace(replace(word, '\\', '\\\\'), '''', '''''') || '''', ' | ')
            from unnest(words) as word)::tsquery as query
    from asked
), pages as materialized (
  select *, tsvector_to_array(words) as held from (
  select path, lower(title) = lower($2) or lower(path) = lower($2) or 'page:' || lower(path) = lower($2) as exact,
         setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', purpose), 'B') as words
    from jsonb_to_recordset($1::jsonb) as page(path text, title text, purpose text)
  ) as read
), matched as materialized (
  select path, exact, coalesce(ts_rank(pages.words, query), 0) as weight, total,
         (select count(*) from unnest(wanted.words) as word where word = any(pages.held)) as found
    from pages cross join wanted
)
select path, exact from matched
 where exact or (found > 0 and found * 2 >= total and (total <> 2 or found = 2))
 order by exact desc, found desc, weight desc, path
 limit $3`;

const textsOf = (about: CatalogPage["about"]) =>
  (about ?? []).flat().map(({ text }) => text);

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
      page.search !== false &&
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
          // A sub page with its parent's answers is found by its title.
          purpose: textsOf(ownAbout(page, visible)).join("\n"),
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
          summary: firstSentence(questionsOf(page.about)[0] ?? page.subtitle),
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
