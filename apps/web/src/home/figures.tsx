import {
  formatValue,
  roundsToZero,
  type NumberBrand,
} from "@metrics-book/charts";
import {
  HOME_TILE_VIEW,
  KEY_NUMBERS_MAX,
} from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { changeArrow } from "../charts/change";
import { useMemo, useState } from "react";
import { ApiError } from "../api/client";
import { queryRetryDelay, rateLimitRetry } from "../api/query-retry";
import {
  metricQuery,
  readValues,
  resolveView,
  valuesQuery,
  type Values,
} from "../catalog/values/queries";
import { comparisonLabel, periodLabel } from "../catalog/values/breakdown";
import { LineView } from "../charts/line";
import { valuesPartSteps } from "../charts/to-date";
import { compactValue } from "../pages/blocks/kpi-tiles";
import { toDay } from "../pages/ends-apart";
import { brandQuery } from "../shell/brand";
import { TAP } from "./parts";
import { tileReads } from "./tile-reads";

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
  const neutral = roundsToZero(change);
  const said = neutral ? "flat" : verdict;
  return (
    <span
      data-home-change
      data-verdict={said ?? "none"}
      className={`text-meta whitespace-nowrap tabular-nums ${VERDICT_CLASS[said ?? "none"]}`}
      title="Change on last year"
    >
      {changeArrow(change, neutral ? "flat" : null)}
      {formatValue(Math.abs(change), "0.0%", {
        ...brand,
        signDisplay: "never",
      })}
    </span>
  );
}

/** Metric tiles past this many, in pin order, draw no number. */
export const VALUE_TILES = KEY_NUMBERS_MAX;

/**
 * Each values read is one governed query from the reader's per-minute quota,
 * so a tile keeps its answer for 5 minutes and does not read again when the
 * tab comes back into focus. A 429, which the demo's visitor meets when the
 * query slots are full, is tried again after its Retry-After; after any other
 * failure the tile says so (FailedFigure) and the reader decides.
 */
const TILE_CACHE = {
  staleTime: 5 * 60_000,
  refetchOnWindowFocus: false,
  retry: rateLimitRetry,
  retryDelay: queryRetryDelay,
};

/**
 * The value over the metric's default period and its change on last year.
 * Every tile compares with last year. It reads the definition the values page
 * reads, then that page's default view with compare set to last year: the two
 * share the values answer when the metric's own default compare is last year.
 * The values read waits its turn in the home's tile queue at `place`, two at a
 * time; lower places read first. A null place reads nothing.
 */
export function useFigure(target: string, place: number | null) {
  const metric = useQuery({
    ...metricQuery(target),
    ...TILE_CACHE,
    enabled: place !== null,
  });
  const block = metric.data?.values ?? undefined;
  const view =
    block === undefined
      ? undefined
      : { ...resolveView(block, {}), ...HOME_TILE_VIEW };
  const values = useQuery({
    ...valuesQuery(target, view ?? {}),
    queryFn: ({ signal }) =>
      tileReads(
        place ?? 0,
        () => readValues(target, view ?? {}, signal),
        signal,
      ),
    ...TILE_CACHE,
    enabled: place !== null && view !== undefined,
  });
  // The first of the two reads that failed with nothing to show. It stays
  // failed while it is read again, also when that waits for a connection. A
  // disabled read still carries an error another page left in the cache.
  const failed =
    place === null
      ? undefined
      : [metric, values].find(
          (read) => read.data === undefined && read.errorUpdateCount > 0,
        );
  // A read asked for again forgets its error, so the tile keeps the last one.
  const [last, setLast] = useState<Error | null>(null);
  if (failed !== undefined && failed.error !== null && failed.error !== last)
    setLast(failed.error);
  // Null while the tile comes back and first reads again: it then loads as any.
  const error = failed?.error ?? last;
  return {
    answer: values.data,
    /** The metric has no values to read, so nothing is on its way. */
    empty: metric.data !== undefined && block === undefined,
    // The catalog's format, as the values page formats its headline.
    format: metric.data?.format ?? values.data?.format ?? null,
    failure:
      failed === undefined || error === null
        ? null
        : {
            error,
            asking: failed.fetchStatus !== "idle",
            again: () => void failed.refetch(),
          },
  };
}

type Figure = ReturnType<typeof useFigure>;

/**
 * A refusal answers the same the next time; anything else may not. A query the
 * data source failed is a 400 that passes once its table is back.
 */
const mayPass = (error: unknown) =>
  !(error instanceof ApiError) ||
  error.status === 0 ||
  error.status === 429 ||
  error.status >= 500 ||
  error.kind === "engine_query_failed";

/**
 * What a tile says in place of a number it could not read: that, the api's own
 * reason, and a button to try again where that can help. The button sits
 * above the link that covers the tile. No alert role: eight tiles can fail at
 * once, and each says it where its number would be.
 */
export function FailedFigure({
  failure,
  label,
  onAgain,
}: {
  failure: NonNullable<Figure["failure"]>;
  label: string;
  onAgain: () => void;
}) {
  const { error, asking, again } = failure;
  const doing = asking ? "Trying again" : "Try again";
  return (
    <span
      className="mt-1 flex w-full min-w-0 flex-col items-start gap-1 text-meta text-ink-secondary"
      data-home-value="failed"
    >
      <span>This number could not be read.</span>
      <span className="[overflow-wrap:anywhere] text-ink-muted">
        {error instanceof ApiError
          ? error.message
          : "The answer was not one this page can read."}
      </span>
      {mayPass(error) && (
        <button
          type="button"
          className={`link relative z-1 ${TAP}`}
          aria-label={`${doing}: ${label}`}
          aria-disabled={asking}
          onClick={() => {
            if (asking) return;
            onAgain();
            again();
          }}
        >
          {doing}
        </button>
      )}
    </span>
  );
}

/**
 * The tile's number, its change and a trend line, which is drawn from the same
 * answer's current series. The tile keeps this space while it loads.
 */
export function PinnedFigure({
  figure,
  label,
}: {
  figure: Figure;
  label: string;
}) {
  const brand = useQuery(brandQuery);
  const { answer, empty, format } = figure;
  const raw = answer?.headline.value ?? null;
  const full =
    raw === null || brand.data === undefined
      ? "No value"
      : formatValue(raw, format, brand.data);
  // A long value shows compact at every width, so a tile never breaks a
  // number; the full one is its title and accessible name.
  const short =
    raw === null || brand.data === undefined
      ? null
      : compactValue(Number(raw), format, brand.data);
  return (
    <span className="mt-1 flex w-full min-w-0 flex-col gap-1">
      <span
        className="flex min-h-7 flex-wrap items-baseline gap-x-2"
        data-home-value={
          empty ? "empty" : answer === undefined ? "none" : "ready"
        }
      >
        {empty && (
          <span className="text-meta leading-7 text-ink-secondary">
            No values available yet
          </span>
        )}
        {answer !== undefined && brand.data !== undefined && (
          <>
            <span
              className="look-numbers text-title leading-7 font-semibold whitespace-nowrap tabular-nums"
              data-home-headline
              title={short === null ? undefined : full}
            >
              {short === null ? (
                full
              ) : (
                <>
                  <span aria-hidden="true">{short}</span>
                  <span className="sr-only">{full}</span>
                </>
              )}
            </span>
            <Change
              change={answer.headline.change}
              verdict={answer.headline.verdict}
              brand={brand.data}
            />
          </>
        )}
      </span>
      {/* The lines it breaks into are kept while it loads: three on a phone,
          two where four tiles share the row. */}
      <span
        className="block min-h-5 text-meta text-ink-muted max-md:min-h-15 xl:min-h-10"
        data-home-period
      >
        {answer !== undefined && brand.data !== undefined && (
          <PeriodWords answer={answer} locale={brand.data.locale} />
        )}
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
 * What the number covers: "Last 90 days to 22 Dec, vs last year". The day is
 * the last complete one, so a reader sees why a page's number, which holds
 * today, is another. A narrow tile breaks it between the parts, never inside one.
 */
function PeriodWords({ answer, locale }: { answer: Values; locale: string }) {
  const until = toDay(answer.to, locale);
  const compared = answer.compare !== "none";
  return (
    <>
      <span className="whitespace-nowrap">{periodLabel(answer.period)}</span>{" "}
      <span className="whitespace-nowrap">
        {until}
        {compared && ","}
      </span>
      {compared && (
        <>
          {" "}
          <span className="whitespace-nowrap">
            vs {comparisonLabel(answer.compare).toLowerCase()}
          </span>
        </>
      )}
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
  const toDate = useMemo(() => valuesPartSteps(answer), [answer]);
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
      dateGrain={answer.grain}
      toDate={toDate}
      // Inside the row's link: no second tab stop within it.
      steppable={false}
    />
  );
}
