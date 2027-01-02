import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ChevronRight } from "lucide-react";
import { useColumnsAway } from "./fit-columns";
import { useNarrow, usePhone } from "./phone";
import "./data-matrix.css";
import "./data-parts.css";
import "./link-card.css";

/** A column's heading, and a class for its heading and every cell under it. */
export type Column =
  | string
  | {
      label: string;
      className?: string;
      heading?: ReactNode;
      /**
       * What a card shows beside each value in place of `label`, such as the
       * column's policy tags. The table shows `heading` instead. It is hidden
       * from assistive technology: the column header already announces it.
       */
      card?: ReactNode;
      /** What a mark in `heading` says, for a screen reader where cards hide the heading. */
      said?: string;
      sort?: "ascending" | "descending";
      /** What tells it from another column of the same `label`. */
      key?: string;
      /**
       * Columns that stand together under one more heading over theirs, such
       * as an app's live values (D17). Neighbours with one `key` are one band.
       */
      band?: {
        key: string;
        /** What names the columns for a screen reader. */
        label: string;
        heading: ReactNode;
      };
    };
const labelOf = (column: Column | undefined) =>
  typeof column === "object" ? column.label : (column ?? "");
const keyOf = (column: Column | undefined) =>
  typeof column === "object" && column.key !== undefined
    ? column.key
    : labelOf(column);
const bandOf = (column: Column | undefined) =>
  typeof column === "object" ? column.band : undefined;
/** What a cell of a banded column is marked with, its band's first one too. */
const banded = (head: readonly Column[], index: number) => {
  const band = bandOf(head[index]);
  return band === undefined
    ? undefined
    : {
        "data-mb-live": "cell",
        "data-band-start":
          bandOf(head[index - 1])?.key === band.key ? undefined : "",
      };
};
/**
 * The columns still drawn, in the runs the row of bands spans: each band, and
 * between them the columns under none, the first of them on its own so that a
 * column held in view holds nothing but itself.
 */
function bandRuns(head: readonly Column[], away: readonly number[]) {
  const runs: { band: ReturnType<typeof bandOf>; span: number; at: number }[] =
    [];
  head.forEach((column, at) => {
    if (away.includes(at)) return;
    const band = bandOf(column);
    const last = runs.at(-1);
    if (
      last !== undefined &&
      last.band?.key === band?.key &&
      !(band === undefined && last.at === 0)
    )
      last.span += 1;
    else runs.push({ band, span: 1, at });
  });
  return runs;
}
const cardOf = (column: Column | undefined) =>
  typeof column === "object" ? column.card : undefined;
const classOf = (column: Column | undefined) =>
  typeof column === "object" ? column.className : undefined;
const joined = (...names: (string | false | undefined)[]) =>
  names.filter((name) => typeof name === "string").join(" ") || undefined;
const isEmpty = (cell: ReactNode) =>
  cell === "" || cell === null || cell === undefined || cell === false;

const Head = createContext<readonly Column[] | null>(null);
/** Whether the open `DataTable` is a matrix, for its rows. */
const Matrix = createContext(false);
/** The columns the open `DataTable` has no room for, for its rows. */
const Away = createContext<readonly number[]>([]);
function useHead() {
  const head = use(Head);
  if (head === null) throw new Error("A row belongs in a DataTable.");
  return head;
}

/*
 * One table, the kit's (`mb-table`), which the stylesheet lays out as a card
 * per row below 1024 or where the list is narrower than 56rem (`.data-table`
 * in styles.css), unless it is a matrix (`.data-matrix` in data-matrix.css).
 * The roles are spelled out because a table shown as blocks loses them in
 * some browsers.
 */

/**
 * A list of records: a table where it has room, a card per row where it has
 * not. Its rows are `DataRow`s, whose cells follow `head`; a row's actions
 * take the heading after its cells. With `grouped`, its children are
 * `DataGroup`s.
 */
export function DataTable({
  label,
  head,
  grouped = false,
  fixed = false,
  matrix: compared = false,
  give,
  keep = false,
  onAway,
  columnWidths,
  children,
}: {
  label: string;
  head: readonly Column[];
  grouped?: boolean;
  /** Columns keep the widths their classes give them and long text is cut, not widened. */
  fixed?: boolean;
  /**
   * The rows are compared column by column: the list stays a table where it
   * has no room, its first column held while the rest scrolls sideways. Not
   * for rows with long text or actions, which read better as cards.
   */
  matrix?: boolean;
  /**
   * The columns a matrix gives up where it has no room, the first to go
   * first, so nothing scrolls sideways; leave out the ones that stay. On a
   * phone each row is then a card that holds every value.
   */
  give?: readonly number[];
  /**
   * Nothing else shows what a column that left held, as on a picture of the
   * page: once one would leave, every row is a card, at any width.
   */
  keep?: boolean;
  /** Hears which columns have no room. */
  onAway?: (away: readonly number[]) => void;
  /** Width utilities apply to columns, so phone card cells retain their full width. */
  columnWidths?: readonly string[];
  children: ReactNode;
}) {
  const phone = usePhone();
  // A band is over columns or over cards: below 1024 such a list is cards.
  const narrow = useNarrow();
  const bands = head.some((column) => bandOf(column) !== undefined);
  // Once set it stays, or the table would come back and lose the column again.
  const [short, setShort] = useState(false);
  const carded = keep && short;
  const matrix =
    compared &&
    !carded &&
    !(give !== undefined && (phone || (bands && narrow)));
  const frame = useRef<HTMLDivElement>(null);
  const away = useColumnsAway(frame, matrix ? give : undefined);
  const count = away.length;
  useEffect(() => {
    if (count > 0) setShort(true);
    onAway?.(away);
  }, [onAway, away, count]);
  // A frame that scrolls down holds back room for its scrollbar, but a
  // container query (the width a linked row's click area spans) still
  // measures the whole frame. The room is written on the frame so that area
  // can leave it out, and a row's link adds no sideways scroll.
  useEffect(() => {
    const box = frame.current;
    if (!matrix || box === null || typeof ResizeObserver === "undefined") {
      return;
    }
    const measure = () => {
      const room = Math.max(0, box.offsetWidth - box.clientWidth);
      box.style.setProperty("--mb-frame-gutter", `${String(room)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    if (box.firstElementChild !== null) observer.observe(box.firstElementChild);
    return () => {
      observer.disconnect();
      box.style.removeProperty("--mb-frame-gutter");
    };
  }, [matrix]);
  return (
    <Head value={head}>
      <Matrix value={matrix}>
        <Away value={away}>
          <div
            className={matrix ? "data-matrix" : "data-table"}
            data-cards={carded ? "" : undefined}
            data-fits={matrix && give !== undefined ? "" : undefined}
          >
            <div
              ref={frame}
              className="table-frame mb-table"
              tabIndex={0}
              role="region"
              aria-label={label}
            >
              <table
                role="table"
                aria-label={label}
                className={joined("table", fixed && "table-fixed")}
              >
                {bands &&
                  columnWidths === undefined &&
                  bandRuns(head, away).map((run) => (
                    <colgroup key={String(run.at)} span={run.span} />
                  ))}
                {columnWidths !== undefined && (
                  <colgroup>
                    {columnWidths.map((width, index) => (
                      <col key={String(index)} className={width} />
                    ))}
                  </colgroup>
                )}
                <thead role="rowgroup">
                  {bands && (
                    <tr role="row" className="data-bands">
                      {bandRuns(head, away).map(({ band, span, at }) =>
                        band === undefined ? (
                          <td key={String(at)} role="cell" colSpan={span} />
                        ) : (
                          <th
                            key={band.key}
                            role="columnheader"
                            scope="colgroup"
                            aria-label={band.label}
                            colSpan={span}
                            data-mb-live="band"
                          >
                            {/* Adds no width: its columns keep theirs. */}
                            <div className="data-band">{band.heading}</div>
                          </th>
                        ),
                      )}
                    </tr>
                  )}
                  <tr role="row">
                    {head.map((column, index) => (
                      <th
                        key={keyOf(column)}
                        {...banded(head, index)}
                        data-away={away.includes(index) ? "" : undefined}
                        role="columnheader"
                        scope="col"
                        aria-sort={
                          typeof column === "object" ? column.sort : undefined
                        }
                        className={classOf(column)}
                      >
                        {typeof column === "object" &&
                        column.heading !== undefined ? (
                          <>
                            <span className="data-heading">
                              {column.heading}
                            </span>
                            {!matrix && (
                              <span className="data-heading-text">
                                {column.label}
                                {column.said !== undefined && (
                                  <span className="sr-only">
                                    {`. ${column.said}`}
                                  </span>
                                )}
                              </span>
                            )}
                          </>
                        ) : (
                          labelOf(column)
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                {grouped ? children : <tbody role="rowgroup">{children}</tbody>}
              </table>
            </div>
          </div>
        </Away>
      </Matrix>
    </Head>
  );
}

/** Rows that belong together under a heading of their own. */
export function DataGroup({
  label,
  heading,
  children,
}: {
  label: string;
  /** What the group's header shows in place of `label`, such as a link. */
  heading?: ReactNode;
  children: ReactNode;
}) {
  const head = useHead();
  return (
    <tbody role="rowgroup">
      <tr role="row">
        <th
          colSpan={head.length}
          role="rowheader"
          scope="rowgroup"
          className="table-group"
        >
          {heading ?? label}
        </th>
      </tr>
      {children}
    </tbody>
  );
}

/**
 * A row that folds out, with its parts under it as rows of the same columns
 * while it is open: `DataRow`s with the class `data-part`, and `DataNote`s. The
 * table is `grouped`, and `id` is what the row's `fold` controls.
 */
export function DataParts({
  id,
  label,
  row,
  children,
}: {
  id: string;
  /** Names the parts, such as "Footwear by sub category". */
  label: string;
  row: ReactNode;
  /** The open row's parts; undefined while it is closed. */
  children?: ReactNode;
}) {
  return (
    <>
      <tbody role="rowgroup" data-group>
        {row}
      </tbody>
      {children !== undefined && (
        <tbody
          role="rowgroup"
          data-group
          id={id}
          aria-label={label}
          className="data-parts"
        >
          {children}
        </tbody>
      )}
    </>
  );
}

/**
 * Rows that share their first cell, such as an action and a line for each role
 * that may run it. The cell heads them and spans them in the table, and they
 * are one card together: each line's first cell names it, without a heading,
 * and every other value stands under its column's heading, unless it is the
 * line's only one. The table is `grouped`, and each line's `cells` follow `head`
 * after its first column. `actions` are for all the lines together: they span
 * them in the last column, and stand beside the title on a card.
 */
export function DataSpan({
  title,
  lines,
  actions,
}: {
  title: ReactNode;
  lines: readonly { key: string; cells: readonly ReactNode[] }[];
  actions?: ReactNode;
}) {
  const head = useHead();
  // A name and one value beside it need no heading between them.
  const pairs = lines.every(({ cells }) => cells.length <= 2);
  return (
    <tbody
      role="rowgroup"
      className={joined("data-span", pairs && "data-pairs")}
      data-group
    >
      {lines.map(({ key, cells }, line) => (
        <tr key={key} role="row" className="data-row">
          {line === 0 && (
            <th
              role="rowheader"
              scope="rowgroup"
              rowSpan={lines.length}
              className="data-title break-words"
            >
              {title}
            </th>
          )}
          {cells.map((cell, index) => (
            <td
              key={keyOf(head[index + 1])}
              role="cell"
              data-label={
                index === 0 || pairs ? undefined : labelOf(head[index + 1])
              }
              className="data-cell break-words"
            >
              <div className="data-value">{cell}</div>
            </td>
          ))}
          {line === 0 && actions !== undefined && (
            <td role="cell" rowSpan={lines.length} className="data-actions">
              {actions}
            </td>
          )}
        </tr>
      ))}
    </tbody>
  );
}

/** A line across every column, such as what to know of the parts above it. */
export function DataNote({ children }: { children: ReactNode }) {
  const head = useHead();
  return (
    <tr role="row" className="data-note">
      <td role="cell" colSpan={head.length}>
        <div className="row-detail">{children}</div>
      </td>
    </tr>
  );
}

/** A row's own menu: what opens it from the row, and a button that does on a card. */
export type RowMenu = {
  on: Pick<
    ComponentProps<"tr">,
    Extract<keyof ComponentProps<"tr">, `on${string}`>
  >;
  /** Nothing in the row takes the keyboard's focus, so the row does. */
  stop: boolean;
  /** Stands at the end of the title. */
  button?: ReactNode;
};

/**
 * One row, headed by its first cell, with what it expands to in a row under
 * it. As a card, the first cell is its title, the `lead` cell sits right
 * under it, and every other cell shows its column's heading; an empty cell
 * holds its column in the table and is left out of the card.
 */
export function DataRow({
  cells,
  lead,
  actions,
  detail,
  onSelect,
  linked = false,
  fold,
  menu,
  className,
}: {
  cells: readonly ReactNode[];
  lead?: number;
  actions?: ReactNode;
  detail?: ReactNode;
  /** Clicking anywhere on the row does what its title's button does. */
  onSelect?: () => void;
  /**
   * The title holds the row's one link, a `row-link` or `LINK_CARD_TARGET`
   * (link-card.tsx), and it opens the whole row: as a table row and as a
   * card, a click anywhere on it follows that link (link-card.css). Links
   * and buttons in other cells keep their own click.
   */
  linked?: boolean;
  /** The button before the title that opens the row's parts (`DataParts`), the row's own click left as it is. */
  fold?: {
    open: boolean;
    /** What it shows, such as "Footwear by sub category". */
    label: string;
    /** The id of its parts, while they are drawn. */
    controls: string | undefined;
    toggle: () => void;
  };
  /** The row's menu (shell/context-menu.tsx), from a right click, a held finger or the keyboard. */
  menu?: RowMenu | undefined;
  /** Marks a row that needs a second look, such as a refused one. */
  className?: string;
}) {
  const head = useHead();
  const matrix = use(Matrix);
  const away = use(Away);
  const [title, ...rest] = cells;
  const named = matrix ? <div className="data-title-text">{title}</div> : title;
  const heads =
    fold === undefined ? (
      named
    ) : (
      <div className="data-fold">
        <button
          type="button"
          aria-expanded={fold.open}
          aria-controls={fold.open ? fold.controls : undefined}
          aria-label={`${fold.open ? "Hide" : "Show"} ${fold.label}`}
          onClick={(event) => {
            event.stopPropagation();
            fold.toggle();
          }}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        <div>{named}</div>
      </div>
    );
  return (
    <>
      <tr
        role="row"
        className={joined("data-row", linked && "link-card", className)}
        onClick={onSelect}
        {...menu?.on}
        data-context-target={menu === undefined ? undefined : ""}
        tabIndex={menu?.stop === true ? 0 : undefined}
      >
        <th
          role="rowheader"
          scope="row"
          className={joined("data-title break-words", classOf(head[0]))}
        >
          {menu?.button === undefined ? (
            heads
          ) : (
            <div className="data-menu-title">
              <div>{heads}</div>
              {menu.button}
            </div>
          )}
        </th>
        {rest.map((cell, index) => {
          const column = head[index + 1];
          // Only a card names its values; a matrix keeps its header in view.
          const card =
            matrix || index + 1 === lead ? undefined : cardOf(column);
          return (
            <td
              key={keyOf(column)}
              {...banded(head, index + 1)}
              role="cell"
              data-away={away.includes(index + 1) ? "" : undefined}
              data-label={
                matrix || index + 1 === lead || card !== undefined
                  ? undefined
                  : labelOf(column)
              }
              className={joined(
                "data-cell break-words",
                classOf(column),
                index + 1 === lead && "data-lead",
                card !== undefined && "data-carded",
                isEmpty(cell) && "data-empty",
              )}
            >
              {card !== undefined && (
                <div className="data-card-label" aria-hidden="true">
                  {card}
                </div>
              )}
              <div className="data-value">{cell}</div>
            </td>
          );
        })}
        {actions !== undefined && (
          <td
            role="cell"
            className="data-actions break-words"
            // A click on an action is the action's, never the row's too.
            onClick={
              onSelect &&
              ((event) => {
                event.stopPropagation();
              })
            }
          >
            {actions}
          </td>
        )}
      </tr>
      {detail !== undefined && (
        <tr role="row" className="data-detail">
          <td
            role="cell"
            colSpan={head.length}
            className="break-words bg-sunken"
          >
            <div className="row-detail">{detail}</div>
          </td>
        </tr>
      )}
    </>
  );
}
