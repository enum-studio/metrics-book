import {
  blockChoiceKeys,
  isBlockChoiceKey,
  isTableSplitKey,
  isTrendGrainKey,
  tableSplitKeys,
  tableSplitsOf,
  trendGrainKeys,
  trendSteps,
  type FilterSearch,
  type PageFilters,
} from "@metrics-book/charts/page-filters";
import type { PageAnswer } from "./pages.js";
import { ServiceError } from "./service-error.js";

/**
 * Refuses an export or a plan that asks a block for what it does not offer, a
 * trend for a step or a table for a split, or names a block the page does not
 * have: the caller named it, and the author's in its place would pass for it.
 */
export function refuseBlockChoices(
  sections: PageAnswer["sections"],
  search: FilterSearch,
  applied: PageFilters,
) {
  refuseTrendGrains(sections, search, applied);
  refuseTableSplits(sections, search);
}

function refuseTableSplits(
  sections: PageAnswer["sections"],
  search: FilterSearch,
) {
  const asked = Object.keys(search).filter((key) => isTableSplitKey(key));
  if (asked.length === 0) return;
  const keys = tableSplitKeys(sections);
  const offered = new Map(
    sections.flatMap(({ blocks }, section) =>
      blocks.flatMap(({ table }, block) => {
        const key = keys[`${String(section)}.${String(block)}`];
        return key === undefined
          ? []
          : [[key, tableSplitsOf(table).map(({ rows }) => rows)] as const];
      }),
    ),
  );
  for (const key of asked) {
    const splits = offered.get(key);
    const values = [search[key] ?? []].flat();
    if (values.length === 1 && splits?.some((split) => split === values[0]))
      continue;
    const value = values.join(",").slice(0, 80);
    const tables = [...offered.keys()];
    throw new ServiceError(
      400,
      "pages.split_not_offered",
      splits === undefined
        ? `This page has no table named ${key}.`
        : `The table ${key} is not split by ${value === "" ? "an empty name" : value}.`,
      undefined,
      {
        field: `filters.${key}`,
        value,
        rule: "A table is split by one of the dimensions its page offers.",
        suggestion:
          splits !== undefined
            ? `Use ${splits.join(", ")}, or leave the key out for the one the page opens on.`
            : tables.length > 0
              ? `Use ${tables.join(", ")}.`
              : "Leave the key out: no table of this page offers several splits.",
      },
    );
  }
}

function refuseTrendGrains(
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
 * The filters an export's renderer sends, with each trend's step and each
 * table's split under the name the renderer finds that block by. It sees only
 * the export's own datasets, so where two trends share a first metric and the
 * first is left out, the second loses its number.
 */
export function renderedBlockChoices(
  sections: PageAnswer["sections"],
  search: FilterSearch,
  shown: (
    block: PageAnswer["sections"][number]["blocks"][number],
    key: string | undefined,
    place: string,
  ) => boolean | PageAnswer["sections"][number]["blocks"][number] | undefined,
) {
  const filters = Object.fromEntries(
    Object.entries(search).filter(([key]) => !isBlockChoiceKey(key)),
  );
  const keys = blockChoiceKeys(sections);
  // An empty block keeps the places, so one place names both keys.
  const rendered = blockChoiceKeys(
    sections.map(({ blocks }, at) => ({
      blocks: blocks.map((block, index) => {
        const place = `${String(at)}.${String(index)}`;
        const visible = shown(block, keys[place], place);
        return visible === true ? block : visible || {};
      }),
    })),
  );
  for (const [place, key] of Object.entries(rendered)) {
    const chosen = search[keys[place] ?? key];
    if (chosen !== undefined) filters[key] = chosen;
  }
  return filters;
}
