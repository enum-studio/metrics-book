import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Lock } from "lucide-react";
import { DataRow, DataTable } from "../../../shell/data-table";
import { parsePaste, turned } from "./periods";
import { useReveal } from "./reveal";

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

/** One cell of the grid: a target a person may type into, or text. */
export type Cell =
  | {
      kind: "input";
      key: string;
      text: string;
      /** What the number is counted in, drawn in the field: "%". */
      unit?: string;
      /** Why a stored target is not in the plan yet, on hover. */
      hint?: string;
      /** The stored value in the metric's format, shown while the cell is not focused. */
      formatted?: string;
      /** The plan in effect when no target is stored, shown until one is typed. */
      placeholder?: string;
      /** Where the shown value comes from, in muted text under the input. */
      note?: string;
      /** Why the entry is not a number, or the API's refusal for this cell. */
      problem?: string;
    }
  | {
      kind: "locked";
      text: string;
      reason: string;
      note?: string;
      /** What takes the lock off, such as one target in place of its days. */
      unlock?: { label: string; run: () => void };
    }
  | { kind: "text"; text: string; tone?: "better" | "worse" | "muted" };

export type Row = { label: string; cells: Cell[] };

const TONE = {
  better: "text-better",
  worse: "text-worse",
  muted: "text-ink-muted",
} as const;

/** A column of numbers: its heading sits over them, at the right. */
const numbers = (label: string) => ({ label, className: "text-end" });

/** One width for every period column, so open and closed months line up. */
const CELL = "flex min-w-28 flex-col items-end";

/**
 * A field for a target, its number at the right edge and its unit after it.
 * The scroll margin keeps a field in use clear of the save bar under the grid.
 */
export function NumberField({
  unit,
  className = "w-28",
  "aria-label": label,
  ...input
}: ComponentProps<"input"> & { unit?: string | undefined }) {
  return (
    <span className={`relative inline-flex ${className}`}>
      <input
        className={`field w-full scroll-mb-56 text-end tabular-nums ${unit === undefined ? "" : "pe-6"}`}
        inputMode="decimal"
        // The unit is drawn beside the number, so its name says it too.
        aria-label={unit === undefined ? label : `${label ?? ""} (${unit})`}
        {...input}
      />
      {unit !== undefined && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 end-2 flex items-center text-ink-muted"
        >
          {unit}
        </span>
      )}
    </span>
  );
}

const Note = ({ children }: { children: string }) => (
  <span className="text-meta leading-4 text-ink-muted">{children}</span>
);

/**
 * A locked cell, with its reason on hover, keyboard focus or tap. The reason
 * sits inside the cell, so the grid's scroll frame keeps it; Escape or a tap
 * elsewhere closes it. The screen-reader text stays.
 */
function LockedCell({ cell }: { cell: Extract<Cell, { kind: "locked" }> }) {
  const { open, ref, handlers } = useReveal<HTMLSpanElement>();
  return (
    <span
      ref={ref}
      className={`${CELL} relative rounded`}
      tabIndex={0}
      data-locked
      {...handlers}
    >
      <span className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
        <Lock size={12} strokeWidth={1.5} aria-hidden="true" />
        {cell.text}
      </span>
      {cell.note !== undefined && <Note>{cell.note}</Note>}
      <span className="sr-only">{cell.reason}</span>
      {cell.unlock !== undefined && (
        <button
          type="button"
          className="link text-meta whitespace-nowrap"
          onClick={cell.unlock.run}
        >
          {cell.unlock.label}
        </button>
      )}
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
  onPaste: (block: string[][]) => void;
}) {
  const [focused, setFocused] = useState(false);
  // A number half typed is not yet wrong, so the problem waits for the blur.
  const [typing, setTyping] = useState(false);
  const problem = typing ? undefined : cell.kind === "input" && cell.problem;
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
      <NumberField
        unit={cell.unit}
        aria-label={label}
        aria-invalid={problem ? true : undefined}
        // The raw decimal string is what is edited and sent; the formatted
        // text is display only, so a typed or pasted value is never parsed
        // through a float.
        value={focused ? cell.text : (cell.formatted ?? cell.text)}
        onFocus={() => {
          setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
          setTyping(false);
        }}
        placeholder={cell.placeholder}
        title={cell.hint}
        onChange={(event) => {
          setTyping(true);
          onEdit(cell.key, event.target.value);
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text/plain");
          // A single cell pastes as plain text into the input.
          if (!/[\t\n]/u.test(text)) return;
          event.preventDefault();
          setTyping(false);
          onPaste(parsePaste(text));
        }}
      />
      {cell.note !== undefined && cell.text === "" && <Note>{cell.note}</Note>}
      {problem && (
        <span role="alert" className="text-meta text-worse">
          {problem}
        </span>
      )}
    </div>
  );
}

/**
 * The rows by the periods. Where there is room the periods are the columns.
 * With `down` they are the rows instead: a month's days, and every grain below
 * 1024 px, where a phone shows each as a card. A block pasted from a
 * spreadsheet fills the grid from the focused cell, the way the grid runs.
 */
export function BudgetGrid({
  corner,
  periods,
  rows,
  down,
  onEdit,
  onPaste,
}: {
  corner: string;
  periods: readonly string[];
  rows: readonly Row[];
  down: boolean;
  onEdit: (key: string, text: string) => void;
  /** The block as rows by periods, and the row and period of the cell it was pasted into. */
  onPaste: (block: string[][], row: number, period: number) => void;
}) {
  if (down)
    return (
      <DataTable
        label="Targets by period"
        head={[corner, ...rows.map((row) => numbers(row.label))]}
      >
        {periods.map((period, column) => (
          <DataRow
            key={period}
            cells={[
              period,
              ...rows.map((row, rowIndex) => {
                const cell = row.cells[column];
                return cell === undefined ? null : (
                  <CellView
                    key={row.label}
                    cell={cell}
                    label={`${row.label} ${period}`}
                    onEdit={onEdit}
                    onPaste={(block) => {
                      onPaste(turned(block), rowIndex, column);
                    }}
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
        label="Targets by period"
        head={[{ label: corner, className: STICKY }, ...periods.map(numbers)]}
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
                  onPaste={(block) => {
                    onPaste(block, rowIndex, column);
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
