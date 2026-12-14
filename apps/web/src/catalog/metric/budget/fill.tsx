import { useState } from "react";
import { Select } from "../../../shell/page";
import { decimal, labelOf, type Period } from "./periods";

/**
 * One value for a run of days, such as a campaign's: it fills the grid's open
 * cells, which are then reviewed and saved like typed ones.
 */
export function FillDays({
  days,
  values,
  onFill,
}: {
  days: readonly Period[];
  /** The split's values, or none for the metric's one target. */
  values: readonly string[];
  onFill: (
    from: string,
    to: string,
    text: string,
    value: string | null,
  ) => void;
}) {
  const [from, setFrom] = useState(days[0]?.from ?? "");
  const [to, setTo] = useState(days.at(-1)?.from ?? "");
  const [value, setValue] = useState("");
  const [text, setText] = useState("");
  const exact = decimal(text);
  const day = (
    label: string,
    chosen: string,
    choose: (from: string) => void,
    offered: readonly Period[],
  ) => (
    <label>
      {label}
      <Select
        aria-label={label}
        value={chosen}
        onChange={(event) => {
          choose(event.target.value);
        }}
      >
        {offered.map((each) => (
          <option key={each.from} value={each.from}>
            {labelOf("day", each.from)}
          </option>
        ))}
      </Select>
    </label>
  );
  return (
    <form
      aria-label="Fill days"
      className="inline-fields"
      onSubmit={(event) => {
        event.preventDefault();
        if (exact !== null)
          onFill(from, to, exact, value === "" ? null : value);
      }}
    >
      {day(
        "Fill from",
        from,
        (next) => {
          setFrom(next);
          if (next > to) setTo(next);
        },
        days,
      )}
      {day(
        "to",
        to,
        setTo,
        days.filter((each) => each.from >= from),
      )}
      {values.length > 0 && (
        <label>
          for
          <Select
            aria-label="for"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
            }}
          >
            <option value="">Every value</option>
            {values.map((each) => (
              <option key={each} value={each}>
                {each}
              </option>
            ))}
          </Select>
        </label>
      )}
      <label>
        with
        <input
          className="field w-28 text-right tabular-nums"
          inputMode="decimal"
          aria-label="Value for each day"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
      </label>
      <button type="submit" className="mb-button" disabled={exact === null}>
        Fill days
      </button>
    </form>
  );
}
