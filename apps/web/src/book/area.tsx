import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ApiError } from "../api/client";
import { MetricLink } from "../catalog/metric/sheet-link";
import {
  MetricSheetHost,
  useMetricSheetSearch,
} from "../pages/blocks/metric-sheet";
import { NO_FILTERS, usePageFilters } from "../pages/use-filters";
import {
  answerRanges,
  BookFigure,
  PeriodCaption,
  guideFilters,
  TruncatedNote,
} from "../pages/blocks/guide/value";
import { Breadcrumbs } from "../shell/page";
import { ErrorState, Loading, RefusalState } from "../shell/states";
import { sentence } from "../shell/text";
import type { AreaAnswer, AreaMetric, AreaSumTerm } from "./area-api";
import { areaQuery, readingTime } from "./data";
import { ShortText } from "../catalog/short-text";

const route = getRouteApi("/shell/wide/book/areas/$area");

/** Six drivers and four of each other tier show before "Show all" (spec G3). */
export const shownBefore = (tier: string) => (tier === "driver" ? 6 : 4);

const TERM =
  "flex min-w-0 flex-col gap-0.5 rounded-card border border-border bg-surface px-3.5 py-3 hover:border-accent";

function SumRow({ sum }: { sum: NonNullable<AreaAnswer["sum"]> }) {
  const label = sum.metric.label ?? sentence(sum.metric.metric);
  // A term the reader may not see would let the parent minus its visible
  // siblings give the hidden value back, so the parent stands alone.
  const hidden = sum.terms.some((term) => !term.visible);
  const result = (
    <MetricLink
      dataset={sum.metric.dataset}
      metric={sum.metric.metric}
      className={`${TERM} bg-sunken font-medium`}
    >
      {label}
      <BookFigure figure={sum.metric} size="line" />
    </MetricLink>
  );
  if (hidden)
    return (
      <div role="group" aria-label={`${label}, with a term you may not see`}>
        {result}
        <p data-not-visible className="mt-2 text-meta text-ink-muted">
          Not visible to you
        </p>
      </div>
    );
  const terms = sum.terms.filter(
    (term): term is Extract<AreaSumTerm, { visible: true }> => term.visible,
  );
  return (
    <div
      role="group"
      aria-label={`${label} is a sum`}
      className="flex flex-wrap items-stretch gap-2"
    >
      {terms.map((term, index) => (
        <span key={`${term.label}-${String(index)}`} className="contents">
          {(index > 0 || term.sign < 0) && (
            <span
              className="grid min-w-5 place-items-center text-heading text-ink-muted"
              aria-label={term.sign > 0 ? "plus" : "minus"}
            >
              {term.sign > 0 ? "+" : "-"}
            </span>
          )}
          <span className={`${TERM} min-w-36 flex-1 basis-36`}>
            {term.label}
          </span>
        </span>
      ))}
      <span
        className="grid min-w-5 place-items-center text-heading text-ink-muted"
        aria-label="equals"
      >
        =
      </span>
      {result}
    </div>
  );
}

function MetricCard({ metric }: { metric: AreaMetric }) {
  return (
    <li className="relative flex min-w-0 flex-col gap-1 rounded-card border border-border bg-surface px-3.5 py-3 hover:border-accent">
      <div className="flex items-start justify-between gap-2">
        <MetricLink
          dataset={metric.dataset}
          metric={metric.metric}
          className="font-semibold after:absolute after:inset-0 hover:underline"
        >
          {metric.label ?? sentence(metric.metric)}
        </MetricLink>
        {metric.importance !== null && (
          <span className="badge shrink-0">{sentence(metric.importance)}</span>
        )}
      </div>
      {metric.summary !== null && (
        <p className="text-ink-secondary">
          <ShortText text={metric.summary} />
        </p>
      )}
      <div className="mt-auto flex pt-1">
        <BookFigure figure={metric} size="line" />
      </div>
    </li>
  );
}

function Tiers({ area, all }: { area: AreaAnswer; all: boolean }) {
  const cut = area.tiers.some(
    (tier) => tier.metrics.length > shownBefore(tier.tier),
  );
  const total = area.tiers.reduce((sum, tier) => sum + tier.metrics.length, 0);
  return (
    <section aria-label="The metrics, by what they do" className="grid gap-4">
      <h2 className="section-title">The metrics, by what they do</h2>
      {area.tiers
        .filter((tier) => tier.metrics.length > 0)
        .map((tier) => (
          <section
            key={tier.tier}
            aria-label={tier.heading}
            data-tier={tier.tier}
            className="grid gap-2 border-t border-border pt-3 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-4"
          >
            <h3 className="font-semibold">{tier.heading}</h3>
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-2.5">
              {(all
                ? tier.metrics
                : tier.metrics.slice(0, shownBefore(tier.tier))
              ).map((metric) => (
                <MetricCard
                  key={`${metric.dataset}.${metric.metric}`}
                  metric={metric}
                />
              ))}
            </ul>
          </section>
        ))}
      {cut && !all && (
        <div>
          <Link
            to="."
            search={(
              previous: Record<string, string | string[] | undefined>,
            ) => ({
              ...previous,
              show: "all",
            })}
            replace
            className="mb-button"
          >
            Show all {total}
          </Link>
        </div>
      )}
    </section>
  );
}

function NotFound() {
  return (
    <>
      <h1 className="page-title">Area not found</h1>
      <p className="page-note">
        This area does not exist, or you do not have access to it.
      </p>
      <Link to="/book" className="mb-button mt-4">
        Open the Metrics Book
      </Link>
    </>
  );
}

/** One area, generated from its file, its metrics' tiers and the tree. */
export default function BookArea() {
  const { area: name } = route.useParams();
  const search = route.useSearch();
  const area = useQuery(areaQuery(name));
  // The book has no filter bar, so a dimension in the address filters nothing.
  const filters = usePageFilters(undefined, NO_FILTERS);
  const sheet = useMetricSheetSearch();
  const error = area.error;
  if (error instanceof ApiError && error.status === 403)
    return <RefusalState error={error} />;
  if (error instanceof ApiError && error.status === 404) return <NotFound />;
  if (error !== null) return <ErrorState error={error} />;
  if (area.data === undefined || filters === undefined)
    return <Loading what="the area" />;
  const answer = area.data;
  const minutes = readingTime(answer.reading_minutes);
  return (
    <MetricSheetHost
      current={sheet.current}
      change={sheet.change}
      filters={guideFilters(filters)}
      parameter={null}
    >
      <Breadcrumbs
        trail={[{ label: "Metrics Book", link: { to: "/book" } }]}
        current={answer.label}
      />
      <header className="mb-(--density-gap)">
        {answer.line !== null && <p className="page-note">{answer.line}</p>}
        <p className="mt-2 max-w-(--measure) text-title">{answer.question}</p>
        <PeriodCaption {...answerRanges(answer.period)} />
        <p className="mt-2 text-meta text-ink-muted">
          {answer.owner !== null && `Steered by ${sentence(answer.owner)}. `}
          {answer.metric_count === 1
            ? "1 metric"
            : `${String(answer.metric_count)} metrics`}
          {/* No Budget tab exists in the web yet, so the count has no link. */}
          {answer.plan_metrics.length > 0 &&
            `, plus ${String(answer.plan_metrics.length)} plan ${answer.plan_metrics.length === 1 ? "metric" : "metrics"} on the Targets tab`}
          .{minutes !== null && ` ${minutes}`}
        </p>
        {answer.values_truncated && (
          <div className="mt-1">
            <TruncatedNote />
          </div>
        )}
      </header>
      <div className="flex flex-col gap-8">
        {answer.sum !== null && (
          <section aria-label="Where it sits in the sum" className="grid gap-3">
            <h2 className="section-title">Where it sits in the sum</h2>
            <SumRow sum={answer.sum} />
          </section>
        )}
        <Tiers area={answer} all={search.show === "all"} />
      </div>
    </MetricSheetHost>
  );
}
