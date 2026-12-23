import type { Page } from "../data";

/** The page's layout, resolved into its three widths by `mb build`. */
export type LayoutDefinition = Page["layout_definition"];
export type LayoutWidth = keyof LayoutDefinition["widths"];
type Arrangement = LayoutDefinition["widths"]["desktop"];
type Parts = Arrangement["parts"];
type Row = Arrangement["top"][number];

/** A part a row can hold. */
export type Part = Row["start"][number];
export const GROUPS = ["start", "middle", "end"] as const;
export type Group = (typeof GROUPS)[number];

/** One row of the top of a page, as its layout writes it. */
export type PlacedRow = Record<Group, readonly Part[]> & {
  name: string;
  /** The row's own classes; `mb-bar` is read as the bar itself. */
  classes: string | undefined;
  /** It is of class `mb-bar`. */
  bar: boolean;
  /** It stays in view as the page scrolls. */
  sticky: boolean;
  /** It scrolls sideways in place of wrapping. */
  sideways: boolean;
};

/**
 * Where the page's parts stand at one width, read from its layout
 * (docs/specs/2026-12-18-page-layouts.md). The title's header takes the rows
 * that belong to it: in a bar the `mb-bar` rows after the title's, else a row
 * of tabs alone right under it.
 */
export type Placement = {
  /** The one block fills the window and scrolls inside itself. */
  fills: boolean;
  /** The rows in the order they stand, with every part in one. */
  rows: readonly PlacedRow[];
  /** The title's row. */
  head: PlacedRow;
  /** The rows the title's header takes with it, right after `head`. */
  lines: readonly PlacedRow[];
  /** The header is one slim bar. */
  bar: boolean;
  /** The filters stand in a row above the title's. */
  filtersFirst: boolean;
  /** The questions stand under the sections, else they open in a sheet. */
  questionsBelow: boolean;
  parts: Parts;
  /** Save stands in the shell's top bar, which it does below 1024 only. */
  saveInTopBar: boolean;
};

export const partsOf = (row: PlacedRow): readonly Part[] =>
  GROUPS.flatMap((group) => row[group]);

/** The row a part stands in, and its group there. */
export const rowOf = (rows: readonly PlacedRow[], part: Part) =>
  rows.find((row) => partsOf(row).includes(part));

const placedRow = (row: Row): PlacedRow => ({
  name: row.row,
  classes: row.class.filter((each) => each !== "mb-bar").join(" ") || undefined,
  bar: row.class.includes("mb-bar"),
  sticky: row.sticky,
  sideways: row.scroll === "sideways",
  start: row.start,
  middle: row.middle,
  end: row.end,
});

const alone = (name: string, part: Part): PlacedRow => ({
  name,
  classes: undefined,
  bar: false,
  sticky: false,
  sideways: false,
  start: [part],
  middle: [],
  end: [],
});

/**
 * The layout's rows with every part in one. A layout may leave a part out of
 * every row: the title then leads the page, the tabs and then the filters come
 * last, the saved views and the freshness stand with the filters and the
 * buttons end the title's row.
 */
function completed(top: readonly Row[]): PlacedRow[] {
  const rows = top.map(placedRow);
  if (!rowOf(rows, "title")) rows.unshift(alone("title", "title"));
  if (!rowOf(rows, "tabs")) rows.push(alone("tabs", "tabs"));
  if (!rowOf(rows, "filters")) rows.push(alone("filters", "filters"));
  const join = (part: Part, to: Part, group: Group) => {
    if (rowOf(rows, part)) return;
    const at = rows.findIndex((row) => partsOf(row).includes(to));
    const row = rows[at];
    if (row !== undefined)
      rows[at] = { ...row, [group]: [...row[group], part] };
  };
  join("views", "filters", "start");
  join("freshness", "filters", "end");
  join("actions", "title", "end");
  return rows;
}

export function placement(
  definition: LayoutDefinition,
  width: LayoutWidth = "desktop",
): Placement {
  const { top, body, below, parts, top_bar } = definition.widths[width];
  const rows = completed(top);
  const title = rows.findIndex((row) => partsOf(row).includes("title"));
  const filters = rows.findIndex((row) => partsOf(row).includes("filters"));
  const head = rows[title] ?? alone("title", "title");
  const bar = head.bar || filters === title;
  let last = title;
  if (bar) while (rows[last + 1]?.bar === true) last += 1;
  else {
    const under = rows[title + 1];
    if (under !== undefined && partsOf(under).join() === "tabs") last += 1;
  }
  return {
    fills: body.scroll === "block",
    rows,
    head,
    lines: rows.slice(title + 1, last + 1),
    bar,
    filtersFirst: filters < title,
    questionsBelow: below.includes("questions"),
    parts,
    saveInTopBar: top_bar.includes("actions.save"),
  };
}
