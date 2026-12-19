import type { Page } from "../data";

/** The page's layout, resolved into its three widths by `mb build`. */
export type LayoutDefinition = Page["layout_definition"];
export type LayoutWidth = keyof LayoutDefinition["widths"];
type Arrangement = LayoutDefinition["widths"]["desktop"];
type Part = keyof Arrangement["parts"];
type Parts = Arrangement["parts"];

/** One of the three pieces at the top of a page: the title's header, and what may stand outside it. */
export type Piece = "filters" | "head" | "tabs";

/** What a layout says of the row a piece stands in. */
export type PieceRow = {
  name: string;
  /** The row's own classes; `mb-bar` is read as the bar itself. */
  classes: string | undefined;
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
  /** The pieces in the order their rows stand. */
  order: Piece[];
  /** The header is one slim bar. */
  bar: boolean;
  /** The filters stand in a row above the title's. */
  filtersFirst: boolean;
  /** The filters are inside the title's header. */
  filtersInHead: boolean;
  /** The page's buttons end the filters' own row. */
  actionsWithFilters: boolean;
  /** The tabs in the title's row, on a line of the header under it, or apart. */
  tabs: "beside" | "under" | "apart";
  /** The questions stand under the sections, else they open in a sheet. */
  questionsBelow: boolean;
  parts: Parts;
  /** The row of each piece the layout places. */
  rows: Partial<Record<Piece, PieceRow>>;
  /** Save stands in the shell's top bar, which it does below 1024 only. */
  saveInTopBar: boolean;
};

type Row = Arrangement["top"][number];

const held = ({ start, middle, end }: Row) => [...start, ...middle, ...end];
const isBar = (row: Row | undefined) => row?.class.includes("mb-bar") === true;

export function placement(
  definition: LayoutDefinition,
  width: LayoutWidth = "desktop",
): Placement {
  const { top, body, below, parts, top_bar } = definition.widths[width];
  const rowOf = (part: Part) =>
    top.findIndex((row) => held(row).includes(part));
  const title = rowOf("title");
  const filters = rowOf("filters");
  const tabs = rowOf("tabs");
  const bar = isBar(top[title]) || filters === title;
  let last = title;
  if (bar) while (isBar(top[last + 1])) last += 1;
  else {
    const under = top[title + 1];
    if (under !== undefined && held(under).join() === "tabs") last += 1;
  }
  const inHead = (row: number) => row >= title && row <= last;
  // Rows as they stand; in one row the header leads and the filters end.
  // Tabs or filters that no row holds come last, never above the title.
  const after = (row: number) => (row === -1 ? top.length : row);
  const order: [Piece, number][] = [
    ["head", title],
    ["tabs", after(tabs)],
    ["filters", after(filters)],
  ];
  const row = (index: number): PieceRow | undefined => {
    const found = top[index];
    if (found === undefined) return undefined;
    return {
      name: found.row,
      classes:
        found.class.filter((each) => each !== "mb-bar").join(" ") || undefined,
      sticky: found.sticky,
      sideways: found.scroll === "sideways",
    };
  };
  return {
    rows: { head: row(title), filters: row(filters), tabs: row(tabs) },
    saveInTopBar: top_bar.includes("actions.save"),
    fills: body.scroll === "block",
    order: order.sort(([, a], [, b]) => a - b).map(([piece]) => piece),
    bar,
    filtersFirst: filters !== -1 && filters < title,
    filtersInHead: filters !== -1 && inHead(filters),
    actionsWithFilters:
      filters !== -1 && !inHead(filters) && rowOf("actions") === filters,
    tabs:
      tabs === -1
        ? "apart"
        : tabs === title
          ? "beside"
          : inHead(tabs)
            ? "under"
            : "apart",
    questionsBelow: below.includes("questions"),
    parts,
  };
}
