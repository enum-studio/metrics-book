import type { Authorizer } from "../access/authorize.js";
import { type PageCatalog, pageResourcesOf } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { DatasetCatalog } from "./query.js";
import { authorizeEach } from "./visibility.js";

/**
 * What a project says of the columns of a list of rows
 * (docs/specs/2026-12-16-rows-behind-a-number.md, R10, R12 and R13). It is
 * names alone and allows nothing: metric-rows-layout.ts looks each one up in
 * what the catalog shows the reader, and the list is their own query.
 */
export type RowsChoice = {
  /**
   * The columns chosen for a model's rows, as `model.field`: by the metric
   * asked for, as dataset.metric, or else for every metric.
   */
  columns: (model: string, metric: string) => readonly string[] | undefined;
  /** The entity page named by a field, where one alone is. */
  named: (label: string) => EntityPage | undefined;
  /** The entity page of a key, where one alone is. */
  entity: (key: string) => EntityPage | undefined;
  /** The models a dataset's row rules read. */
  ruled: (dataset: string) => readonly string[];
  /** The pages among these the reader may open. */
  open: (
    principal: Principal,
    pages: readonly string[],
  ) => Promise<ReadonlySet<string>>;
};
export type EntityPage = {
  /** The page's path, such as products/[product]. */
  page: string;
  /** The field whose value the path takes. */
  key: string;
  /** The field that names the entity. */
  label: string;
};

export function createRowsChoice({
  pages: catalog,
  authorizer,
  datasets,
}: {
  pages: Pick<PageCatalog, "pages" | "rows" | "metric_rows" | "shell">;
  authorizer: Authorizer;
  datasets: Pick<DatasetCatalog, "rowRules">;
}): RowsChoice {
  const chosen = new Map(Object.entries(catalog.rows ?? {}));
  const own = new Map(
    Object.entries(catalog.metric_rows ?? {}).map(
      ([metric, rows]) => [metric, new Map(Object.entries(rows))] as const,
    ),
  );
  const entities = catalog.pages.flatMap(
    ({ path, parent, dimension, entity_label }): EntityPage[] =>
      parent === null && dimension !== null && entity_label !== undefined
        ? [{ page: path, key: dimension, label: entity_label.dimension }]
        : [],
  );
  const only = (by: "key" | "label") => {
    const found = Map.groupBy(entities, (entity) => entity[by]);
    return (field: string) => {
      const [first, another] = found.get(field) ?? [];
      return another === undefined ? first : undefined;
    };
  };
  const resourcesOf = pageResourcesOf(catalog);
  return {
    columns: (model, metric) =>
      own.get(metric)?.get(model) ?? chosen.get(model),
    named: only("label"),
    entity: only("key"),
    ruled: (dataset) => [
      ...new Set(
        (datasets.rowRules?.(dataset) ?? []).map(
          ({ field }) => field.split(".", 1)[0] ?? field,
        ),
      ),
    ],
    async open(principal, paths) {
      const asked = catalog.pages.filter(({ path }) => paths.includes(path));
      if (asked.length === 0) return new Set();
      const allowed = await authorizeEach(
        authorizer,
        principal,
        "view",
        asked.map(resourcesOf),
      );
      return new Set(
        asked.filter((_, index) => allowed[index]).map(({ path }) => path),
      );
    },
  };
}
