import type { CatalogPage, PageCatalog } from "../access/page-catalog.js";

/** What an entity page is read for, and where its entities are listed. */
export type EntityParameter = {
  name: string;
  dimension: string;
  /** Left out when no dataset that holds the entities is the reader's to query. */
  choices?: { dataset: string; label: string | null };
};

/**
 * The dataset the page's header reads where it holds the label, so one query
 * names the entity and reads its facts, else the dataset whose label names
 * the entities, else another that holds them, whichever the reader may query.
 * The label is named only with a dataset that holds it, so it never names a
 * field of one the reader may not query.
 *
 * The page's switcher and the search by name both list the entities from here.
 */
export function entityParameter(
  page: CatalogPage,
  recordTypes: PageCatalog["record_types"],
  queryable: ReadonlySet<string>,
): EntityParameter | null {
  if (page.parameter === null || page.dimension === null) return null;
  const { dimension = null, dataset: named = null } = page.entity_label ?? {};
  const labelled = page.entity_label?.datasets ?? [];
  const holding = page.entity_datasets ?? [];
  const headed = page.header?.dataset;
  const dataset = [
    ...(headed !== undefined && labelled.includes(headed) ? [headed] : []),
    ...(named === null ? [] : [named]),
    ...holding.filter((name) => labelled.includes(name)),
    ...holding,
  ].find((name) => queryable.has(name));
  return {
    name: page.parameter,
    dimension:
      recordTypes.find((type) => type.entity === page.dimension)?.key ??
      page.dimension,
    ...(dataset !== undefined && {
      choices: {
        dataset,
        label: labelled.includes(dataset) ? dimension : null,
      },
    }),
  };
}
