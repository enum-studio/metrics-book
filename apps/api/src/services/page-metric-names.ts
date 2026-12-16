import { statementLines } from "@metrics-book/charts/profit-and-loss";
import type { CatalogPage } from "../access/page-catalog.js";

const CAP = 64;

/**
 * The metrics whose descriptor the page's blocks read, at most 64: tiles and
 * trends (drawn by a custom block or not) over the whole page first, then
 * notices, table metric columns, pivot and map metrics, then profit and loss
 * lines, so a table, notice, pivot, map or statement early on the page never
 * uses up the cap before a later tile.
 */
export function descriptorMetricNames(sections: CatalogPage["sections"]) {
  const names = new Set<string>();
  const full = (entries: readonly (string | object)[]) => {
    for (const entry of entries) {
      if (
        typeof entry !== "object" ||
        !("metric" in entry) ||
        typeof entry.metric !== "string" ||
        !("dataset" in entry) ||
        typeof entry.dataset !== "string"
      )
        continue;
      names.add(`${entry.dataset}.${entry.metric}`);
      if (names.size === CAP) return true;
    }
    return false;
  };
  const blocks = sections.flatMap((section) => section.blocks);
  for (const pick of [
    (block: (typeof blocks)[number]) =>
      (block.kpi_tiles ?? block.trend)?.metrics ?? [],
    (block: (typeof blocks)[number]) =>
      block.notice?.metric === undefined ? [] : [block.notice.metric],
    (block: (typeof blocks)[number]) =>
      Array.isArray(block.table?.columns) ? block.table.columns : [],
    (block: (typeof blocks)[number]) => block.pivot?.metrics ?? [],
    (block: (typeof blocks)[number]) => block.map?.metrics ?? [],
    (block: (typeof blocks)[number]) =>
      block.profit_and_loss === undefined
        ? []
        : statementLines(block.profit_and_loss).flatMap(
            (line) => line.ref ?? [],
          ),
  ])
    for (const block of blocks) if (full(pick(block))) return [...names];
  return [...names];
}

/**
 * The sections with a header's metrics before them, for what is read of every
 * metric a page names: its description and how fresh it is.
 */
export const withHeaderMetrics = (
  sections: CatalogPage["sections"],
  header: CatalogPage["header"],
): CatalogPage["sections"] => {
  const metrics = (header?.facts ?? []).flatMap((fact) =>
    "metric" in fact ? [{ metric: fact.metric, dataset: fact.dataset }] : [],
  );
  return metrics.length === 0
    ? sections
    : [{ blocks: [{ kpi_tiles: { metrics } }] }, ...sections];
};
