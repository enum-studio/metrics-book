import { keySegment } from "@metrics-book/charts/page-filters";
import { z } from "zod";
import type { CatalogBlock } from "../access/page-catalog.js";
import type { CatalogTree } from "./catalog-tree.js";
import { dataDays } from "./clock-days.js";
import { namesMetrics } from "./metric-links.js";

export const exportCatalogScope = z.object({
  row_scopes: z.record(z.string(), z.string().nullable()).default({}),
  query_datasets: z.array(z.string()),
  owner_metrics: z.array(z.string()).default([]),
  /** The bridge and drivers its blocks draw, as `dataset.metric/bridge`. */
  explained_metrics: z.array(z.string()).default([]),
  alert_receipts: z
    .record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u))
    .optional(),
  alert_sources: z.record(z.string(), z.string()),
  record_sources: z.record(z.string(), z.array(z.string())),
  attachment_sources: z
    .record(z.string(), z.record(z.string(), z.array(z.string())))
    .optional(),
  catalog_datasets: z.array(z.string()),
  /** What the page says of its entity, as whole queries (`entityReads`). */
  entity_reads: z
    .array(
      z.object({
        dataset: z.string(),
        aql: z.string(),
        filters: z.array(
          z.object({
            field: z.string(),
            operator: z.string(),
            values: z.array(z.union([z.string(), z.boolean()])),
          }),
        ),
      }),
    )
    .default([]),
  reference_date: z.iso.date(),
  /** Absent in an export asked for before the days were pinned. */
  days: dataDays.optional(),
});

const attachmentScope = z.object({
  metric: z.string(),
  from: z.iso.date(),
  to: z.iso.date(),
  narrow: z.record(z.string(), z.array(z.string())),
});

export function permitsAttachment(
  input: URLSearchParams,
  scope: z.infer<typeof attachmentScope>,
): boolean {
  const expected = new Map<string, string[]>([
    ["metric", [scope.metric]],
    ["from", [scope.from]],
    ["to", [scope.to]],
    ...Object.entries(scope.narrow).map(([key, values]): [string, string[]] => [
      `narrow.${key}`,
      values,
    ]),
  ]);
  // The trend asks with include_narrower=true, so a note narrowed on a
  // dimension the page leaves unfiltered shows as it does on screen. It only
  // widens the narrowing match; row rules still decide every record.
  const narrower = input.getAll("include_narrower");
  if (narrower.some((value) => value !== "true") || narrower.length > 1)
    return false;
  return (
    [...input.keys()].length === expected.size + narrower.length &&
    [...expected].every(([field, values]) => {
      const actual = input.getAll(field);
      return (
        actual.length === 1 &&
        actual[0] !== undefined &&
        values.includes(actual[0])
      );
    })
  );
}

export const exportFilters = z.array(
  z.union([
    exportCatalogScope,
    z.object({
      dataset: z.string(),
      condition: z.string(),
      waterfall: z
        .array(
          z.object({
            date: z.string(),
            range: z.object({ start: z.string(), end: z.string() }),
            metrics: z.array(z.string()),
          }),
        )
        .optional(),
    }),
    z.object({ alert_rules: z.array(z.string()) }),
    z.object({
      record_type: z.string(),
      entity_key: z.string().optional(),
      history: z.boolean().optional(),
      attachment: attachmentScope.optional(),
    }),
    z.object({
      field: z.string(),
      operator: z.string(),
      values: z.array(z.union([z.string(), z.boolean()])),
    }),
  ]),
);

export async function exportCatalogDatasets(
  blocks: CatalogBlock[],
  declared: readonly string[],
  described: string[],
  catalogTree: () => Promise<Pick<CatalogTree, "domains">>,
) {
  const areas = new Set<string>();
  for (const block of blocks) {
    if (
      block.metric_list ||
      block.glossary ||
      block.naming ||
      (typeof block.prose?.text === "string" && namesMetrics(block.prose.text))
    )
      return described;
    if (block.areas) {
      if (!Array.isArray(block.areas.areas)) return described;
      for (const area of block.areas.areas)
        if (typeof area === "string") areas.add(area);
    }
    if (typeof block.metrics?.area === "string") areas.add(block.metrics.area);
  }
  const includes = new Set(declared);
  if (areas.size) {
    for (const domain of (await catalogTree()).domains) {
      const area = domain.name?.replace(/^domain:/u, "").split(".")[0];
      if (area && areas.has(area))
        for (const metric of domain.metrics) includes.add(metric.dataset);
    }
  }
  return described.filter((name) => includes.has(name));
}

// A replacer function keeps the value literal: a string replacement would
// expand "$&" or "$`" in it, and the stored path would no longer match the
// entity filter. Like pages.ts, only the first segment is the parameter.
export function withParameter(path: string, name: string, value: string) {
  return path.replace(`[${name}]`, () => keySegment(value));
}
