/**
 * The top of a dashboard, drawn from its layout's rows: each part is one
 * component, placed in the row and the group the layout names.
 *
 * A row is drawn one of two ways. The arrangements the core's own stylesheets
 * draw (the filters' bar, the title with its tabs beside it, the one slim bar)
 * keep their parts as direct children. Any other row puts each group in a box
 * of its own (rows.css): start stands left, end right, and the middle between
 * them where it fits, else on a line of its own.
 */
import { Fragment, type ReactNode } from "react";
import { classNames } from "./classes";
import {
  GROUPS,
  isActions,
  isMember,
  MEMBERS,
  partsOf,
  rowOf,
  type Group,
  type Member,
  type Part,
  type PlacedRow,
  type Placement,
} from "./placement";
import { movable } from "./typing";
import "./rows.css";

/** What the filters' bar holds besides its chips, from the parts of its row. */
export type BarSlots = {
  /** Before the chips. */
  before?: ReactNode;
  /** After the chips: the saved views, and what the row puts with them. */
  views?: ReactNode;
  /** The row's middle group, where the chips are in its start. */
  middle?: ReactNode;
  /** At the bar's end, before Reset filters. */
  trailing?: ReactNode;
  /** At the bar's end, from the page's buttons on. */
  actions?: ReactNode;
  /** More than saved views stands with the chips, so the bar is drawn without any. */
  framed?: boolean;
  /** The chips end their row. */
  atEnd?: boolean;
};

/** A row as the box it is drawn on reads it; without a name it marks no row. */
export type DrawnRow = {
  name?: string | undefined;
  classes: string | undefined;
  sticky: boolean;
  sideways: boolean;
};

/** The parts of a page but its title; one the page has nothing for is left out. */
export type TopParts = {
  filters?: (row: DrawnRow, slots: BarSlots) => ReactNode;
  views?: ReactNode;
  freshness?: ReactNode;
  /** `onBar`: they stand in the filters' own row; `member`: that one alone. */
  actions?: (onBar: boolean, member?: Member) => ReactNode;
  /** The buttons there is something to draw for; all of them where left out. */
  members?: ReadonlySet<Member> | undefined;
  /** With the tabs' own row, where that is not the title's. */
  tabs?: ((row: DrawnRow | undefined) => ReactNode) | undefined;
};

/** Saved views and freshness are drawn by the filters' bar they stand next to. */
const withFilters = (part: Part) => part === "views" || part === "freshness";

/** A slot's parts in their order, keyed so one stays itself as others come and go. */
const list = (parts: readonly Part[], draw: (part: Part) => ReactNode) =>
  parts.length === 0
    ? undefined
    : parts.map((part) => <Fragment key={part}>{draw(part)}</Fragment>);

/** The filters' bar as its row's frame: every other part of the row is in it. */
function frameSlots(row: PlacedRow, draw: (part: Part) => ReactNode): BarSlots {
  const at = GROUPS.find((group) => row[group].includes("filters")) ?? "start";
  const own = row[at];
  const split = own.indexOf("filters");
  const before = [
    ...GROUPS.slice(0, GROUPS.indexOf(at)).flatMap((group) => row[group]),
    ...own.slice(0, split),
  ];
  let after = own.slice(split + 1);
  let end = at === "end" ? [] : row.end;
  // Freshness that closes the middle group ends the bar.
  if (at === "middle" && after.at(-1) === "freshness") {
    after = after.slice(0, -1);
    end = ["freshness", ...end];
  }
  const buttons = end.findIndex(isActions);
  const cut = buttons === -1 ? end.length : buttons;
  return {
    before: list(before, draw),
    views: list(after, draw),
    middle: list(at === "start" ? row.middle : [], draw),
    trailing: list(end.slice(0, cut), draw),
    actions: list(end.slice(cut), draw),
    framed: partsOf(row).some((part) => part !== "filters" && part !== "views"),
    atEnd: at === "end",
  };
}

/**
 * The filters' box inside the title's header: it takes the saved views and the
 * freshness that stand next to it in its group.
 */
function headerSlots(
  parts: readonly Part[],
  group: Group,
  draw: (part: Part) => ReactNode,
) {
  const at = parts.indexOf("filters");
  let from = at;
  while (from > 0 && withFilters(parts[from - 1] ?? "title")) from -= 1;
  let to = at + 1;
  while (withFilters(parts[to] ?? "title")) to += 1;
  let after = parts.slice(at + 1, to);
  const closes = group === "middle" && after.at(-1) === "freshness";
  if (closes) after = after.slice(0, -1);
  const slots: BarSlots = {
    before: list(parts.slice(from, at), draw),
    views: list(after, draw),
    trailing: closes ? list(["freshness"], draw) : undefined,
    framed: parts.slice(from, to).includes("freshness"),
  };
  return { from, to, slots };
}

/** The title's row as the core's own stylesheets draw it. */
function plain(row: PlacedRow, bar: boolean) {
  const [first, second, ...rest] = row.start;
  return (
    first === "title" &&
    (second === undefined || second === "tabs") &&
    rest.length === 0 &&
    (row.end.length === 0 || row.end.join() === "actions") &&
    (row.middle.length === 0 ||
      (bar &&
        row.middle.includes("filters") &&
        row.middle.every((part) => part === "filters" || withFilters(part))))
  );
}

export function PageTop({
  placed,
  parts,
  title,
  apart,
  live,
}: {
  placed: Placement;
  parts: TopParts;
  title: ReactNode;
  /** The header has no line for the tabs: they stand under it. */
  apart: boolean;
  /** On the page on screen, where the rows' names and classes hold. */
  live: boolean;
}) {
  const { rows, head, lines, bar } = placed;
  const tabsRow = rowOf(rows, "tabs");
  const tabsInHeader =
    tabsRow !== undefined && (tabsRow === head || lines.includes(tabsRow));
  const under = apart && tabsInHeader;
  const drawnTabs = parts.tabs !== undefined && !under;
  const has: Record<Part, boolean> = {
    title: true,
    tabs: drawnTabs,
    filters: parts.filters !== undefined,
    views: Boolean(parts.views),
    freshness: Boolean(parts.freshness),
    actions: parts.actions !== undefined,
    ...(Object.fromEntries(
      MEMBERS.map((member) => [
        member,
        parts.actions !== undefined && (parts.members?.has(member) ?? true),
      ]),
    ) as Record<Member, boolean>),
    // They stand under the sections or in a sheet, never in a row.
    questions: false,
  };
  const shown = (row: PlacedRow): PlacedRow => ({
    ...row,
    start: row.start.filter((part) => has[part]),
    middle: row.middle.filter((part) => has[part]),
    end: row.end.filter((part) => has[part]),
  });
  const titleRow = shown(head);

  const draw = (part: Part, onBar = false): ReactNode => {
    if (isMember(part)) return parts.actions?.(onBar, part);
    switch (part) {
      case "title": {
        const classed = live
          ? classNames(placed.settings.title.class)
          : undefined;
        return (
          <div
            className={[bar ? "fill-title" : "page-head-title", classed]
              .filter(Boolean)
              .join(" ")}
            data-mb-part="title"
            data-classed={classed === undefined ? undefined : ""}
          >
            {title}
          </div>
        );
      }
      case "tabs":
        // Beside other parts the nav is no row of its own (`line` below).
        return parts.tabs?.(undefined);
      case "actions":
        return parts.actions?.(onBar);
      case "views":
        return parts.views;
      case "freshness":
        return parts.freshness;
      case "filters":
      case "questions":
        return null;
    }
  };

  /** A group's box: its parts in order, the filters with what stands next to them. */
  const box = (row: PlacedRow, group: Group) => {
    const held = row[group];
    if (held.length === 0) return null;
    const filters = held.includes("filters")
      ? headerSlots(held, group, draw)
      : undefined;
    return (
      <div key={group} {...movable} data-mb-group={group}>
        {held.map((part, at) => {
          if (filters !== undefined && at >= filters.from && at < filters.to)
            return part === "filters" ? (
              <Fragment key={part}>
                {parts.filters?.(
                  { ...row, name: undefined, classes: undefined },
                  filters.slots,
                )}
              </Fragment>
            ) : null;
          return <Fragment key={part}>{draw(part)}</Fragment>;
        })}
      </div>
    );
  };
  // The end floats before the middle stands between the two.
  const boxes = (row: PlacedRow) =>
    (["start", "end", "middle"] as const).map((group) => box(row, group));

  /** A row that is not the title's. */
  const line = (row: PlacedRow) => {
    const held = shown(row);
    const names = partsOf(held);
    if (names.includes("filters"))
      return (
        <Fragment key="filters">
          {parts.filters?.(
            held,
            frameSlots(held, (part) => draw(part, true)),
          )}
        </Fragment>
      );
    if (names.length === 0) return null;
    if (names.join() === "tabs")
      return <Fragment key="tabs">{parts.tabs?.(row)}</Fragment>;
    return (
      <div
        key={`row:${row.name}`}
        className={["page-row", row.classes].filter(Boolean).join(" ")}
        data-mb-row={row.name}
        data-mb-grouped=""
        data-scroll={row.sideways ? "sideways" : undefined}
      >
        {boxes(held)}
      </div>
    );
  };

  // Parts and rows are siblings of one list under their own keys, so one stays
  // itself as a width moves it between the title's row and a line of its own.
  const header = () => {
    const asCore = plain(titleRow, bar);
    const middle =
      titleRow.middle.length > 0
        ? headerSlots(titleRow.middle, "middle", draw)
        : undefined;
    const own = asCore
      ? [
          <Fragment key="title">{draw("title")}</Fragment>,
          // The buttons right after the title, so tabs that take a line of
          // their own leave them on the title's.
          titleRow.end.length > 0 && (
            <Fragment key="actions">{draw("actions")}</Fragment>
          ),
          titleRow.start.includes("tabs") && (
            <Fragment key="tabs">{draw("tabs")}</Fragment>
          ),
          middle !== undefined && (
            <Fragment key="filters">
              {parts.filters?.(
                { ...head, name: undefined, classes: undefined },
                middle.slots,
              )}
            </Fragment>
          ),
        ]
      : boxes(titleRow);
    return (
      <header
        key="head"
        data-dashboard-heading={bar ? undefined : ""}
        data-tabs-beside={
          drawnTabs && !bar && tabsRow === head ? "" : undefined
        }
        className={[bar ? "fill-bar" : "page-head", live && head.classes]
          .filter(Boolean)
          .join(" ")}
        data-mb-row={live ? head.name : undefined}
        data-mb-grouped={asCore ? undefined : ""}
        data-title-size={live ? placed.settings.title.size : undefined}
        data-crumb={live ? placed.settings.title.crumb : undefined}
      >
        {[...own, ...lines.map(line)]}
      </header>
    );
  };

  const first = rows.indexOf(head);
  return [
    ...rows.slice(0, first).map(line),
    header(),
    under && (
      <Fragment key="tabs">
        {parts.tabs?.(
          partsOf(shown(tabsRow)).length === 0 && tabsRow !== head
            ? tabsRow
            : undefined,
        )}
      </Fragment>
    ),
    ...rows.slice(first + 1 + lines.length).map(line),
  ];
}
