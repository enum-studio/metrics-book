import {
  isTrendGrainKey,
  trendGrainKey,
  trendSteps,
  type FilterSearch,
  type PageFilters,
} from "@metrics-book/charts/page-filters";
import type { PageAnswer } from "./pages.js";
import { ServiceError } from "./service-error.js";

/**
 * Refuses an export or a plan that asks a trend for a step it does not offer,
 * or names a place with no trend: the caller named the step, and the author's
 * in its place would pass for it.
 */
export function refuseTrendGrains(
  sections: PageAnswer["sections"],
  search: FilterSearch,
  applied: PageFilters,
) {
  const asked = Object.keys(search).filter((key) => isTrendGrainKey(key));
  if (asked.length === 0) return;
  const offered = new Map(
    sections.flatMap(({ blocks }, section) =>
      blocks.flatMap(({ trend }, block) =>
        trend === undefined
          ? []
          : [
              [
                trendGrainKey(section, block),
                trendSteps(trend, applied),
              ] as const,
            ],
      ),
    ),
  );
  for (const key of asked) {
    const steps = offered.get(key);
    const value = [search[key] ?? []].flat().join(",").slice(0, 40);
    if (steps?.some((each) => each === value)) continue;
    const places = [...offered.keys()];
    throw new ServiceError(
      400,
      "pages.grain_not_offered",
      steps === undefined
        ? `This page has no trend at ${key}.`
        : `The trend at ${key} cannot be read by ${value === "" ? "an empty step" : value} over this period.`,
      undefined,
      {
        field: `filters.${key}`,
        value,
        rule: "A trend is read at a step that gives it 3 to 120 points and that its metrics allow; its author's own step always is.",
        suggestion:
          steps !== undefined
            ? `Use ${steps.join(", ")}, or leave the key out for the page's own step.`
            : places.length > 0
              ? `Use ${places.join(", ")}.`
              : "Leave the key out: this page has no trend.",
      },
    );
  }
}
