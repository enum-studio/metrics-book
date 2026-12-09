import { KindLink } from "../shell/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { BookOpenText } from "lucide-react";
import {
  MetricSheetHost,
  useMetricSheetSearch,
} from "../pages/blocks/metric-sheet";
import {
  answerRanges,
  BookFigure,
  guideFilters,
  PeriodCaption,
  TruncatedNote,
} from "../pages/blocks/guide/value";
import { useTeamChoice } from "../pages/rail";
import { NO_FILTERS, usePageFilters } from "../pages/use-filters";
import { ErrorState, Loading } from "../shell/states";
import { bookQuery, readingTime } from "./data";
import { MetricLink } from "../catalog/metric/sheet-link";
import { sentence } from "../shell/text";
import { AreaCard, AreaGrid } from "./parts";

/**
 * The Metrics Book's front page, built into the core: the start guide, the
 * chosen team's areas, the other guides and the other areas. No reading
 * path, read marks or coverage: those belong to agents and maintainers.
 */
export default function BookOverview() {
  const { selected } = useTeamChoice();
  const book = useQuery(bookQuery(selected));
  // The book has no filter bar, so a dimension in the address filters nothing.
  const filters = usePageFilters(undefined, NO_FILTERS);
  const sheet = useMetricSheetSearch();
  if (book.error !== null) return <ErrorState error={book.error} />;
  if (book.data === undefined || filters === undefined)
    return <Loading what="the Metrics Book" />;
  const { guides, areas, team } = book.data;
  const [start, ...others] = guides;
  const mine =
    team === null
      ? []
      : team.areas.flatMap((name) => {
          const area = areas.find((each) => each.name === name);
          return area === undefined ? [] : [area];
        });
  const taken = new Set(mine.map((area) => area.name));
  const rest = areas.filter((area) => !taken.has(area.name));
  return (
    <MetricSheetHost
      current={sheet.current}
      change={sheet.change}
      filters={guideFilters(filters)}
      parameter={null}
    >
      <header className="mb-(--density-gap)">
        <h1 className="page-title">Metrics Book</h1>
        <p className="page-note">
          Guides that explain how the numbers fit together. Select any metric to
          read its entry beside the guide.
        </p>
        <div className="mt-1">
          <PeriodCaption {...answerRanges(book.data.period)} />
        </div>
        {book.data.values_truncated && (
          <div className="mt-1">
            <TruncatedNote />
          </div>
        )}
      </header>
      <div className="flex flex-col gap-8">
        {start !== undefined && (
          <article
            data-start-guide
            className="relative flex min-w-0 flex-col gap-1.5 rounded-card border border-border bg-surface p-5 hover:border-accent"
          >
            <span className="text-meta text-ink-muted">Start here</span>
            <h2 className="text-heading font-semibold">
              <KindLink
                kind="page"
                values={{ path: start.path }}
                className="after:absolute after:inset-0 hover:underline"
                render={(content) => (
                  <Link
                    to="/pages/$"
                    params={{ _splat: start.path }}
                    className="after:absolute after:inset-0 hover:underline"
                  >
                    {content}
                  </Link>
                )}
              >
                {start.title}
              </KindLink>
            </h2>
            <p className="max-w-(--measure) text-ink-secondary">
              {start.subtitle}
            </p>
            {start.headline !== null && (
              <p
                data-start-headline
                className="relative z-10 flex flex-wrap items-baseline gap-x-3 border-t border-border pt-2"
              >
                <MetricLink
                  dataset={start.headline.dataset}
                  metric={start.headline.metric}
                  title={start.headline.metric}
                  className="link min-w-0 truncate"
                >
                  {start.headline.label ?? sentence(start.headline.metric)}
                </MetricLink>
                <BookFigure figure={start.headline} size="line" />
              </p>
            )}
            {readingTime(start.reading_minutes) !== null && (
              <p className="text-meta text-ink-muted">
                {readingTime(start.reading_minutes)}
              </p>
            )}
          </article>
        )}
        {team !== null && mine.length > 0 && (
          <section aria-label={`For ${team.heading ?? team.role}`}>
            <h2 className="section-title mb-1">
              For {team.heading ?? team.role}
            </h2>
            <p className="mb-3 text-ink-secondary">
              The areas on your team's home. Change team in the sidebar.
            </p>
            <AreaGrid>
              {mine.map((area) => (
                <AreaCard key={area.name} area={area} />
              ))}
            </AreaGrid>
          </section>
        )}
        {others.length > 0 && (
          <section aria-label="Guides">
            <h2 className="section-title mb-2">Guides</h2>
            <ul className="divide-y divide-border rounded-card border border-border bg-surface">
              {others.map((guide) => (
                <li
                  key={guide.path}
                  className="relative flex items-center gap-3 p-3 hover:bg-state-hover"
                >
                  <BookOpenText
                    size={16}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className="shrink-0 text-ink-muted"
                  />
                  <span className="min-w-0 grow">
                    <KindLink
                      kind="page"
                      values={{ path: guide.path }}
                      className="font-medium after:absolute after:inset-0"
                      render={(content) => (
                        <Link
                          to="/pages/$"
                          params={{ _splat: guide.path }}
                          className="font-medium after:absolute after:inset-0"
                        >
                          {content}
                        </Link>
                      )}
                    >
                      {guide.title}
                    </KindLink>
                    <span className="block text-ink-secondary">
                      {guide.subtitle}
                    </span>
                  </span>
                  {readingTime(guide.reading_minutes) !== null && (
                    <span className="shrink-0 text-meta text-ink-muted">
                      {readingTime(guide.reading_minutes)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
        {rest.length > 0 && (
          <section aria-label={mine.length > 0 ? "Other areas" : "Areas"}>
            <h2 className="section-title mb-1">
              {mine.length > 0 ? "Other areas" : "Areas"}
            </h2>
            <p className="mb-3 max-w-(--measure) text-ink-secondary">
              One page per area of the catalog, kept current from the metrics
              themselves.
            </p>
            <AreaGrid>
              {rest.map((area) => (
                <AreaCard key={area.name} area={area} />
              ))}
            </AreaGrid>
          </section>
        )}
      </div>
    </MetricSheetHost>
  );
}
