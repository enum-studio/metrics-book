import { useState, type ComponentProps } from "react";
import { ChevronRight, Lock } from "lucide-react";
import { DataRow, DataTable } from "../../../shell/data-table";
import { parsePaste } from "./periods";
import { useReveal } from "./reveal";

/** One cell of the grid: a target a person may type into, or text. */
export type Cell =
  | {
      kind: "input";
      key: string;
      text: string;
      /** Typed or pasted, and not saved yet. */
      changed?: boolean;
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

/** A target beside what came of it, once a period has begun. */
export type Figures = {
  target: Cell;
  /** Left out while no period has begun: there is nothing to compare with. */
  actual?: Cell;
  variance?: Cell;
};

export type TargetRow = Figures & {
  label: string;
  /** What the field is called on its own: "DK Jan 2027". */
  name: string;
  /** The group's name, read out with a label that means nothing without it. */
  within?: string;
  /** Whether a target is set here, which the plan data alone is not. */
  set: boolean;
  onPaste: (block: string[][]) => void;
};

/** Rows that fold under what they add up to: a quarter's months, a month's countries. */
export type TargetGroup = {
  key: string;
  label: string;
  open: boolean;
  /** It holds a wrong or refused number, so it cannot fold. */
  stuck: boolean;
  /** Left out for a level, which does not add up. */
  figures?: Figures;
  rows: readonly TargetRow[];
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
  <span className="max-w-36 text-end text-meta leading-4 whitespace-normal text-ink-muted">
    {children}
  </span>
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
        <span
          role="alert"
          className="max-w-36 text-end text-meta whitespace-normal text-worse"
        >
          {problem}
        </span>
      )}
    </div>
  );
}

const isInput = (cell: Cell): cell is Extract<Cell, { kind: "input" }> =>
  cell.kind === "input";

/** What a folded group would hide: how far it is filled in, and what is unsaved. */
function progressOf({ rows, figures }: TargetGroup): string | null {
  const fields = rows.map((row) => row.target).filter(isInput);
  const set = rows.filter((row) => row.set).length;
  // With nothing left to fill in, a sum says it all unless it is of a part.
  if (
    fields.length === 0 &&
    figures !== undefined &&
    (set === 0 || set === rows.length)
  )
    return null;
  const changed = fields.filter((field) => field.changed === true).length;
  return `${String(set)} of ${String(rows.length)} set${changed === 0 ? "" : `, ${String(changed)} changed`}`;
}

/** A group's name, which folds and unfolds the rows under it. */
function GroupTitle({
  group,
  onToggle,
}: {
  group: TargetGroup;
  onToggle: () => void;
}) {
  const progress = progressOf(group);
  return (
    <button
      type="button"
      aria-expanded={group.open}
      aria-disabled={group.stuck ? true : undefined}
      title={
        group.stuck ? "Correct the number in it before you fold it" : undefined
      }
      className="flex w-full items-center gap-2 text-start max-lg:min-h-11 cards:-my-2.5"
      onClick={() => {
        if (!group.stuck) onToggle();
      }}
    >
      <ChevronRight
        size={14}
        aria-hidden="true"
        className={`shrink-0 text-ink-muted transition-transform motion-reduce:transition-none ${group.open ? "rotate-90" : ""}`}
      />
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="font-semibold text-ink">{group.label}</span>
        {progress !== null && (
          <span className="text-meta font-normal text-ink-muted">
            {progress}
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * The periods run down the page and the columns are always the same four, so
 * no year, grain or split makes the table wider than the page. Rows that add
 * up fold under their sum, so a year by country reads as its months first.
 * Where there is no room for four columns each row is a card.
 */
export function BudgetGrid({
  corner,
  compared,
  groups,
  rows = [],
  onToggle,
  onUse,
  onEdit,
}: {
  corner: string;
  /** Whether a shown period has begun, so there are actuals beside the targets. */
  compared: boolean;
  groups: readonly TargetGroup[];
  /** The rows of a table that has no groups. */
  rows?: readonly TargetRow[];
  onToggle: (key: string) => void;
  /** A field in the group is being filled in, so the group is to stay open. */
  onUse: (key: string) => void;
  onEdit: (key: string, text: string) => void;
}) {
  const figures = (
    { target, actual, variance }: Partial<Figures>,
    name: string,
    edit = onEdit,
    paste: (block: string[][]) => void = () => undefined,
  ) =>
    [target, ...(compared ? [actual, variance] : [])].map((cell) =>
      cell === undefined ? null : (
        <CellView cell={cell} label={name} onEdit={edit} onPaste={paste} />
      ),
    );
  const rowOf = (row: TargetRow, group?: TargetGroup) => (
    <DataRow
      key={row.name}
      className={group === undefined ? "" : "cards:ms-4"}
      cells={[
        group === undefined ? (
          row.label
        ) : (
          // As a card the row itself is set in, so its name is not.
          <span className={`block ps-6 ${compared ? "cards:ps-0" : ""}`}>
            {row.label}
            {row.within !== undefined && (
              <span className="sr-only"> {row.within}</span>
            )}
          </span>
        ),
        ...figures(
          row,
          row.name,
          (key, text) => {
            if (group !== undefined) onUse(group.key);
            onEdit(key, text);
          },
          (block) => {
            if (group !== undefined) onUse(group.key);
            row.onPaste(block);
          },
        ),
      ]}
    />
  );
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
      grouped={groups.length > 0}
    >
      {groups.length === 0
        ? rows.map((row) => rowOf(row))
        : groups.map((group) => (
            <tbody key={group.key} role="rowgroup" data-group={group.label}>
              <DataRow
                // Only an open group is tinted, so it stands out from the folded.
                className={`sm:[&_.data-title-text]:max-w-none ${group.open ? "bg-sunken" : ""}`}
                cells={[
                  <GroupTitle
                    key="title"
                    group={group}
                    onToggle={() => {
                      onToggle(group.key);
                    }}
                  />,
                  ...figures(group.figures ?? {}, group.label),
                ]}
              />
              {group.open && group.rows.map((row) => rowOf(row, group))}
            </tbody>
          ))}
    </DataTable>
  );
  // A field stays near the period it is for.
  return compared ? table : <div className="max-w-xl">{table}</div>;
}
