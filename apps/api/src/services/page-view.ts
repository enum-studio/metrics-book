import { isDeepStrictEqual } from "node:util";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { ReadPool } from "./catalog.js";
import { readableFigures } from "./page-figures.js";
import { pageDatasets, visibleSections } from "./pages.js";
import type { DatasetCatalog } from "./query.js";
import { visibleDatasets } from "./visibility.js";

/**
 * The paths of these pages that this reader gets whole: no block left out and
 * none cut, for a dataset they may not open or a figure limited to a field they
 * see masked. What names a page's blocks by place, or counts over them, is told
 * only of these pages, so a block a reader may not see changes nothing they get.
 * A link to a page they may not open cuts no block. Cerbos or the tag read
 * failing refuses the request.
 */
export async function pagesReadWhole(
  deps: {
    pool: ReadPool;
    authorizer: Authorizer;
    catalog: DatasetCatalog;
  },
  principal: Principal,
  pages: readonly CatalogPage[],
): Promise<ReadonlySet<string>> {
  if (pages.length === 0) return new Set();
  const [described, queryable] = await Promise.all([
    visibleDatasets(deps.authorizer, deps.catalog, principal),
    visibleDatasets(deps.authorizer, deps.catalog, principal, "query"),
  ]);
  const every = new Set([
    ...deps.catalog.names(),
    ...pages.flatMap(({ sections }) => pageDatasets(sections)),
  ]);
  const whole = pages.map(({ sections }) =>
    visibleSections(sections, every, every),
  );
  const projected = pages.map(({ sections }) =>
    visibleSections(sections, new Set(described), new Set(queryable)),
  );
  const { pages: read } = await readableFigures(
    { ...deps, mayOpen: (paths) => Promise.resolve(new Set(paths)) },
    principal,
    projected,
  );
  return new Set(
    pages
      .filter((_, at) => isDeepStrictEqual(read[at], whole[at]))
      .map(({ path }) => path),
  );
}
