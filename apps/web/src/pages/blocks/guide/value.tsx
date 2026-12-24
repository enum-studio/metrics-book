import {
  formatValue,
  relativeChange,
  type NumberBrand,
} from "@metrics-book/charts";
import { figureRanges, partNames } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect } from "react";
import { ApiError } from "../../../api/client";
import { changeArrow, verdict } from "../../../charts/change";
import { brandQuery } from "../../../shell/brand";
import { metricDefinition, type MetricRef, type Page } from "../../data";
import { PageDefinition } from "../../definition-context";
import { guideRanges, type PageFilters, type Range } from "../../filters";
import {
  usePageMetricRead,
  usePageViewer,
  usePageViewerFailure,
} from "../../viewer";
import type { AreaMetric } from "../../../book/area-api";
import { useCsvLines } from "../block-csv";
import { directionOfTag, tileQuery } from "../data";
import { partSource, useBlockRead, type BlockRead } from "../../page-read";

const today = () => new Date().toISOString().slice(0, 10);

/**
 * The day a guide's period ends on. An export carries the day it was asked
 * for, which its credential's dates are pinned to: one drawn after midnight
 * UTC still reads that day's 90. Everywhere else it is today.
 */
export const useGuideDay = () =>
  useContext(PageDefinition)?.reference_date ?? today();

/** The page's filters with a guide's period: a guide has no filter bar. */
export function guideFilters(
  filters: PageFilters,
  on: string = today(),
): PageFilters {
  const { range, comparison } = figureRanges(filters, false, on);
  return { ...filters, compare: "prior_year", range, comparison };
}

/** The ranges a guide block asks the api for. */
export const useGuideRanges = () => guideRanges(useGuideDay());

/**
 * The filters a guide block reads values under: the guide period on a page
 * with no filter bar, the page's own filters on one that has a bar.
 */
export const figureFilters = (
  filters: PageFilters,
  filtered: boolean,
  on?: string,
) => (filtered ? filters : guideFilters(filters, on));

const DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const day = (value: string) => DATE.format(new Date(`${value}T00:00:00Z`));
const span = (range: Range) => `${day(range.start)} to ${day(range.end)}`;
const same = (left: Range, right: Range) =>
  left.start === right.start && left.end === right.end;

/** "Last 90 days against last year" for the guide period; dates for any other. */
export function periodWords(
  range: Range,
  comparison: Range | null,
  on: string = today(),
) {
  const guide = guideRanges(on);
  if (
    same(range, guide.range) &&
    comparison !== null &&
    same(comparison, guide.comparison)
  )
    return "Last 90 days against last year";
  return comparison === null
    ? span(range)
    : `${span(range)} against ${span(comparison)}`;
}

/** The guide period, as every guide figure's caption words it. */
export function guidePeriodWords(on?: string) {
  const { range, comparison } = guideRanges(on ?? today());
  return periodWords(range, comparison, on);
}

/**
 * What a bridge and drivers say on a page that is narrowed: they read the whole
 * metric, so no chosen value and no entity holds for their numbers.
 */
export const wholeWords = (
  filters: PageFilters,
  parameter: Page["parameter"],
) =>
  parameter !== null ||
  Object.values(filters.dimensions).some((values) => values.length > 0)
    ? ["Page filters not applied"]
    : [];

/** One caption under a guide block with values, naming the period they cover. */
export function PeriodCaption({
  range,
  comparison,
  also = [],
}: {
  range: Range;
  comparison: Range | null;
  /** What else holds for the block's numbers (`wholeWords`). */
  also?: readonly string[];
}) {
  const on = useGuideDay();
  return (
    <p data-guide-period className="text-meta text-ink-muted">
      {[periodWords(range, comparison, on), ...also].join(" · ")}
    </p>
  );
}

/** The caption for a block whose values are read through `GuideFigure`. */
export function FiguresCaption({
  filters,
  filtered,
}: {
  filters: PageFilters;
  filtered: boolean | undefined;
}) {
  const on = useGuideDay();
  const { range, comparison } = figureFilters(filters, filtered === true, on);
  return <PeriodCaption range={range} comparison={comparison} />;
}

/** An answer's `period`, as the two ranges the caption words. */
export const answerRanges = (period: {
  from: string;
  to: string;
  comparison_from: string | null;
  comparison_to: string | null;
}) => ({
  range: { start: period.from, end: period.to },
  comparison:
    period.comparison_from === null || period.comparison_to === null
      ? null
      : { start: period.comparison_from, end: period.comparison_to },
});

export const NOT_VISIBLE = "Not visible to you";

/** A metric the reader may not see answers 403 or 404; the block says so instead of failing. */
export const isHidden = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

const CHANGE_CLASS = {
  better: "text-better",
  worse: "text-worse",
  flat: "text-ink-secondary",
  none: "text-ink-secondary",
} as const;

/** A line stays on one row beside its label; a tile may wrap. */
const lineText = (size: "tile" | "line") =>
  size === "line" ? " shrink-0 whitespace-nowrap" : "";

export function NotVisible({ size = "tile" }: { size?: "tile" | "line" }) {
  return (
    <span
      data-not-visible
      data-mb-sealed=""
      className={`text-ink-muted${lineText(size)}`}
    >
      {NOT_VISIBLE}
    </span>
  );
}

/** A change as a pill's text and its verdict class. */
export function changePill(
  change: number,
  direction: "higher" | "lower" | null,
  brand: NumberBrand,
) {
  const result = verdict(change, direction, change);
  return {
    text: `${changeArrow(change, result)}${formatValue(Math.abs(change), "0.0%", { ...brand, signDisplay: "never" })}`,
    verdict: result ?? "none",
    className: CHANGE_CLASS[result ?? "none"],
  };
}

/** A change as a pill's text and its verdict class; null when there is nothing to compare. */
export function changeOf(
  value: number | null,
  comparison: number | null,
  direction: "higher" | "lower" | null,
  brand: NumberBrand,
) {
  const change = relativeChange(value, comparison);
  return change === null ? null : changePill(change, direction, brand);
}

/** A guide figure's parts in the page read: `figure:<dataset>.<metric>`. */
export const figureSource = (read: BlockRead | undefined, metric: MetricRef) =>
  partSource(read, partNames.figure(metric));

/**
 * One metric's value over the guide period and its change on the same period
 * last year, through the query service as a tile reads it, or from the page
 * read's parts on an open page. On a page with a filter bar (`filtered`) it
 * reads the page's filters instead.
 */
export function GuideFigure({
  metric,
  filters: page,
  parameter,
  filtered = false,
  size = "tile",
  onHidden,
}: {
  metric: MetricRef;
  filters: PageFilters;
  parameter: Page["parameter"];
  filtered?: boolean;
  size?: "tile" | "line";
  /** Called when the reader may not see this value. */
  onHidden?: () => void;
}) {
  const brand = useQuery(brandQuery);
  const filters = figureFilters(page, filtered, useGuideDay());
  const viewer = usePageViewer(true);
  const viewerFailure = usePageViewerFailure();
  const descriptor = usePageMetricRead(viewer, metric);
  const read = useBlockRead();
  const query = tileQuery(
    metric,
    filters,
    parameter,
    false,
    descriptor ?? undefined,
    figureSource(read ?? undefined, metric),
  );
  const { data, error } = useQuery(
    descriptor === null || read === null ? { ...query, enabled: false } : query,
  );
  const hidden = isHidden(error);
  useCsvLines(
    ["metric", "value", "comparison"],
    data === undefined || error !== null
      ? null
      : [[data.label, data.value, data.comparison]],
  );
  useEffect(() => {
    if (hidden) onHidden?.();
  }, [hidden, onHidden]);
  if (hidden) return <NotVisible size={size} />;
  if (error !== null || (viewer === null && viewerFailure !== null))
    return (
      <span
        role="alert"
        data-mb-sealed=""
        className={`text-ink-muted${lineText(size)}`}
      >
        Could not load this value
      </span>
    );
  if (data === undefined || brand.data === undefined)
    return (
      <span
        data-loading
        role="status"
        className={`text-ink-muted${lineText(size)}`}
      >
        Loading
      </span>
    );
  const change = changeOf(
    data.value,
    data.comparison,
    data.direction,
    brand.data,
  );
  return (
    <FigureView
      size={size}
      text={
        data.value === null
          ? "No value"
          : formatValue(data.value, data.format, brand.data)
      }
      change={change}
    />
  );
}

type FigureChange = NonNullable<ReturnType<typeof changeOf>>;

/** A value and its change as a guide shows them: one look for a tile and a line. */
function FigureView({
  size,
  text,
  change,
}: {
  size: "tile" | "line";
  text: string;
  change: FigureChange | null;
}) {
  return (
    <span
      className={
        size === "tile"
          ? "flex min-w-0 flex-col gap-1"
          : "flex shrink-0 flex-wrap items-baseline justify-end gap-x-2 whitespace-nowrap"
      }
    >
      <span
        data-guide-value
        className={`look-numbers tabular-nums ${size === "tile" ? "text-title" : "text-body"}${lineText(size)}`}
      >
        {text}
      </span>
      {change !== null && (
        <span
          data-guide-change
          data-verdict={change.verdict}
          className={`text-meta tabular-nums ${change.className}${lineText(size)}`}
        >
          {change.text}
        </span>
      )}
    </span>
  );
}

/**
 * A value the book's own answer carries, for its period: no query of its own.
 * The item's own `format` formats the value (a null format reads as a plain
 * number) and its `direction` gives the change its verdict: `in_band`,
 * `neutral` and null have none, and a change of zero reads flat.
 */
export function BookFigure({
  figure,
  size = "line",
}: {
  figure: Pick<AreaMetric, "value" | "change" | "format" | "direction">;
  size?: "tile" | "line";
}) {
  const brand = useQuery(brandQuery);
  if (brand.data === undefined)
    return (
      <span
        data-loading
        role="status"
        className={`text-ink-muted${lineText(size)}`}
      >
        Loading
      </span>
    );
  const { value, change } = figure;
  return (
    <FigureView
      size={size}
      text={formatValue(value, figure.format, brand.data)}
      change={
        change === null
          ? null
          : changePill(change, directionOfTag(figure.direction), brand.data)
      }
    />
  );
}

/** The one note a book answer with `values_truncated` carries. */
export function TruncatedNote() {
  return (
    <p data-values-truncated className="text-meta text-ink-muted">
      Some values were left out to keep this page fast.
    </p>
  );
}

/** A metric's number format, so a value the api sends as text reads as the catalog says. */
export function useMetricFormat(metric: MetricRef) {
  return useQuery({
    queryKey: ["guide", "format", metric],
    retry: false,
    queryFn: ({ client }) =>
      metricDefinition(client, metric).then((found) => found.format),
  });
}
