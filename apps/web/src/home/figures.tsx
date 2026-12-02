import {
  changeText,
  formatValue,
  type NumberBrand,
} from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  metricQuery,
  resolveView,
  valuesQuery,
  type Values,
} from "../catalog/values/queries";
import { comparisonLabel, periodLabel } from "../catalog/values/breakdown";
import { LineView } from "../charts/line";
import { brandQuery } from "../shell/brand";

type Verdict = "better" | "worse" | "flat" | null;

const VERDICT_CLASS = {
  better: "text-better",
  worse: "text-worse",
  flat: "text-ink-secondary",
  none: "text-ink-secondary",
} as const;

/** A change on last year with its arrow, coloured by the verdict the api gave it. */
function Change({
  change,
  verdict,
  brand,
}: {
  change: number | null;
  verdict: Verdict;
  brand: NumberBrand;
}) {
  if (change === null) return null;
  return (
    <span
      data-home-change
      data-verdict={verdict ?? "none"}
      className={`text-meta whitespace-nowrap tabular-nums ${VERDICT_CLASS[verdict ?? "none"]}`}
      title="Change on last year"
    >
      {change > 0 ? "↑ " : change < 0 ? "↓ " : ""}
      {changeText(Math.abs(change), brand).replace(/^\+/u, "")}
    </span>
  );
}

/** Metric tiles past this many, in pin order, draw no number. */
export const VALUE_TILES = 8;

/**
 * Each values read is one governed query from the person's 60 a minute, so a
 * tile keeps its answer for 5 minutes and does not read again when the tab
 * comes back into focus.
 */
const TILE_CACHE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false };

/**
 * The value over the metric's default period and its change on last year.
 * Every tile compares with last year. It reads the definition the values page
 * reads, then that page's default view with compare set to last year: the two
 * share the values answer when the metric's own default compare is last year.
 * The tile keeps this space while it loads; a failed read leaves it empty. A
 * trend line is drawn from the same answer's current series.
 */
export function PinnedFigure({
  target,
  label,
}: {
  target: string;
  label: string;
}) {
  const brand = useQuery(brandQuery);
  const metric = useQuery({ ...metricQuery(target), ...TILE_CACHE });
  const block = metric.data?.values ?? undefined;
  const view =
    block === undefined
      ? undefined
      : { ...resolveView(block, {}), compare: "last_year" as const };
  const values = useQuery({
    ...valuesQuery(target, view ?? {}),
    ...TILE_CACHE,
    enabled: view !== undefined,
  });
  const answer = values.data;
  // The catalog's format, as the values page formats its headline.
  const format = metric.data?.format ?? answer?.format ?? null;
  return (
    <span className="mt-1 flex w-full min-w-0 flex-col gap-1">
      <span
        className="flex min-h-7 flex-wrap items-baseline gap-x-2"
        data-home-value={answer === undefined ? "none" : "ready"}
      >
        {answer !== undefined && brand.data !== undefined && (
          <>
            <span className="look-numbers text-title leading-7 font-semibold tabular-nums">
              {answer.headline.value === null
                ? "No value"
                : formatValue(answer.headline.value, format, brand.data)}
            </span>
            <Change
              change={answer.headline.change}
              verdict={answer.headline.verdict}
              brand={brand.data}
            />
          </>
        )}
      </span>
      {/* Two lines kept on a phone, where it breaks after the comma. */}
      <span
        className="block min-h-5 text-meta text-ink-muted max-md:min-h-10"
        data-home-period
      >
        {answer !== undefined && <PeriodWords answer={answer} />}
      </span>
      <span className="block h-8 min-w-0" aria-hidden={answer === undefined}>
        {answer !== undefined && brand.data !== undefined && (
          <Trend
            answer={answer}
            label={label}
            format={format}
            brand={brand.data}
          />
        )}
      </span>
    </span>
  );
}

/**
 * What the number covers, in the values page's own words: "Last 90 days, vs
 * last year". A narrow tile breaks it after the comma, never inside a part.
 */
function PeriodWords({ answer }: { answer: Values }) {
  const period = periodLabel(answer.period);
  if (answer.compare === "none")
    return <span className="whitespace-nowrap">{period}</span>;
  return (
    <>
      <span className="whitespace-nowrap">{period},</span>{" "}
      <span className="whitespace-nowrap">
        vs {comparisonLabel(answer.compare).toLowerCase()}
      </span>
    </>
  );
}

function Trend({
  answer,
  label,
  format,
  brand,
}: {
  answer: Values;
  label: string;
  format: string | null;
  brand: NumberBrand;
}) {
  const current = answer.series.find((series) => series.name === "current");
  const categories = useMemo(
    () => current?.points.map((point) => point.start) ?? [],
    [current],
  );
  const lines = useMemo(
    () => [
      {
        name: label,
        values:
          current?.points.map((point) =>
            point.value === null ? null : Number(point.value),
          ) ?? [],
      },
    ],
    [current, label],
  );
  const drawn = lines[0]?.values.filter((value) => value !== null).length ?? 0;
  if (drawn < 2) return null;
  return (
    <LineView
      sparkline
      categories={categories}
      lines={lines}
      format={format}
      brand={brand}
      label={`${label} over the period`}
    />
  );
}
