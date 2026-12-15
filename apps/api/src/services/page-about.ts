import type { CatalogPage } from "../access/page-catalog.js";

/**
 * The page's own answers. A sub page without any carries its parent's in the
 * catalog: nothing is found or listed twice by one sentence.
 */
export function ownAbout(
  page: CatalogPage,
  pages: readonly CatalogPage[],
): CatalogPage["about"] {
  const parent = pages.find(({ path }) => path === page.parent);
  return parent !== undefined &&
    JSON.stringify(parent.about) === JSON.stringify(page.about)
    ? undefined
    : page.about;
}
