import { useState, type ComponentProps } from "react";
import { Lock } from "lucide-react";
import { DataGroup, DataRow, DataTable } from "../../../shell/data-table";
import { parsePaste, turned } from "./periods";
import { useReveal } from "./reveal";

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

/** What is set together, such as a country: one cell for each period. */
export type TargetLine = {
  label: string;
  targets: readonly Cell[];
  /** Left out while no period has begun: there is nothing to compare with. */
  actuals?: readonly Cell[];
  variances?: readonly Cell[];
};

const TONE = {
  better: "text-better",
  worse: "text-worse",
  muted: "text-ink-muted",
} as const;

/** A column of numbers: its heading sits over them, at the right. */
const numbers = (label: string) => ({ label, className: "text-end" });

/** One width for every number, so open and closed periods line up. */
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
 * The periods run down the page and the columns are always the same four, so
 * no year, grain or split makes the table wider than the page. In a split each
 * period is a heading with its values under it. Where there is no room for
 * four columns each row is a card.
 */
export function BudgetGrid({
  corner,
  periods,
  lines,
  split,
  onEdit,
  onPaste,
}: {
  corner: string;
  periods: readonly string[];
  lines: readonly TargetLine[];
  split: boolean;
  onEdit: (key: string, text: string) => void;
  /** The block as lines by periods, and the line and period it was pasted into. */
  onPaste: (block: string[][], line: number, period: number) => void;
}) {
  const compared = lines.some((line) => line.actuals !== undefined);
  const row = (line: TargetLine, index: number, column: number) => {
    const period = periods[column] ?? "";
    const view = (cell: Cell | undefined) =>
      cell === undefined ? null : (
        <CellView
          cell={cell}
          label={`${line.label} ${period}`}
          onEdit={onEdit}
          onPaste={(block) => {
            // One row of months is one line as it is; a column runs down them.
            onPaste(
              split || block.length === 1 ? block : turned(block),
              index,
              column,
            );
          }}
        />
      );
    return (
      <DataRow
        key={split ? line.label : period}
        cells={[
          split ? line.label : period,
          view(line.targets[column]),
          ...(compared
            ? [view(line.actuals?.[column]), view(line.variances?.[column])]
            : []),
        ]}
      />
    );
  };
  const table = (
    <DataTable
      label="Targets by period"
      // Two columns fit a phone, so targets alone stay a table there.
      matrix={!compared}
      head={[
        corner,
        numbers("Target"),
        ...(compared ? [numbers("Actual"), numbers("Variance")] : []),
      ]}
      grouped={split}
    >
      {periods.map((period, column) =>
        split ? (
          <DataGroup key={period} label={period}>
            {lines.map((line, index) => row(line, index, column))}
          </DataGroup>
        ) : (
          lines.map((line, index) => row(line, index, column))
        ),
      )}
    </DataTable>
  );
  // A field stays near the period it is for.
  return compared ? table : <div className="max-w-xl">{table}</div>;
}
