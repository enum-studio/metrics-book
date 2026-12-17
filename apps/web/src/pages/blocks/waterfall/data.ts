import {
  waterfallRequests,
  waterfallRows,
  waterfallValue,
  waterfallFormats,
  type WaterfallRanges,
  type WaterfallRef,
  type WaterfallSpec,
} from "@metrics-book/charts/waterfall";
import { queryOptions } from "@tanstack/react-query";
import { sentence } from "../../../shell/text";
import { metricDefinition, type PageMetricDescriptors } from "../../data";
import {
  pagePart,
  partSource,
  readKeyed,
  type BlockRead,
  type QueryAnswer,
} from "../../page-read";
import type { PageViewer } from "../../viewer";

export function waterfallScalar(
  answer: QueryAnswer,
): string | number | null | undefined {
  const { fields, records } = answer.result;
  if (
    answer.masked_fields?.length ||
    fields.length !== 1 ||
    fields[0] !== "value" ||
    answer.has_more ||
    answer.total_rows !== records.length ||
    records.length > 1
  )
    return undefined;
  if (records.length === 0) return null;
  const row = records[0];
  if (row?.length !== 1) return undefined;
  return waterfallValue(row[0]);
}

/** The page read owns the filters, permissions and date of every scalar. */
export const waterfallQuery = (
  spec: WaterfallSpec | null,
  ranges: WaterfallRanges | null,
  source: BlockRead | undefined,
  descriptors: PageMetricDescriptors | undefined,
  viewer: PageViewer | null | undefined,
) =>
  queryOptions({
    ...readKeyed(
      ["pages", "waterfall", viewer, spec, ranges, descriptors],
      partSource(source, "waterfall"),
    ),
    enabled:
      spec !== null &&
      ranges !== null &&
      source !== undefined &&
      viewer != null,
    retry: false,
    queryFn: async ({ client, signal }) => {
      if (!spec || !ranges || !source)
        throw new Error("The waterfall needs a page read.");
      const requests = waterfallRequests(spec, ranges);
      const opening = requests[0];
      if (!opening) throw new Error("The waterfall needs an opening balance.");
      const values = new Map(
        await Promise.all(
          requests.map(async ({ part }) => {
            try {
              return [
                part,
                waterfallScalar(await pagePart(client, source, part, signal)),
              ] as const;
            } catch (error) {
              if (
                signal.aborted ||
                (error instanceof Error && error.name === "AbortError")
              )
                throw error;
              return [part, undefined] as const;
            }
          }),
        ),
      );
      const key = (ref: WaterfallRef) => `${ref.dataset}.${ref.metric}`;
      const visible = new Map(
        requests
          .filter(({ part }) => values.get(part) !== undefined)
          .map(({ ref }) => [key(ref), ref]),
      );
      const definitions =
        descriptors ??
        Object.fromEntries(
          await Promise.all(
            [...visible].map(
              async ([name, ref]) =>
                [
                  name,
                  await metricDefinition(client, ref, viewer ?? undefined),
                ] as const,
            ),
          ),
        );
      const descriptor = (ref: WaterfallRef) => definitions[key(ref)];
      const label = (ref: WaterfallRef) =>
        descriptor(ref)?.label ?? sentence(ref.metric);
      const format = (ref: WaterfallRef) => descriptor(ref)?.format ?? null;
      const rows = waterfallRows(
        spec,
        ranges,
        (part) => values.get(part),
        label,
      );
      const formats = waterfallFormats(spec, rows, format);
      return {
        rows,
        formats,
        label: spec.label ?? label(spec.count),
        openingDate: opening.range.start,
      };
    },
  });
