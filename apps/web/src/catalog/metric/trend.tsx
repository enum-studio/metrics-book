import type { NumberBrand } from "@metrics-book/charts";
import { useMemo } from "react";
import { LineView, type Band, type Line } from "../../charts/line";
import { valuesPartSteps } from "../../charts/to-date";
import { comparisonLabel } from "../values/breakdown";
import type { Values } from "../values/queries";

const pointsOf = (answer: Values | undefined, name = "current") =>
  answer?.series.find((series) => series.name === name)?.points;
const numbers = (points: ReturnType<typeof pointsOf>) =>
  (points ?? []).map((point) =>
    point.value === null ? null : Number(point.value),
  );

/**
 * Where the days that can still change begin: at the step that holds the first
 * of them, or at the chart's start where all of them do. The last step has no
 * width of its own, so a band there takes in the line that leads up to it.
 */
export function bandOf(
  starts: readonly string[],
  day: string,
): Band | undefined {
  const holds = starts.findLastIndex((start) => start.slice(0, 10) <= day);
  const from = starts[Math.max(0, Math.min(holds, starts.length - 2))];
  return from === undefined ? undefined : { from };
}

/**
 * The metric over its period beside last year, or for a plan variance the
 * metric beside its plan: the gap is what stands between the two lines.
 */
export default function Trend({
  name,
  answer,
  against,
  arriving,
  fromZero,
  format,
  brand,
}: {
  name: string;
  answer: Values;
  /** A plan variance's two metrics, once both are read. */
  against?: { actual: Values; plan: Values; name: string } | undefined;
  /** The first day a part of it can still change, and which part. */
  arriving?: { from: string; text: string } | undefined;
  fromZero: boolean;
  format: string | null;
  brand: NumberBrand;
}) {
  const shown = against?.actual ?? answer;
  const categories = useMemo(
    () => pointsOf(shown)?.map((point) => point.start) ?? [],
    [shown],
  );
  const lines = useMemo((): Line[] => {
    if (against !== undefined)
      return [
        { name: against.name, values: numbers(pointsOf(against.actual)) },
        { name: "Plan", values: numbers(pointsOf(against.plan)), plan: true },
      ];
    const before = numbers(pointsOf(answer, "comparison"));
    return [
      { name: "This period", values: numbers(pointsOf(answer)) },
      ...(before.some((value) => value !== null)
        ? [
            {
              name: comparisonLabel(answer.compare),
              values: before,
              previous: true,
            },
          ]
        : []),
    ];
  }, [answer, against]);
  const toDate = useMemo(() => valuesPartSteps(shown), [shown]);
  const band = useMemo(
    () => arriving && bandOf(categories, arriving.from),
    [categories, arriving],
  );
  if ((lines[0]?.values.filter((value) => value !== null).length ?? 0) < 2)
    return null;
  return (
    <>
      <LineView
        short
        categories={categories}
        lines={lines}
        format={format}
        brand={brand}
        label={`${name} over the period`}
        dateGrain={shown.grain}
        toDate={toDate}
        fromZero={fromZero}
        band={band}
      />
      {band !== undefined && (
        <p className="mt-2 flex items-center gap-2 text-meta text-ink-muted">
          <span
            aria-hidden="true"
            className="size-3 shrink-0 rounded-sm border border-warning bg-warning-soft"
          />
          {arriving?.text}
        </p>
      )}
    </>
  );
}
