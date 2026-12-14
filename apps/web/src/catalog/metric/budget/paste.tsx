import { useId } from "react";
import { SideSheet } from "../../../shell/side-sheet";
import { sentence } from "../../../shell/text";
import type { PastedRows, Period } from "./periods";

/**
 * A block from a spreadsheet, with what stood from the pasted field on: values
 * that load later never move a number to another line.
 */
export type Pasted = {
  block: string[][];
  values: readonly string[];
  periods: readonly Period[];
  readings: readonly PastedRows[];
  /** Where the person was, to go back to once they have answered. */
  field: HTMLElement | null;
};

/** As much of the block as tells one reading from the other. */
const ROWS = 4;
const COLUMNS = 3;

/** The block as it was copied, named the way one reading names it. */
function Reading({
  pasted,
  rows,
  by,
  grain,
  onPlace,
}: {
  pasted: Pasted;
  rows: PastedRows;
  by: string;
  grain: string;
  onPlace: () => void;
}) {
  const id = useId();
  const { block, values, periods } = pasted;
  const width = Math.max(...block.map((row) => row.length));
  const down = rows === "line" ? by : grain;
  const across = rows === "line" ? grain : by;
  // A split's Total row is worked out, so a pasted one is left out.
  const value = (at: number) => values[at] ?? "Total, left out";
  const period = (at: number) => periods[at]?.label ?? "";
  const columns = Array.from({ length: Math.min(width, COLUMNS) }, (_, at) =>
    rows === "line" ? period(at) : value(at),
  );
  return (
    <section
      aria-labelledby={id}
      className="space-y-3 rounded border border-border p-4"
    >
      <h3 id={id} className="font-medium text-ink">
        {sentence(down)} down, {across} across
      </h3>
      <div className="mb-table">
        <table className="table table-fixed">
          <thead>
            <tr>
              <th scope="col">{sentence(down)}</th>
              {columns.map((label) => (
                <th key={label} scope="col" className="truncate text-end">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.slice(0, ROWS).map((cells, at) => {
              const label = rows === "line" ? value(at) : period(at);
              return (
                <tr key={label}>
                  <th scope="row" className="truncate text-start">
                    {label}
                  </th>
                  {columns.map((column, index) => (
                    <td key={column} className="truncate text-end tabular-nums">
                      {cells[index] ?? ""}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(block.length > ROWS || width > COLUMNS) && (
        <p className="text-meta text-ink-muted">
          Shows {Math.min(block.length, ROWS)} of {block.length} rows and{" "}
          {columns.length} of {width} columns.
        </p>
      )}
      <button
        type="button"
        className="mb-button"
        aria-describedby={id}
        onClick={onPlace}
      >
        Fill in by {down}
      </button>
    </section>
  );
}

/**
 * What a pasted block would fill, one preview for each way it can be read.
 * Nothing is filled in until the person has picked one.
 */
export function PasteSheet({
  pasted,
  by,
  grain,
  onPlace,
  onClose,
}: {
  pasted: Pasted;
  by: string;
  grain: string;
  onPlace: (rows: PastedRows) => void;
  onClose: () => void;
}) {
  return (
    <SideSheet
      label="Check the pasted numbers"
      heading={
        <h2 className="text-section text-ink">Check the pasted numbers</h2>
      }
      opener={pasted.field}
      onClose={onClose}
      footer={
        <button type="button" className="mb-button" onClick={onClose}>
          Cancel
        </button>
      }
    >
      <div className="space-y-4">
        <p className="text-ink-secondary">
          {pasted.readings.length > 1
            ? "They fit the table both ways round. Pick the one that matches what you copied."
            : "Fill them in only if the names match what you copied."}
        </p>
        {pasted.readings.map((rows) => (
          <Reading
            key={rows}
            pasted={pasted}
            rows={rows}
            by={by}
            grain={grain}
            onPlace={() => {
              onPlace(rows);
            }}
          />
        ))}
      </div>
    </SideSheet>
  );
}
