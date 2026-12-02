import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { MetricLink } from "../catalog/metric/sheet-link";
import { BookFigure } from "../pages/blocks/guide/value";
import { sentence } from "../shell/text";
import type { BookArea } from "./area-api";
import { readingTime } from "./data";

const CARD =
  "relative flex min-w-0 flex-col gap-1.5 rounded-card border border-border bg-surface p-4 hover:border-accent";

/** One area: its label, line and question, how much is in it, and the metrics that matter most with their values. */
export function AreaCard({ area }: { area: BookArea }) {
  const minutes = readingTime(area.reading_minutes);
  return (
    <article data-area-card={area.name} className={CARD}>
      {area.line !== null && (
        <span className="text-meta text-ink-muted">{area.line}</span>
      )}
      <h3 className="text-heading font-semibold">
        <Link
          to="/book/areas/$area"
          params={{ area: area.name }}
          className="after:absolute after:inset-0 hover:underline"
        >
          {area.label}
        </Link>
      </h3>
      <p className="text-ink-secondary">{area.question}</p>
      {area.headline.length > 0 && (
        <ul
          aria-label="Headline metrics"
          className="mt-1 grid gap-1 border-t border-border pt-2 text-ink"
        >
          {area.headline.map((metric) => (
            <li
              key={`${metric.dataset}.${metric.metric}`}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3"
            >
              <MetricLink
                dataset={metric.dataset}
                metric={metric.metric}
                title={metric.metric}
                className="link relative z-10 min-w-0 truncate"
              >
                {metric.label ?? sentence(metric.metric)}
              </MetricLink>
              <BookFigure figure={metric} size="line" />
            </li>
          ))}
        </ul>
      )}
      <p className="mt-auto pt-2 text-meta text-ink-muted">
        {area.metric_count === 1
          ? "1 metric"
          : `${String(area.metric_count)} metrics`}
        {minutes !== null && ` · ${minutes}`}
      </p>
    </article>
  );
}

export function AreaGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-3">
      {children}
    </div>
  );
}
