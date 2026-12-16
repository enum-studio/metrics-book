import {
  isTrendGrainKey,
  trendGrainKeys,
  trendSteps,
  type FilterSearch,
  type PageFilters,
} from "@metrics-book/charts/page-filters";
import type { PageAnswer } from "./pages.js";
import { ServiceError } from "./service-error.js";

/**
 * Refuses an export or a plan that asks a trend for a step it does not offer,
 * or names a chart the page does not have: the caller named the step, and the
 * author's in its place would pass for it.
 */
export function refuseTrendGrains(
  sections: PageAnswer["sections"],
  search: FilterSearch,
  applied: PageFilters,
) {
  const asked = Object.keys(search).filter((key) => isTrendGrainKey(key));
  if (asked.length === 0) return;
  const keys = trendGrainKeys(sections);
  const offered = new Map(
    sections.flatMap(({ blocks }, section) =>
      blocks.flatMap(({ trend }, block) => {
        const key = keys[`${String(section)}.${String(block)}`];
        return trend === undefined || key === undefined
          ? []
          : [[key, trendSteps(trend, applied)] as const];
      }),
    ),
  );
  for (const key of asked) {
    const steps = offered.get(key);
    const value = [search[key] ?? []].flat().join(",").slice(0, 40);
    if (steps?.some((each) => each === value)) continue;
    const charts = [...offered.keys()];
    throw new ServiceError(
      400,
      "pages.grain_not_offered",
      steps === undefined
        ? `This page has no trend named ${key}.`
        : `The trend ${key} cannot be read by ${value === "" ? "an empty step" : value} over this period.`,
      undefined,
      {
        field: `filters.${key}`,
        value,
        rule: "A trend is read at a step that gives it 3 to 120 points and that its metrics allow; its author's own step always is.",
        suggestion:
          steps !== undefined
            ? `Use ${steps.join(", ")}, or leave the key out for the page's own step.`
            : charts.length > 0
              ? `Use ${charts.join(", ")}.`
              : "Leave the key out: this page has no trend.",
      },
    );
  }
}

/**
 * The filters an export's renderer sends, with each trend's step under the
 * name the renderer finds that trend by. It sees only the export's own
 * datasets, so where two trends share a first metric and the first is left
 * out, the second loses its number.
 */
export function renderedTrendGrains(
  sections: PageAnswer["sections"],
  search: FilterSearch,
  shown: (block: PageAnswer["sections"][number]["blocks"][number]) => boolean,
) {
  const filters = Object.fromEntries(
    Object.entries(search).filter(([key]) => !isTrendGrainKey(key)),
  );
  const keys = trendGrainKeys(sections);
  // An empty block keeps the places, so one place names both keys.
  const rendered = trendGrainKeys(
    sections.map(({ blocks }) => ({
      blocks: blocks.map((block) => (shown(block) ? block : {})),
    })),
  );
  for (const [place, key] of Object.entries(rendered)) {
    const step = search[keys[place] ?? key];
    if (step !== undefined) filters[key] = step;
  }
  return filters;
}
