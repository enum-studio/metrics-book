import type { Principal } from "../access/principal.js";
import type { RefusedPart } from "./page-asks.js";
import type { Range } from "@metrics-book/charts/page-filters";
import type { PlannedQuery, ScalarAsk } from "./page-plan.js";
import type { PageAnswer } from "./pages.js";
import {
  outsideExport,
  waterfallCondition,
  withPinnedPeriods,
} from "./page-export-conditions.js";

const waterfallPart =
  /^waterfall:(?:current|comparison):(?:opening|closing|[0-7]:[0-3])$/u;

/** Unpinned datasets use ordinary queries. A waterfall on a pinned dataset
 * can need one date instead of all the dataset dates, or a preceding day. */
export function waterfallExportPlan(
  scope: NonNullable<Principal["page_export"]>,
  ranges: readonly (Range | null)[],
) {
  return (ask: ScalarAsk) => {
    if (!waterfallPart.test(ask.part)) return false;
    const pins = scope.conditions.filter(
      ({ dataset }) => dataset === ask.dataset,
    );
    return (
      pins.length > 1 ||
      (pins.length === 1 &&
        !ranges.some(
          (range) =>
            range &&
            range.start <= ask.range.start &&
            ask.range.end <= range.end,
        ))
    );
  };
}

/**
 * An export renderer's read keeps the bounds its block queries have on
 * `POST /api/v1/query`: only the export's own datasets, each query carrying
 * the export's dimension and entity filters, and its pinned periods added as
 * conditions. A query outside them is refused for its parts; it never runs.
 */
export function exportScoped(
  scope: NonNullable<Principal["page_export"]>,
  plan: readonly PlannedQuery[],
) {
  const planned: PlannedQuery[] = [];
  const outside: RefusedPart[] = [];
  for (const query of plan) {
    const filters = query.input?.filters ?? [];
    const carried =
      scope.query_datasets.includes(query.dataset) &&
      scope.filters.every((required) =>
        filters.some((actual) => sameFilter(actual, required)),
      );
    // The matched grant replaces all dataset date pins. Keep it exclusive
    // to waterfall parts under exactly the reviewed filters and transforms.
    const waterfall = query.exportWaterfall && {
      aql: query.aql,
      metrics: query.exportWaterfall,
    };
    const exactWaterfall =
      waterfall !== undefined &&
      query.parts.every(({ part }) => waterfallPart.test(part)) &&
      query.parts.length > 0 &&
      query.input !== undefined &&
      filters.length === scope.filters.length &&
      filters.every((actual, index) => {
        const expected = scope.filters[index];
        return expected !== undefined && sameFilter(actual, expected);
      }) &&
      !query.input.conditions.length &&
      !query.input.dateDrills.length &&
      !query.input.sorts.length;
    const granted =
      exactWaterfall &&
      waterfallCondition(scope, query.dataset, waterfall) !== undefined;
    if (!carried || (query.exportWaterfall && !granted)) {
      const error = outsideExport(
        query.dataset,
        "An export's page read runs only the queries its blocks may send on their own.",
      );
      for (const { block, part, priority } of query.parts)
        outside.push({ block, part, priority, error });
      continue;
    }
    planned.push({
      ...query,
      input: withPinnedPeriods(
        scope,
        query.dataset,
        query.input,
        granted ? waterfall : undefined,
      ),
    });
  }
  return { planned, outside };
}

type Filter = NonNullable<
  NonNullable<Principal["page_export"]>["filters"]
>[number];

/** The filter exactly, as `POST /api/v1/query`'s guard compares it: no modifier or aggregation. */
function sameFilter(
  actual: NonNullable<PlannedQuery["input"]>["filters"][number],
  required: Filter,
) {
  return (
    !("or" in actual) &&
    Object.keys(actual).length === 3 &&
    actual.field === required.field &&
    actual.operator === required.operator &&
    actual.values.length === required.values.length &&
    actual.values.every((value, index) => value === required.values[index])
  );
}

/**
 * The page's sections as an export of this format draws them: a block the
 * format leaves out stays in its place as an empty block, so it asks for
 * nothing and every other block keeps its id.
 */
export function exportedSections(
  page: Pick<PageAnswer, "sections"> & Partial<Pick<PageAnswer, "exports">>,
  format: string | undefined,
  /** A picture's one block, `<section>.<block>`: every other block is left out. */
  only?: string,
): PageAnswer["sections"] {
  if (format === undefined) return page.sections;
  return page.sections.map((section, at) => ({
    ...section,
    blocks: section.blocks.map((block, index) => {
      if (only !== undefined && only !== `${String(at)}.${String(index)}`)
        return {};
      const formats = Object.values(block)[0]?.exports ?? page.exports;
      return formats === undefined ||
        formats.some((each: string) => each === format)
        ? block
        : {};
    }),
  }));
}
