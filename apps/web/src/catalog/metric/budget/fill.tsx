import { useState } from "react";
import { Select } from "../../../shell/page";
import { NumberField } from "./grid";
import { labelOf, typedValue, type Period } from "./periods";

/**
 * One value for a run of days, such as a campaign's: it fills the grid's open
 * cells, which are then reviewed and saved like typed ones.
 */
export function FillDays({
  days,
  values,
  percent,
  onFill,
}: {
  days: readonly Period[];
  /** The split's values, or none for the metric's one target. */
  values: readonly string[];
  /** The metric is a percentage, so the value is typed in percent. */
  percent: boolean;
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
  const valid = typedValue(text, percent) !== null;
  const count = days.filter(
    (each) => each.from >= from && each.from <= to,
  ).length;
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
        if (valid) onFill(from, to, text.trim(), value === "" ? null : value);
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
        <NumberField
          className="w-full lg:w-28"
          unit={percent ? "%" : undefined}
          aria-label="Value for each day"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
      </label>
      <button type="submit" className="mb-button" disabled={!valid}>
        Fill {count} {count === 1 ? "day" : "days"}
      </button>
    </form>
  );
}
