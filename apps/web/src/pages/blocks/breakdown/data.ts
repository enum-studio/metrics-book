import { queryOptions } from "@tanstack/react-query";
import {
  breakdownAql,
  breakdownGroups,
  breakdownLabel,
  breakdownUnsplit,
  figureAql,
} from "@metrics-book/charts/page-queries";
import { askedApart } from "../../apart";
import {
  metricDefinition,
  numberCell,
  runQuery,
  type PageMetricDescriptors,
} from "../../data";
import type { PageFilters } from "../../filters";
import type { PageViewer } from "../../viewer";
import { metricRefs, scopedInput, type Parameter } from "../types";

/** One tile's parts: its metric per category, whether the dimension splits it at all, and whether it has more categories than one query reads. */
export type TileParts = {
  values: Map<string, number | null>;
  splits: boolean;
  cut: boolean;
};

/**
 * The parts of every tile in a block that unfold by one dimension of one
 * dataset, by the tile's place in the block: one query, or one per date field
 * when the dataset's metrics have several, and the limited tiles' own. The page read plans none of it, so
 * a page whose tiles stay folded never pays for them.
 */
export const breakdownRead = (
  inputs: Readonly<Record<string, unknown>>,
  { dataset, by }: { dataset: string; by: string },
  filters: PageFilters,
  parameter: Parameter,
  viewer: PageViewer | null | undefined,
  descriptors?: PageMetricDescriptors,
) =>
  queryOptions({
    queryKey: [
      "pages",
      "breakdown",
      inputs.metrics,
      // Tiles with `period: false` break down every date (`breakdownGroups`).
      inputs.period === false,
      dataset,
      by,
      filters.range,
      // Tiles set against a plan hold complete days only.
      filters.planned === undefined ? null : [filters.planned, filters.days],
      filters.input,
      parameter,
      viewer,
    ],
    retry: false,
    queryFn: async ({ client, signal }) => {
      const refs = metricRefs(inputs.metrics).filter(
        (ref) => ref.dataset === dataset,
      );
      const dates = new Map<string, string | null>();
      for (const ref of refs) {
        const definition =
          descriptors?.[`${ref.dataset}.${ref.metric}`] ??
          (await metricDefinition(client, ref, viewer ?? undefined));
        dates.set(ref.metric, definition.values?.date ?? null);
      }
      const groups = breakdownGroups(
        inputs,
        (ref) =>
          ref.dataset === dataset ? (dates.get(ref.metric) ?? null) : null,
        filters,
      ).filter((group) => group.by === by);
      const parts = new Map<number, TileParts>();
      await Promise.all(
        groups.map(async (group) => {
          const answer = await askedApart(
            breakdownAql(group, group.range ?? filters.range),
            group.tiles.map((tile) => ({
              alias: `value_${String(tile.index)}`,
              name: figureAql(tile),
            })),
            (aql) =>
              runQuery(
                client,
                signal,
                dataset,
                aql,
                scopedInput(filters.input, parameter),
              ),
          );
          const at = (name: string) => answer.result.fields.indexOf(name);
          const category = at("category");
          // A count over entities no category holds answers a row of nothing.
          const rows = answer.result.records.filter((row) =>
            row.some((value) => value !== null),
          );
          for (const tile of group.tiles) {
            const value = at(`value_${String(tile.index)}`);
            parts.set(tile.index, {
              values: new Map(
                rows.map((row) => [
                  breakdownLabel(row[category]),
                  numberCell(row[value]),
                ]),
              ),
              splits: !breakdownUnsplit(answer.warnings, tile),
              cut: answer.has_more,
            });
          }
        }),
      );
      return parts;
    },
  });
