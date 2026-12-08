import { createContext, use, type ReactNode } from "react";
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
      sort?: "ascending" | "descending";
    };
const labelOf = (column: Column | undefined) =>
  typeof column === "object" ? column.label : (column ?? "");
const cardOf = (column: Column | undefined) =>
  typeof column === "object" ? column.card : undefined;
const classOf = (column: Column | undefined) =>
  typeof column === "object" ? column.className : undefined;
const joined = (...names: (string | false | undefined)[]) =>
  names.filter((name) => typeof name === "string").join(" ") || undefined;
const isEmpty = (cell: ReactNode) =>
  cell === "" || cell === null || cell === undefined || cell === false;

const Head = createContext<readonly Column[] | null>(null);
function useHead() {
  const head = use(Head);
  if (head === null) throw new Error("A row belongs in a DataTable.");
  return head;
}

/*
 * One table, the kit's (`mb-table`), which the stylesheet lays out as a card
 * per row below 1024 or where the list is narrower than 56rem (`.data-table`
 * in styles.css). The roles are spelled out because a table shown as blocks
 * loses them in some browsers.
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
  columnWidths,
  children,
}: {
  label: string;
  head: readonly Column[];
  grouped?: boolean;
  /** Columns keep the widths their classes give them and long text is cut, not widened. */
  fixed?: boolean;
  /** Width utilities apply to columns, so phone card cells retain their full width. */
  columnWidths?: readonly string[];
  children: ReactNode;
}) {
  return (
    <Head value={head}>
      <div className="data-table">
        <div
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
            {columnWidths !== undefined && (
              <colgroup>
                {columnWidths.map((width, index) => (
                  <col key={String(index)} className={width} />
                ))}
              </colgroup>
            )}
            <thead role="rowgroup">
              <tr role="row">
                {head.map((column) => (
                  <th
                    key={labelOf(column)}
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
                        <span className="data-heading">{column.heading}</span>
                        <span className="data-heading-text">
                          {column.label}
                        </span>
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
  /** Marks a row that needs a second look, such as a refused one. */
  className?: string;
}) {
  const head = useHead();
  const [title, ...rest] = cells;
  return (
    <>
      <tr
        role="row"
        className={joined("data-row", linked && "link-card", className)}
        onClick={onSelect}
      >
        <th
          role="rowheader"
          scope="row"
          className={joined("data-title break-words", classOf(head[0]))}
        >
          {title}
        </th>
        {rest.map((cell, index) => {
          const column = head[index + 1];
          const card = index + 1 === lead ? undefined : cardOf(column);
          return (
            <td
              key={labelOf(column)}
              role="cell"
              data-label={
                index + 1 === lead || card !== undefined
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
          <td role="cell" className="data-actions break-words">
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
