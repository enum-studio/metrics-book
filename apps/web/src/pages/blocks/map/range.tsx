import { useMemo } from "react";
import { Explained, type Meaning } from "../../../shell/explained";
import { numeric, type MapPoint } from "../../../charts/map-layout";

/** The lowest and highest value a place may have; null where the reader set no limit. */
export type Limit = readonly [number | null, number | null];

/**
 * A metric's lowest and highest value as two thumbs on one line. The line runs
 * over the values the places have, not over the numbers between them, so one
 * very large place does not press all the others into its first few pixels.
 */
export function Range({
  name,
  meaning,
  values,
  failed,
  text,
  chosen,
  onChoose,
}: {
  name: string;
  meaning?: Meaning;
  values: ReadonlyMap<string, MapPoint["value"]> | undefined;
  /** The metric could not be read, so it leaves nothing out. */
  failed: boolean;
  text: (value: MapPoint["value"]) => string;
  chosen: Limit | undefined;
  /** The new limits, or null once neither end has one. */
  onChoose: (range: Limit | null) => void;
}) {
  const steps = useMemo(
    () =>
      [...new Set([...(values?.values() ?? [])].filter(numeric))].sort(
        (left, right) => left - right,
      ),
    [values],
  );
  const last = steps.length - 1;
  const [least = null, most = null] = chosen ?? [];
  // A metric of text or of one value has nothing to choose between, but a
  // limit set on other numbers stays in sight.
  if (values !== undefined && last < 1 && chosen === undefined) return null;
  const above = least === null ? 0 : steps.findIndex((step) => step >= least);
  const below =
    most === null ? last : steps.findLastIndex((step) => step <= most);
  const low = above < 0 ? Math.max(0, last) : above;
  const high = Math.max(0, below);
  const choose = (range: Limit) => {
    onChoose(range[0] === null && range[1] === null ? null : range);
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
      value={at}
      disabled={values === undefined || failed || last < 1}
      data-top={which === "Lowest" && low > last / 2 ? "" : undefined}
      onChange={(event) => {
        move(Number(event.target.value));
      }}
    />
  );
  return (
    <div className="city-limit" data-on={chosen ? "" : undefined}>
      <span>
        <Explained alone meaning={meaning}>
          {name}
        </Explained>
      </span>
      <output>
        {failed
          ? "Did not load"
          : values === undefined
            ? ""
            : `${text(least ?? steps[0] ?? null)} to ${text(most ?? steps[last] ?? null)}`}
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
          const at = Math.min(to, high);
          choose([at === 0 ? null : (steps[at] ?? null), most]);
        })}
        {thumb("Highest", high, (to) => {
          const at = Math.max(to, low);
          choose([least, at === last ? null : (steps[at] ?? null)]);
        })}
      </div>
    </div>
  );
}
