import type { Page } from "../data";

/** The page's layout, resolved into its three widths by `mb build`. */
export type LayoutDefinition = Page["layout_definition"];
type Arrangement = LayoutDefinition["widths"]["desktop"];
type Part = keyof Arrangement["parts"];
type Parts = Arrangement["parts"];

/**
 * Where the page's parts stand, read from its layout
 * (docs/specs/2026-12-18-page-layouts.md). The desktop's arrangement shapes the
 * page's markup; the stylesheet draws the narrower widths' rows from that same
 * markup, as `packages/layouts` writes them, until the rows are drawn per width.
 */
export type Placement = {
  /** The one block fills the window and scrolls inside itself. */
  fills: boolean;
  /** The filters stand in a row above the title's. */
  filtersFirst: boolean;
  /** The filters share the title's row: one bar holds the top of the page. */
  oneBar: boolean;
  /** The page's buttons end the filters' own row. */
  actionsWithFilters: boolean;
  /** The tabs share the title's row. */
  tabsWithTitle: boolean;
  /** The questions stand under the sections, else they open in a sheet. */
  questionsBelow: boolean;
  parts: Parts;
};

export function placement(definition: LayoutDefinition): Placement {
  const { top, body, below, parts } = definition.widths.desktop;
  const rowOf = (part: Part) =>
    top.findIndex(({ start, middle, end }) =>
      [...start, ...middle, ...end].includes(part),
    );
  const title = rowOf("title");
  const filters = rowOf("filters");
  return {
    fills: body.scroll === "block",
    filtersFirst: filters !== -1 && filters < title,
    oneBar: filters !== -1 && filters === title,
    actionsWithFilters: filters !== title && rowOf("actions") === filters,
    tabsWithTitle: rowOf("tabs") === title,
    questionsBelow: below.includes("questions"),
    parts,
  };
}
