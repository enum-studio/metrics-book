import type { Page } from "../data";

/** The page's layout, resolved into its three widths by `mb build`. */
export type LayoutDefinition = Page["layout_definition"];
export type LayoutWidth = keyof LayoutDefinition["widths"];
type Arrangement = LayoutDefinition["widths"]["desktop"];
type Part = keyof Arrangement["parts"];
type Parts = Arrangement["parts"];

/** The parts that stand with the filters unless the layout rows them apart. */
export type Extra = "freshness" | "views";

/**
 * One of the pieces at the top of a page: the title's header, and what may
 * stand outside it. `views` and `freshness` are rows of their own.
 */
export type Piece = "filters" | "head" | "tabs" | Extra;

/** What the filters' row holds in each of its groups, in order. */
export type BarGroups = Record<
  "end" | "middle" | "start",
  (Extra | "actions" | "filters")[]
>;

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
  /** The filters' own row by group. A header draws its filters its own way. */
  groups: BarGroups | undefined;
  /** Views and freshness in the title's row, around the page's buttons. */
  beside: { before: Extra[]; after: Extra[] };
  /** The rows of their own that views and freshness stand in. */
  extras: Partial<Record<Extra, { row: PieceRow; parts: Extra[] }>>;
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
  // Views and freshness stay with the filters, unless the layout rows them
  // apart from filters that have a row of their own under a plain header.
  const own = !bar && filters !== -1 && !inHead(filters);
  const beside: Placement["beside"] = { before: [], after: [] };
  const extras: Placement["extras"] = {};
  const inTitle = title === -1 ? [] : held(top[title] as Row);
  for (const part of ["views", "freshness"] as const) {
    const at = rowOf(part);
    if (!own || at === -1 || at === filters) continue;
    if (inHead(at)) {
      const buttons = inTitle.indexOf("actions");
      const before = buttons !== -1 && inTitle.indexOf(part) < buttons;
      beside[before ? "before" : "after"].push(part);
      continue;
    }
    const found = row(at) as PieceRow;
    const shared = Object.values(extras).find(
      (each) => each.row.name === found.name,
    );
    if (shared !== undefined) {
      const order = held(top[at] as Row);
      shared.parts.push(part);
      shared.parts.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      continue;
    }
    extras[part] = { row: found, parts: [part] };
    order.push([part, at]);
  }
  const away = new Set<string>([
    ...beside.before,
    ...beside.after,
    ...Object.values(extras).flatMap((each) => each.parts),
  ]);
  const inBar = (parts: readonly string[]) =>
    parts.filter(
      (part): part is BarGroups["start"][number] =>
        ["actions", "filters", "freshness", "views"].includes(part) &&
        !away.has(part),
    );
  const filtersRow = own ? top[filters] : undefined;
  return {
    groups: filtersRow && {
      start: inBar(filtersRow.start),
      middle: inBar(filtersRow.middle),
      end: inBar(filtersRow.end),
    },
    beside,
    extras,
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
