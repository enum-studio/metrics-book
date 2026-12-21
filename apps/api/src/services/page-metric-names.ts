import { drawnRefsOf } from "@metrics-book/charts/drawn-refs";
import { tableSplitsOf } from "@metrics-book/charts/page-filters";
import { waterfallOf, waterfallRefs } from "@metrics-book/charts/waterfall";
import { columnsOf, qualifiedField } from "@metrics-book/charts/page-queries";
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
    (block: (typeof blocks)[number]) => {
      const spec = block.waterfall && waterfallOf(block.waterfall);
      return spec ? waterfallRefs(spec) : [];
    },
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

/** The names a page shows whose meaning it can explain. */
export type PageNames = {
  /** `dataset.metric` */
  metrics: readonly string[];
  /** `model.field` */
  dimensions: readonly string[];
};

/**
 * The dimensions the page's blocks show by name, `model.field`, at most 64:
 * table columns, every split a table offers and the label it shows for its
 * rows, a pivot's two axes
 * and a map's category.
 */
export function describedDimensionNames(
  sections: CatalogPage["sections"],
): string[] {
  const blocks = sections.flatMap((section) => section.blocks);
  const names = [
    ...blocks.flatMap(({ table }) =>
      table === undefined
        ? []
        : [
            ...(typeof table.label === "string" ? [table.label] : []),
            ...columnsOf(table)
              .filter(({ kind }) => kind === "dimension")
              .map(({ name }) => name),
            ...tableSplitsOf(table).flatMap(({ rows, label }) =>
              label === undefined ? [rows] : [rows, label],
            ),
          ].map((name) => qualifiedField(table.rows, name)),
    ),
    ...blocks.flatMap(({ pivot }) => [pivot?.rows, pivot?.columns]),
    ...blocks.map(({ map }) => map?.category),
  ].filter((name) => typeof name === "string" && name.includes("."));
  return [...new Set(names as string[])].slice(0, CAP);
}

/**
 * What the page's drawings are told of, for the sections a principal may see:
 * the metrics a drawn built-in block names, and for a `custom` block the metrics
 * its page file names in its `settings` (a value that is a metric of a listed
 * dataset, as `net_sales` or `sales.net_sales`: a guess the catalog confirms),
 * else every metric of the datasets it lists. A page with no drawing wants
 * nothing, so it costs no read.
 */
export function drawnMetricWants(sections: CatalogPage["sections"]) {
  const metrics = new Set<string>();
  const custom: { datasets: string[]; named: string[] }[] = [];
  for (const section of sections)
    for (const block of section.blocks)
      for (const [kind, given] of Object.entries(block)) {
        const inputs = given as Record<string, unknown>;
        if (kind === "custom") {
          const datasets = Array.isArray(inputs.datasets)
            ? inputs.datasets.filter(
                (dataset): dataset is string => typeof dataset === "string",
              )
            : [];
          if (datasets.length > 0)
            custom.push({ datasets, named: settingsNames(inputs, datasets) });
          continue;
        }
        if (inputs.draw === undefined && inputs.code === undefined) continue;
        for (const { dataset, metric } of drawnRefsOf(kind, inputs))
          metrics.add(`${dataset}.${metric}`);
      }
  return { metrics: [...metrics], custom };
}

/** Every `dataset.metric` a block's settings could mean, whether or not it exists. */
function settingsNames(
  inputs: Record<string, unknown>,
  datasets: readonly string[],
): string[] {
  const settings = inputs.settings;
  if (typeof settings !== "object" || settings === null) return [];
  const names = new Set<string>();
  for (const value of Object.values(settings)) {
    for (const each of Array.isArray(value) ? value : [value]) {
      if (typeof each !== "string" || !/^[a-z][a-z0-9_.]{0,119}$/u.test(each))
        continue;
      const dot = each.indexOf(".");
      if (dot === -1)
        for (const dataset of datasets) names.add(`${dataset}.${each}`);
      else if (datasets.includes(each.slice(0, dot))) names.add(each);
    }
  }
  return [...names];
}
