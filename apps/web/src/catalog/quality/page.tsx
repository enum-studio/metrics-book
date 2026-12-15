import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { Page } from "../../admin/ui";
import { DataRow, DataTable } from "../../shell/data-table";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { ErrorState, Loading } from "../../shell/states";
import { sentence } from "../../shell/text";
import { QUALITY_WHO, qualitySearch, type QualityWho } from "../../url-state";
import { mergedWeeks, QualityChart, type QualityLine } from "./chart";
import { Bar, Card, ScoreRing, Who } from "./parts";
import {
  change,
  gain,
  KIND_WORDS,
  KINDS,
  points,
  qualityQuery,
  resourceLink,
  WHO_WORDS,
  type Gap,
  type ProjectQuality,
} from "./queries";
import { NoScore } from "./tab";

const route = getRouteApi("/shell/notree/settings/quality");

/** Every page's gaps in order; a resource a later page repeats keeps its first place. */
function uniqueGaps(pages: readonly { gaps: Gap[] }[]): Gap[] {
  const seen = new Set<string>();
  return pages
    .flatMap((page) => page.gaps)
    .filter((gap) => {
      const id = `${gap.resource.kind}:${gap.resource.key}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

/** The project's quality: its score, what moved it, and what to fix first. */
export default function Quality() {
  // The router keeps a value the address held even when validation drops it, so read it through the validator again.
  const { who, chart } = qualitySearch(route.useSearch());
  const quality = useInfiniteQuery(qualityQuery(who));
  const first = quality.data?.pages[0];
  return (
    <Page
      title="Quality"
      note="How well the project is documented, tested, owned and kept fresh, and what to fix first."
    >
      {quality.isPending ? (
        <Loading what="the quality score" />
      ) : quality.isError && first === undefined ? (
        <ErrorState
          error={quality.error}
          retry={() => {
            void quality.refetch();
          }}
        />
      ) : first === undefined ||
        first.project.score === null ||
        first.project.band === null ? (
        <NoScore />
      ) : (
        <Project
          first={first}
          score={first.project.score}
          band={first.project.band}
          gaps={uniqueGaps(quality.data?.pages ?? [])}
          more={quality.hasNextPage}
          loadingMore={quality.isFetchingNextPage}
          moreFailed={quality.isFetchNextPageError}
          showMore={() => {
            void quality.fetchNextPage();
          }}
          who={who}
          byType={chart === "types"}
        />
      )}
    </Page>
  );
}

function Project({
  first,
  score,
  band,
  gaps,
  more,
  loadingMore,
  moreFailed,
  showMore,
  who,
  byType,
}: {
  first: ProjectQuality;
  score: number;
  band: NonNullable<ProjectQuality["project"]["band"]>;
  gaps: Gap[];
  more: boolean;
  loadingMore: boolean;
  moreFailed: boolean;
  showMore: () => void;
  who: QualityWho | undefined;
  byType: boolean;
}) {
  const { project, types } = first;
  const lines = useMemo<QualityLine[]>(
    () =>
      byType
        ? KINDS.map((kind) => ({
            key: kind,
            name: KIND_WORDS[kind].many,
            history: types[kind].history,
            pick: (week) => week.score,
          }))
        : [
            {
              key: "score",
              name: "Project",
              history: project.history,
              pick: (week) => week.score,
            },
            {
              key: "documentation",
              name: "Documentation",
              history: project.history,
              pick: (week) => week.documentation_score,
            },
          ],
    [byType, project.history, types],
  );
  const merged = useMemo(() => mergedWeeks(project.history), [project.history]);
  const moved = change(project.history);
  const areas = [...first.areas].sort(
    (a, b) => a.score - b.score || a.area.localeCompare(b.area),
  );
  return (
    <div className="flex min-w-0 flex-col gap-4" data-quality-page>
      <section
        aria-label="Project score"
        className="panel grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]"
      >
        <div className="flex items-center gap-4">
          <ScoreRing score={score} band={band} />
          <div className="min-w-0 space-y-1">
            <h2 className="section-title">Project score</h2>
            {moved !== null && <p className="text-ink-secondary">{moved}</p>}
            {project.documentation_score !== null && (
              <p className="text-ink-secondary">
                Documentation scores{" "}
                <strong className="text-ink tabular-nums">
                  {points(project.documentation_score)}
                </strong>
                .
              </p>
            )}
          </div>
        </div>
        <ul
          aria-label="Score by type"
          className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5"
        >
          {KINDS.map((kind) => {
            const type = types[kind];
            return (
              <li key={kind} className="flex min-w-0 flex-col gap-0.5">
                <span className="text-meta text-ink-muted">
                  {KIND_WORDS[kind].many}
                </span>
                <strong className="text-heading tabular-nums">
                  {type.score === null ? "None yet" : points(type.score)}
                </strong>
                <span className="text-meta text-ink-secondary">
                  {String(type.poor)} poor of {String(type.count)}
                </span>
              </li>
            );
          })}
        </ul>
      </section>
      <Card
        title="Over time"
        note="Weekly, the last 13 weeks"
        action={
          <nav aria-label="Lines" className="mb-segmented">
            <Link
              from="/settings/quality"
              to="/settings/quality"
              search={(previous) => ({ ...previous, chart: undefined })}
              resetScroll={false}
              activeOptions={{ explicitUndefined: true }}
              aria-current={byType ? undefined : "page"}
            >
              Project
            </Link>
            <Link
              from="/settings/quality"
              to="/settings/quality"
              search={(previous) => ({ ...previous, chart: "types" })}
              resetScroll={false}
              activeOptions={{ explicitUndefined: true }}
              aria-current={byType ? "page" : undefined}
            >
              By type
            </Link>
          </nav>
        }
      >
        <QualityChart
          lines={lines}
          merged={merged}
          label={
            byType
              ? "Score by resource type, by week"
              : "Project score and documentation score, by week"
          }
        />
      </Card>
      <Card
        title="Fix first"
        note="What each fix adds to the project score"
        action={
          <nav aria-label="Who fixes it" className="mb-segmented">
            {[undefined, ...QUALITY_WHO].map((each) => (
              <Link
                key={each ?? "all"}
                from="/settings/quality"
                to="/settings/quality"
                search={(previous) => ({ ...previous, who: each })}
                resetScroll={false}
                activeOptions={{ explicitUndefined: true }}
                aria-current={who === each ? "page" : undefined}
                title={each === undefined ? undefined : WHO_WORDS[each].how}
              >
                {each === undefined ? "All" : WHO_WORDS[each].name}
              </Link>
            ))}
          </nav>
        }
      >
        {gaps.length === 0 ? (
          <p className="text-ink-secondary">
            {who === undefined
              ? "Nothing is missing. Every check passes."
              : `Nothing is missing that is fixed ${WHO_WORDS[who].name.toLowerCase()}.`}
          </p>
        ) : (
          <DataTable
            label="Fix first"
            head={["Resource", "Missing", "Who fixes it", "Adds"]}
          >
            {gaps.map((gap) => (
              <DataRow
                key={`${gap.resource.kind}:${gap.resource.key}`}
                linked
                cells={[
                  <span key="resource" className="flex flex-col gap-0.5">
                    <Link
                      {...resourceLink(gap.resource.kind, gap.resource.key)}
                      className={`link ${LINK_CARD_TARGET}`}
                    >
                      {gap.resource.label}
                    </Link>
                    <span className="text-meta text-ink-muted">
                      {KIND_WORDS[gap.resource.kind].one}, score{" "}
                      {String(gap.score)}
                    </span>
                  </span>,
                  <ul key="missing" className="flex flex-col gap-0.5">
                    {gap.checks.map((check) => (
                      <li key={`${check.dimension}:${check.check}`}>
                        {check.check}{" "}
                        <span className="text-meta text-ink-muted tabular-nums">
                          {points(check.missing_points)} points
                        </span>
                        {check.file !== null && (
                          <code className="block break-all text-meta text-ink-muted">
                            {check.file}
                          </code>
                        )}
                      </li>
                    ))}
                  </ul>,
                  <span key="who" className="flex flex-wrap gap-1">
                    {[...new Set(gap.checks.map((check) => check.who))].map(
                      (each) => (
                        <Who key={each} who={each} />
                      ),
                    )}
                  </span>,
                  <strong
                    key="adds"
                    className="tabular-nums"
                    title="Points this adds to the project score"
                  >
                    {gain(gap.gain)}
                  </strong>,
                ]}
              />
            ))}
          </DataTable>
        )}
        {moreFailed && (
          <p role="alert" className="text-worse">
            The next gaps did not load. Try again.
          </p>
        )}
        {more && (
          <button
            type="button"
            className="mb-button"
            disabled={loadingMore}
            onClick={showMore}
          >
            {loadingMore ? "Loading more" : "Show more"}
          </button>
        )}
      </Card>
      <Card title="Metrics by area" note="Lowest first">
        {areas.length === 0 ? (
          <p className="text-ink-secondary">No metric names an area yet.</p>
        ) : (
          <DataTable
            label="Metrics by area"
            head={["Area", "Metrics", "Score"]}
          >
            {areas.map((area) => (
              <DataRow
                key={area.area}
                linked
                cells={[
                  <Link
                    key="area"
                    to="/catalog"
                    search={{ area: area.area }}
                    className={`link ${LINK_CARD_TARGET}`}
                  >
                    {sentence(area.area)}
                  </Link>,
                  `${String(area.count)} ${area.count === 1 ? "metric" : "metrics"}${area.poor > 0 ? `, ${String(area.poor)} poor` : ""}`,
                  <span
                    key="score"
                    className="grid grid-cols-[minmax(4rem,8rem)_auto] items-center gap-3"
                  >
                    <Bar value={area.score} max={100} />
                    <span className="tabular-nums">{String(area.score)}</span>
                  </span>,
                ]}
              />
            ))}
          </DataTable>
        )}
      </Card>
    </div>
  );
}
