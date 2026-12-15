import { useMemo } from "react";
import { numeric, type MapPoint } from "../../../charts/map-layout";

/**
 * A metric's lowest and highest value as two thumbs on one line. The line runs
 * over the values the places have, not over the numbers between them, so one
 * very large place does not press all the others into its first few pixels.
 */
export function Range({
  name,
  values,
  text,
  chosen,
  onChoose,
}: {
  name: string;
  values: ReadonlyMap<string, MapPoint["value"]> | undefined;
  text: (value: MapPoint["value"]) => string;
  chosen: readonly [number, number] | undefined;
  /** The new limits, or null once they leave nothing out. */
  onChoose: (range: readonly [number, number] | null) => void;
}) {
  const steps = useMemo(
    () =>
      [...new Set([...(values?.values() ?? [])].filter(numeric))].sort(
        (left, right) => left - right,
      ),
    [values],
  );
  const last = steps.length - 1;
  // A metric of text or of one value has nothing to choose between.
  if (values !== undefined && last < 1) return null;
  const above = chosen && steps.findIndex((step) => step >= chosen[0]);
  const below = chosen && steps.findLastIndex((step) => step <= chosen[1]);
  const low = above === undefined ? 0 : above < 0 ? last : above;
  const high = below === undefined ? last : Math.max(0, below);
  const choose = (from: number, to: number) => {
    const least = steps[from];
    const most = steps[to];
    onChoose(
      (from === 0 && to === last) || least === undefined || most === undefined
        ? null
        : [least, most],
    );
  };
  const thumb = (
    which: "Lowest" | "Highest",
    at: number,
    move: (to: number) => void,
  ) => (
    <input
      type="range"
      aria-label={`${which} ${name}`}
      aria-valuetext={text(steps[at] ?? null)}
      min={0}
      max={Math.max(1, last)}
      value={Math.max(0, at)}
      disabled={values === undefined}
      onChange={(event) => {
        move(Number(event.target.value));
      }}
    />
  );
  return (
    <div className="city-limit" data-on={chosen ? "" : undefined}>
      <span>{name}</span>
      <output>
        {values === undefined
          ? ""
          : `${text(steps[low] ?? null)} to ${text(steps[high] ?? null)}`}
      </output>
      <div
        className="city-range"
        ref={(element) => {
          const at = (index: number) =>
            `${String(last < 1 ? 0 : (index / last) * 100)}%`;
          element?.style.setProperty("--low", at(low));
          element?.style.setProperty("--high", last < 1 ? "100%" : at(high));
        }}
      >
        {thumb("Lowest", low, (to) => {
          choose(Math.min(to, high), high);
        })}
        {thumb("Highest", high, (to) => {
          choose(low, Math.max(to, low));
        })}
      </div>
    </div>
  );
}
