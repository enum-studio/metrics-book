import { useEffect, useRef, useState, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { DataRow, DataTable } from "../../../shell/data-table";

/**
 * The row-label column stays while the months scroll; the shadow under it and
 * the fade on the right edge show that more lies beyond. The table frame is
 * the shared DataTable's, so its scroll is read from the DOM.
 */
const STICKY =
  "sticky left-0 z-10 bg-surface in-[thead]:bg-sunken group-data-[scrolled]/edges:border-r group-data-[scrolled]/edges:border-border";

function ScrollEdges({ children }: { children: ReactNode }) {
  const wrapper = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const frame = wrapper.current?.querySelector(".table-frame");
    if (!(frame instanceof HTMLElement)) return;
    const update = () => {
      setScrolled(frame.scrollLeft > 0);
      setMore(frame.scrollLeft + frame.clientWidth < frame.scrollWidth - 1);
    };
    update();
    frame.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      frame.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  return (
    <div
      ref={wrapper}
      // The frame holds the cells' screen-reader text, which is positioned
      // absolutely; as their containing block it clips them with the months.
      className="group/edges relative [&_.table-frame]:relative"
      data-scrolled={scrolled ? "" : undefined}
    >
      {children}
      {more && (
        <div
          data-scroll-more
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-px right-px w-10 rounded-r bg-gradient-to-l from-surface to-transparent"
        />
      )}
    </div>
  );
}

/** One cell of the grid: a budget a person may type into, or text. */
export type Cell =
  | {
      kind: "input";
      key: string;
      text: string;
      /** The budget is stored and shows in the plan after the next run. */
      saved: boolean;
      /** The stored value in the metric's format, shown while the cell is not focused. */
      formatted?: string;
      /** The plan in effect when no budget is stored, shown until one is typed. */
      placeholder?: string;
      /** Where the shown value comes from, in muted text under the input. */
      note?: string;
      /** Why the entry is not a number, or the API's refusal for this cell. */
      problem?: string;
    }
  | { kind: "locked"; text: string; reason: string; note?: string }
  | { kind: "text"; text: string; tone?: "better" | "worse" | "muted" };

export type Row = { label: string; cells: Cell[] };

const TONE = {
  better: "text-better",
  worse: "text-worse",
  muted: "text-ink-muted",
} as const;

/** One width for every period column, so open and closed months line up. */
const CELL = "flex min-w-28 flex-col items-end";

const Note = ({ children }: { children: string }) => (
  <span className="text-meta leading-4 text-ink-muted">{children}</span>
);

/**
 * A locked cell, with its reason on hover, keyboard focus or tap. The reason
 * sits inside the cell, so the grid's scroll frame keeps it; Escape or a tap
 * elsewhere closes it. The screen-reader text stays.
 */
function LockedCell({ cell }: { cell: Extract<Cell, { kind: "locked" }> }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tapped, setTapped] = useState(false);
  const cellRef = useRef<HTMLSpanElement>(null);
  const open = hovered || focused || tapped;
  useEffect(() => {
    if (!open) return;
    const close = () => {
      setHovered(false);
      setFocused(false);
      setTapped(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onPointer = (event: Event) => {
      if (
        event.target instanceof Node &&
        cellRef.current?.contains(event.target)
      )
        return;
      close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);
  return (
    <span
      ref={cellRef}
      className={`${CELL} relative rounded`}
      tabIndex={0}
      data-locked
      onMouseEnter={() => {
        setHovered(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
      }}
      onFocus={() => {
        setFocused(true);
      }}
      onBlur={() => {
        setFocused(false);
        setTapped(false);
      }}
      onClick={() => {
        setTapped(true);
      }}
    >
      <span className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
        <Lock size={12} strokeWidth={1.5} aria-hidden="true" />
        {cell.text}
      </span>
      {cell.note !== undefined && <Note>{cell.note}</Note>}
      <span className="sr-only">{cell.reason}</span>
      {open && (
        <span
          data-reason
          aria-hidden="true"
          className="absolute top-full right-0 z-20 mt-1 w-56 rounded border border-border bg-surface p-2 text-left text-meta whitespace-normal text-ink-muted"
        >
          {cell.reason}
        </span>
      )}
    </span>
  );
}

function CellView({
  cell,
  label,
  onEdit,
  onPaste,
}: {
  cell: Cell;
  label: string;
  onEdit: (key: string, text: string) => void;
  onPaste?: (text: string) => void;
}) {
  const [focused, setFocused] = useState(false);
  if (cell.kind === "text")
    return (
      <span
        className={`${CELL} whitespace-nowrap tabular-nums ${cell.tone === undefined ? "" : TONE[cell.tone]}`}
      >
        {cell.text}
      </span>
    );
  if (cell.kind === "locked") return <LockedCell cell={cell} />;
  return (
    <div className={`${CELL} gap-0.5`}>
      <input
        className="field w-28 text-right tabular-nums"
        inputMode="decimal"
        aria-label={label}
        aria-invalid={cell.problem === undefined ? undefined : true}
        // The raw decimal string is what is edited and sent; the formatted
        // text is display only, so a typed or pasted value is never parsed
        // through a float.
        value={focused ? cell.text : (cell.formatted ?? cell.text)}
        onFocus={() => {
          setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
        }}
        placeholder={cell.placeholder}
        title={cell.saved ? "In the plan after the next run" : undefined}
        onChange={(event) => {
          onEdit(cell.key, event.target.value);
        }}
        onPaste={
          onPaste === undefined
            ? undefined
            : (event) => {
                const text = event.clipboardData.getData("text/plain");
                // A single cell pastes as plain text into the input.
                if (!/[\t\n]/u.test(text)) return;
                event.preventDefault();
                onPaste(text);
              }
        }
      />
      {cell.note !== undefined && cell.text === "" && <Note>{cell.note}</Note>}
      {cell.problem !== undefined && (
        <span role="alert" className="text-meta text-worse">
          {cell.problem}
        </span>
      )}
    </div>
  );
}

/**
 * The rows by the periods. Where there is room the periods are the columns
 * and a block pasted from a spreadsheet fills the grid from the focused cell;
 * below 1024 px each period is one card and pasting is left to the desktop.
 */
export function BudgetGrid({
  corner,
  periods,
  rows,
  narrow,
  onEdit,
  onPaste,
}: {
  corner: string;
  periods: readonly string[];
  rows: readonly Row[];
  narrow: boolean;
  onEdit: (key: string, text: string) => void;
  /** The block, and the row and column of the cell it was pasted into. */
  onPaste: (text: string, row: number, column: number) => void;
}) {
  if (narrow)
    return (
      <DataTable
        label="Budget by period"
        head={[corner, ...rows.map((row) => row.label)]}
      >
        {periods.map((period, column) => (
          <DataRow
            key={period}
            cells={[
              period,
              ...rows.map((row) => {
                const cell = row.cells[column];
                return cell === undefined ? null : (
                  <CellView
                    key={row.label}
                    cell={cell}
                    label={`${row.label} ${period}`}
                    onEdit={onEdit}
                  />
                );
              }),
            ]}
          />
        ))}
      </DataTable>
    );
  return (
    <ScrollEdges>
      <DataTable
        label="Budget by period"
        head={[{ label: corner, className: STICKY }, ...periods]}
      >
        {rows.map((row, rowIndex) => (
          <DataRow
            key={row.label}
            cells={[
              // One line: the sticky column takes the width of the longest label.
              <span key="label" className="whitespace-nowrap">
                {row.label}
              </span>,
              ...row.cells.map((cell, column) => (
                <CellView
                  key={periods[column]}
                  cell={cell}
                  label={`${row.label} ${periods[column] ?? ""}`}
                  onEdit={onEdit}
                  onPaste={(text) => {
                    onPaste(text, rowIndex, column);
                  }}
                />
              )),
            ]}
          />
        ))}
      </DataTable>
    </ScrollEdges>
  );
}
