import { useId } from "react";
import { SideSheet } from "../../../shell/side-sheet";
import { sentence } from "../../../shell/text";
import type { Period, Reading } from "./periods";

/**
 * A block from a spreadsheet, with what stood from the pasted field on: values
 * that load later never move a number to another line.
 */
export type Pasted = {
  block: string[][];
  values: readonly string[];
  periods: readonly Period[];
  readings: readonly Reading[];
  /** A row or column of it adds up the ones beside it. */
  summed: boolean;
  /** Where the person was, to go back to once they have answered. */
  field: HTMLElement | null;
};

/** As much of the block as tells one reading from the other, a week's sum included. */
const ROWS = 8;
const COLUMNS = 4;

const LEFT_OUT = "Total, left out";

/** The block as it was copied, named the way one reading names it. */
function Preview({
  pasted,
  reading: { rows, total },
  by,
  grain,
  onPlace,
}: {
  pasted: Pasted;
  reading: Reading;
  by: string | null;
  grain: string;
  onPlace: () => void;
}) {
  const id = useId();
  const { block, values, periods } = pasted;
  const width = Math.max(...block.map((row) => row.length));
  const count = rows === "line" ? block.length : width;
  const down = rows === "line" ? (by ?? "target") : grain;
  const across = rows === "line" ? grain : (by ?? "target");
  const value = (at: number) =>
    total !== null && at === (total === "first" ? 0 : count - 1)
      ? LEFT_OUT
      : by === null
        ? "Target"
        : (values[total === "first" ? at - 1 : at] ?? "");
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
        {total !== null && `, total ${total}`}
      </h3>
      <div className="mb-table">
        <table className="table table-fixed">
          <thead>
            <tr>
              <th scope="col">{sentence(down)}</th>
              {columns.map((label) => (
                <th key={label} scope="col" className="text-end break-words">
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
                  <th scope="row" className="text-start break-words">
                    {label}
                  </th>
                  {columns.map((column, index) => (
                    <td
                      key={column}
                      className={`truncate text-end tabular-nums ${label === LEFT_OUT || column === LEFT_OUT ? "text-ink-muted" : ""}`}
                    >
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
        Fill in by {by === null ? grain : down}
        {total !== null && `, total ${total}`}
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
  by: string | null;
  grain: string;
  onPlace: (reading: Reading) => void;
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
            ? "They can be read in more than one way. Pick the one that matches what you copied."
            : "Fill them in only if the names match what you copied."}
          {pasted.summed &&
            " Some of the numbers add up the ones beside them. If they are totals, copy the block again without them."}
        </p>
        {pasted.readings.map((reading) => (
          <Preview
            key={`${reading.rows}|${reading.total ?? ""}`}
            pasted={pasted}
            reading={reading}
            by={by}
            grain={grain}
            onPlace={() => {
              onPlace(reading);
            }}
          />
        ))}
      </div>
    </SideSheet>
  );
}
