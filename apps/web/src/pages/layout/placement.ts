import type { Page } from "../data";
import { classNames } from "./classes";

/** The page's layout, resolved into its three widths by `mb build`. */
export type LayoutDefinition = Page["layout_definition"];
export type LayoutWidth = keyof LayoutDefinition["widths"];
type Arrangement = LayoutDefinition["widths"]["desktop"];
type Settings = Arrangement["settings"];
type Body = Arrangement["body"];
export type Column = Body["columns"][number];
type Row = Arrangement["top"][number];

/** A part a row can hold. */
export type Part = Row["start"][number];
/** The page's buttons, each of which a row may place by its own name. */
export const MEMBERS = [
  "actions.save",
  "actions.usage",
  "actions.alert",
  "actions.export",
  "actions.space",
] as const;
export type Member = (typeof MEMBERS)[number];
export const isMember = (part: Part): part is Member =>
  (MEMBERS as readonly string[]).includes(part);
/** The group of buttons, or one of them. */
export const isActions = (part: Part) => part === "actions" || isMember(part);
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
  settings: Settings;
  /**
   * The one button whose box also holds the page's own actions, where no row has
   * the whole group. Undefined where one has: they stand in it.
   */
  own: Member | undefined;
  /** The buttons `actions` draws: those no row places by their own name. */
  grouped: ReadonlySet<Member>;
  /** The body's columns, in the file's order; none for one unnamed column. */
  columns: readonly Column[];
  /** The order the columns stack in where they do not stand side by side. */
  stack: readonly string[];
  tilesPerRow: number;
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
  classes: classNames(row.class.filter((each) => each !== "mb-bar")),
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
function completed(top: readonly Row[], saveInTopBar: boolean): PlacedRow[] {
  const rows = top.map(placedRow);
  if (!rowOf(rows, "title")) rows.unshift(alone("title", "title"));
  if (!rowOf(rows, "tabs")) rows.push(alone("tabs", "tabs"));
  if (!rowOf(rows, "filters")) rows.push(alone("filters", "filters"));
  const join = (part: Part, to: Part, group: Group) => {
    const at = rows.findIndex((row) => partsOf(row).includes(to));
    const row = rows[at];
    if (row !== undefined)
      rows[at] = { ...row, [group]: [...row[group], part] };
  };
  if (!rowOf(rows, "views")) join("views", "filters", "start");
  if (!rowOf(rows, "freshness")) join("freshness", "filters", "end");
  if (!rows.some((row) => partsOf(row).some(isActions)))
    join("actions", "title", "end");
  // The top bar's Save is drawn by the Save button itself, which has to stand
  // somewhere on the page.
  else if (
    saveInTopBar &&
    !rowOf(rows, "actions") &&
    !rowOf(rows, "actions.save")
  )
    join("actions.save", "title", "end");
  return rows;
}

export function placement(
  definition: LayoutDefinition,
  width: LayoutWidth = "desktop",
): Placement {
  const { top, body, below, settings, top_bar } = definition.widths[width];
  const saveInTopBar = top_bar.includes("actions.save");
  const rows = completed(top, saveInTopBar);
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
    settings,
    own: rowOf(rows, "actions")
      ? undefined
      : rows
          .flatMap(partsOf)
          .filter(isMember)
          // Save's box takes no room where the top bar has it.
          .toSorted(
            (left, right) =>
              Number(left === "actions.save") -
              Number(right === "actions.save"),
          )
          .at(0),
    grouped: new Set(MEMBERS.filter((member) => !rowOf(rows, member))),
    columns: body.columns,
    stack: body.stack,
    tilesPerRow: body.tiles.per_row,
    saveInTopBar,
  };
}
