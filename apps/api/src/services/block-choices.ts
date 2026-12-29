import {
  blockViewOf,
  blockViewOffer,
  offersView,
} from "@metrics-book/charts/block-view";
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
import {
  openRowsOf,
  openRowsPlace,
  openRowsPrefix,
  tableBreakdown,
  type OpenRows,
} from "@metrics-book/charts/table-breakdown";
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

type Sections = PageAnswer["sections"];

/** The places of the tables, each at the split asked for, whose rows fold out. */
const foldingTables = (sections: Sections) =>
  sections.flatMap(({ blocks }, section) =>
    blocks.flatMap(({ table }, block) =>
      table !== undefined && tableBreakdown(table) !== undefined
        ? [`${String(section)}.${String(block)}`]
        : [],
    ),
  );

/** Whether any of these filters says which rows of a table stand open. */
export const opensRows = (search: FilterSearch) =>
  Object.keys(search).some((key) => openRowsPlace(key) !== undefined);

/**
 * What names rows one by one in a search: a table opened row by row, which
 * opening every row shortens, and any other listed rows, which go only with
 * the table's keys.
 */
export function listedRows(search: FilterSearch) {
  const places = new Set(
    Object.keys(search).flatMap((key) => openRowsPlace(key) ?? []),
  );
  const tables = [...places].map((place) => {
    const prefix = openRowsPrefix(place);
    const { all, named } = openRowsOf(prefix, search);
    const listed = ["open", "closed"].some(
      (name) => [search[`${prefix}${name}`] ?? []].flat().length > 0,
    );
    return { opened: !all && named.length > 0, listed };
  });
  return {
    opened: tables.some(({ opened }) => opened),
    listed: tables.some(({ opened, listed }) => listed && !opened),
  };
}

/**
 * Refuses open rows for a place that holds no table whose rows fold out: the
 * caller would take the closed rows for the open ones. `sections` hold each
 * table at the split asked for. A row that is not in the table is no refusal,
 * since a table's rows change with the period; the export says it is missing.
 */
export function refuseOpenRows(sections: Sections, search: FilterSearch) {
  const places = foldingTables(sections);
  for (const [key, given] of Object.entries(search)) {
    const place = openRowsPlace(key);
    if (place === undefined) continue;
    const folds = places.includes(place);
    const value = [given].flat().join(",").slice(0, 80);
    if (folds && (!key.endsWith(".openall") || value === "1")) continue;
    throw new ServiceError(
      400,
      "pages.open_not_offered",
      folds
        ? `${key} opens every row when it is 1.`
        : `Block ${place} of this page is no table whose rows fold out.`,
      undefined,
      {
        field: `filters.${key}`,
        value,
        rule: "A row opens in a table with a breakdown, under the table's place on the page: `open` once for each row's key, or `openall` as 1.",
        suggestion: folds
          ? `Use ${key}=1, or leave the key out.`
          : places.length > 0
            ? `Use ${places.map((each) => `${openRowsPrefix(each)}open`).join(", ")}.`
            : "Leave the key out: no table of this page has rows that fold out.",
      },
    );
  }
}

/**
 * Refuses a picture that names a choice its page's blocks do not offer: a
 * metric, view, sort or unfolded part (`block-view.ts`). A picture alone takes
 * them, since it alone shows a block as its reader has it. `sections` hold
 * each block at the step and split asked for.
 */
export function refuseBlockViews(sections: Sections, search: FilterSearch) {
  for (const [key, given] of Object.entries(search)) {
    const asked = blockViewOf(key);
    if (asked === undefined) continue;
    const [section = -1, block = -1] = asked.place.split(".").map(Number);
    const offer = blockViewOffer(sections[section]?.blocks[block], asked);
    const values = [given].flat();
    if (offer !== undefined && offersView(offer, values)) continue;
    const offered =
      offer === undefined || offer.values instanceof RegExp
        ? offer?.words
        : offer.values.join(", ");
    throw new ServiceError(
      400,
      "pages.choice_not_offered",
      offer === undefined
        ? `Block ${asked.place} of this page has no choice named ${asked.view}.`
        : `A picture of this block cannot show ${asked.view} "${values.join(", ").slice(0, 80)}".`,
      undefined,
      {
        field: `filters.${key}`,
        value: values.join(",").slice(0, 80),
        rule: "A picture shows a block as its page lets a reader set it: each choice under the block's kind and place, with a value the block offers.",
        suggestion: offered
          ? `Use ${offered}, or leave the key out for the block as the page opens it.`
          : "Leave the key out for the block as the page opens it.",
      },
    );
  }
}

/** Refuses a picture's choice in any other file, which shows each block as its page opens it. */
export function refuseUnusedViews(search: FilterSearch) {
  for (const [key, given] of Object.entries(search)) {
    const asked = blockViewOf(key);
    if (asked === undefined) continue;
    throw new ServiceError(
      400,
      "pages.choice_not_offered",
      `Only a picture of a block shows it by ${asked.view}.`,
      undefined,
      {
        field: `filters.${key.slice(0, 80)}`,
        value: [given].flat().join(",").slice(0, 80),
        rule: "A page as text, a PDF or slides shows each block as the page opens it. Its trends take a step, its tables a split and open rows.",
        suggestion:
          "Leave the key out, or export the block with format png and block.",
      },
    );
  }
}

/** The open rows of one table as an export draws it, and the place their filters name. */
export type TableOpenRows = OpenRows & { place: string };

/**
 * Each table whose rows fold out with the rows `search` opens, by the table's
 * own inputs. Read before any block is left out, which would move its place.
 */
export const openRowsByTable = (
  sections: Sections,
  search: FilterSearch,
): ReadonlyMap<object, TableOpenRows> =>
  new Map(
    foldingTables(sections).flatMap((place) => {
      const [section = -1, block = -1] = place.split(".").map(Number);
      const table = sections[section]?.blocks[block]?.table;
      return table === undefined
        ? []
        : [
            [
              table,
              { ...openRowsOf(openRowsPrefix(place), search), place },
            ] as const,
          ];
    }),
  );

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

/** Whether the renderer draws a block, or the block as it draws it. */
type Shown = (
  block: PageAnswer["sections"][number]["blocks"][number],
  key: string | undefined,
  place: string,
) => boolean | PageAnswer["sections"][number]["blocks"][number] | undefined;

/** Each block as the renderer draws it, or undefined where it leaves it out. */
function drawnSections(sections: PageAnswer["sections"], shown: Shown) {
  const keys = blockChoiceKeys(sections);
  // An empty block keeps the places, so one place names both keys.
  return {
    keys,
    drawn: sections.map(({ blocks }, at) => ({
      blocks: blocks.map((block, index) => {
        const place = `${String(at)}.${String(index)}`;
        const visible = shown(block, keys[place], place);
        return visible === true ? block : visible || undefined;
      }),
    })),
  };
}

/**
 * Where the block at `place` stands on the page its renderer draws, which
 * leaves out the blocks of datasets the export does not read; undefined
 * where the renderer leaves that block out too.
 */
export function renderedPlace(
  sections: PageAnswer["sections"],
  place: string,
  shown: Shown,
) {
  return renderedPlaces(drawnSections(sections, shown).drawn).get(place);
}

/**
 * The filters an export's renderer sends, with each trend's step and each
 * table's split under the name the renderer finds that block by. It sees only
 * the export's own datasets, so where two trends share a first metric and the
 * first is left out, the second loses its number. Open rows are named by their
 * table's place, which moves up where a block or a section before it is gone.
 */
export function renderedBlockChoices(
  sections: PageAnswer["sections"],
  search: FilterSearch,
  shown: Shown,
) {
  const filters = Object.fromEntries(
    Object.entries(search).filter(
      ([key]) =>
        !isBlockChoiceKey(key) &&
        openRowsPlace(key) === undefined &&
        blockViewOf(key) === undefined,
    ),
  );
  const { keys, drawn } = drawnSections(sections, shown);
  const rendered = blockChoiceKeys(
    drawn.map(({ blocks }) => ({ blocks: blocks.map((block) => block ?? {}) })),
  );
  for (const [place, key] of Object.entries(rendered)) {
    const chosen = search[keys[place] ?? key];
    if (chosen !== undefined) filters[key] = chosen;
  }
  const places = renderedPlaces(drawn);
  for (const [key, value] of Object.entries(search)) {
    const place = openRowsPlace(key);
    const moved = place === undefined ? undefined : places.get(place);
    if (place !== undefined && moved !== undefined)
      filters[key.replace(openRowsPrefix(place), openRowsPrefix(moved))] =
        value;
    const view = blockViewOf(key);
    const shown = view === undefined ? undefined : places.get(view.place);
    if (view !== undefined && shown !== undefined)
      filters[`${view.kind}.${shown}.${view.view}`] = value;
  }
  return filters;
}

/** Where each block stands once those left out are gone, as `sectionsInView` (pages.ts) leaves them out. */
function renderedPlaces(
  sections: readonly { blocks: readonly unknown[] }[],
): Map<string, string> {
  const places = new Map<string, string>();
  let section = 0;
  for (const [at, { blocks }] of sections.entries()) {
    const kept = blocks.flatMap((block, index) =>
      block === undefined ? [] : [index],
    );
    for (const [to, from] of kept.entries())
      places.set(
        `${String(at)}.${String(from)}`,
        `${String(section)}.${String(to)}`,
      );
    if (kept.length > 0 || blocks.length === 0) section += 1;
  }
  return places;
}
