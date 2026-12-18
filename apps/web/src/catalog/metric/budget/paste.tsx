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
  /** Where the person was, to go back to once they have answered. */
  field: HTMLElement | null;
};

/** The columns that stay readable side by side; the rest follow under them. */
const COLUMNS = 4;

const LEFT_OUT = "Total, left out";

/** The block as it was copied, named the way one reading names it. */
function Preview({
  pasted,
  reading: { rows, total },
  by,
  named,
  grain,
  onPlace,
}: {
  pasted: Pasted;
  reading: Reading;
  by: string | null;
  /** A split's value as a person reads it. */
  named: (value: string) => string;
  grain: string;
  onPlace: () => void;
}) {
  const id = useId();
  const { block, values, periods } = pasted;
  const width = Math.max(...block.map((row) => row.length));
  const count = rows === "line" ? block.length : width;
  const value = (at: number) =>
    total !== null && at === (total === "first" ? 0 : count - 1)
      ? LEFT_OUT
      : by === null
        ? "Target"
        : named(values[total === "first" ? at - 1 : at] ?? "");
  const period = (at: number) => periods[at]?.label ?? "";
  const columns = Array.from({ length: width }, (_, at) => ({
    at,
    label: rows === "line" ? period(at) : value(at),
  }));
  const down = rows === "line" ? (by ?? "target") : grain;
  const across = rows === "line" ? grain : (by ?? "target");
  return (
    <section
      aria-labelledby={id}
      className="space-y-3 rounded border border-border p-4"
    >
      <h3 id={id} className="font-medium text-ink">
        {by === null
          ? `One target for each ${grain}`
          : `${sentence(down)} down, ${across} across`}
        {total !== null && `, total ${total}`}
      </h3>
      {/* No number is left out of sight: a sum or a heading in what was
          copied shows only by the name it would be given. */}
      {columns
        .filter(({ at }) => at % COLUMNS === 0)
        .map(({ at: first }) => (
          <div key={first} className="mb-table">
            <table className="table table-fixed">
              <thead>
                <tr>
                  <th scope="col">{sentence(down)}</th>
                  {columns
                    .slice(first, first + COLUMNS)
                    .map(({ at, label }) => (
                      <th key={at} scope="col" className="text-end break-words">
                        {label}
                      </th>
                    ))}
                </tr>
              </thead>
              <tbody>
                {block.map((cells, row) => {
                  const name = rows === "line" ? value(row) : period(row);
                  return (
                    <tr key={name}>
                      <th scope="row" className="text-start break-words">
                        {name}
                      </th>
                      {columns
                        .slice(first, first + COLUMNS)
                        .map(({ at, label }) => (
                          <td
                            key={at}
                            className={`text-end break-words tabular-nums ${name === LEFT_OUT || label === LEFT_OUT ? "text-ink-muted" : ""}`}
                          >
                            {cells[at] ?? ""}
                          </td>
                        ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      <button
        type="button"
        className="mb-button"
        aria-describedby={id}
        onClick={onPlace}
      >
        {by === null ? "Fill in" : `Fill in by ${down}`}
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
  named,
  grain,
  onPlace,
  onClose,
}: {
  pasted: Pasted;
  by: string | null;
  /** A split's value as a person reads it. */
  named: (value: string) => string;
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
            ? "They can be read in more than one way. Pick the one where each number stands by its own name."
            : "Fill them in if each number stands by its own name. Totals, headings and blank rows in what you copied move the numbers after them."}
        </p>
        {pasted.readings.map((reading) => (
          <Preview
            key={`${reading.rows}|${reading.total ?? ""}`}
            pasted={pasted}
            reading={reading}
            by={by}
            named={named}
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
