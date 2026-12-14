import { queryOptions } from "@tanstack/react-query";
import {
  breakdownAql,
  breakdownGroups,
  pivotLabel,
} from "@metrics-book/charts/page-queries";
import {
  metricDefinition,
  numberCell,
  runQuery,
  type PageMetricDescriptors,
} from "../../data";
import type { PageFilters } from "../../filters";
import type { PageViewer } from "../../viewer";
import { metricRefs, scopedInput, type Parameter } from "../types";

/** One tile's parts: its metric per category, and whether the dimension splits it at all. */
export type TileParts = {
  values: Map<string, number | null>;
  splits: boolean;
};

/**
 * The parts of every tile in a block that unfold by one dimension of one
 * dataset, by the tile's place in the block: one query, or one per date field
 * when the dataset's metrics have several. The page read plans none of it, so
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
      dataset,
      by,
      filters.range,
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
      const groups = breakdownGroups(inputs, (ref) =>
        ref.dataset === dataset ? (dates.get(ref.metric) ?? null) : null,
      ).filter((group) => group.by === by);
      const parts = new Map<number, TileParts>();
      await Promise.all(
        groups.map(async (group) => {
          const answer = await runQuery(
            client,
            signal,
            dataset,
            breakdownAql(group, filters.range),
            scopedInput(filters.input, parameter),
          );
          const at = (name: string) => answer.result.fields.indexOf(name);
          const category = at("category");
          for (const { index, metric } of group.tiles) {
            const value = at(`value_${String(index)}`);
            parts.set(index, {
              values: new Map(
                answer.result.records.map((row) => [
                  pivotLabel(row[category]),
                  numberCell(row[value]),
                ]),
              ),
              splits: !answer.warnings.some(
                (warning) =>
                  warning.code === "breakdown_not_applied" &&
                  warning.metric.split(".").at(-1) === metric,
              ),
            });
          }
        }),
      );
      return parts;
    },
  });
