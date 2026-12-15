import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { DataGroup, DataRow, DataTable } from "../../shell/data-table";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { sentence } from "../../shell/text";
import { checkName } from "./check-names";
import { mergedWeeks, QualityChart, type QualityLine } from "./chart";
import { Bar, Card, ScoreRing, Who } from "./parts";
import {
  change,
  gain,
  KIND_WORDS,
  missingPoints,
  ordinal,
  points,
  resourceQualityQuery,
  type Check,
  type QualityKind,
  type ResourceQuality,
} from "./queries";

/** Before the first runner job, or for a resource the reader cannot see: the api has no score. */
export function NoScore() {
  return (
    <EmptyState title="No score yet">
      The score is computed after the next pipeline run. To score your working
      tree now, run{" "}
      <code className="whitespace-nowrap">mb quality --local</code>.
    </EmptyState>
  );
}

/** A resource's Quality tab: its score, what it is made of, and what is missing. */
export function QualityTab({
  kind,
  resourceKey,
}: {
  kind: QualityKind;
  resourceKey: string;
}) {
  const quality = useQuery(resourceQualityQuery(kind, resourceKey));
  if (quality.isPending) return <Loading what="the quality score" />;
  if (quality.isError)
    return (
      <ErrorState
        error={quality.error}
        retry={() => {
          void quality.refetch();
        }}
      />
    );
  if (quality.data === null)
    return (
      <div className="mt-6" data-quality-tab-empty>
        <NoScore />
      </div>
    );
  return <Score quality={quality.data} />;
}

function CheckTitle({ check }: { check: Check }) {
  return (
    <span className="flex flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>{checkName(check.check)}</span>
        <code className="text-meta text-ink-muted">{check.check}</code>
        {check.required && <span className="badge">Required</span>}
        {check.origin === "project" && (
          <span
            className="text-meta text-ink-muted"
            title={check.origin}
            data-origin
          >
            Added by this project
          </span>
        )}
      </span>
      {check.detail !== null && (
        <span className="text-meta text-ink-muted">{check.detail}</span>
      )}
    </span>
  );
}

/** The file a check lives in, or nothing: DataRow hides a card row with no value. */
const fileCell = (file: string | null) =>
  file === null ? null : <code className="break-all text-meta">{file}</code>;

function Score({ quality }: { quality: ResourceQuality }) {
  const kind = KIND_WORDS[quality.resource.kind];
  const missing = quality.checks
    .filter((check) => missingPoints(check) > 0)
    .sort((a, b) => missingPoints(b) - missingPoints(a));
  const lines = useMemo<QualityLine[]>(
    () => [
      {
        key: "score",
        name: "Score",
        history: quality.history,
        pick: (week) => week.score,
      },
      {
        key: "documentation",
        name: "Documentation",
        history: quality.history,
        pick: (week) => week.documentation_score,
      },
    ],
    [quality.history],
  );
  const merged = useMemo(() => mergedWeeks(quality.history), [quality.history]);
  const moved = change(quality.history);
  return (
    <div className="mt-6 flex min-w-0 flex-col gap-4" data-quality-tab>
      <section
        aria-label="Quality score"
        className="panel grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
      >
        <div className="flex items-center gap-4">
          <ScoreRing score={quality.score} band={quality.band} />
          <div className="min-w-0 space-y-1">
            <h2 className="section-title">Quality score</h2>
            <p className="text-ink-secondary">
              {moved !== null && <>{moved} </>}
              Ranks {ordinal(quality.rank)} of {String(quality.of)}{" "}
              {kind.many.toLowerCase()}.
            </p>
            {missing.length > 0 && quality.gain > 0 && (
              <p className="text-ink-secondary">
                Fixing everything missing adds{" "}
                <strong className="text-ink tabular-nums">
                  {gain(quality.gain)}
                </strong>{" "}
                to the project score.
              </p>
            )}
          </div>
        </div>
        <ul aria-label="Dimensions" className="flex flex-col gap-2">
          {quality.dimensions.map((dimension) => (
            <li
              key={dimension.name}
              className="grid grid-cols-[7rem_minmax(0,1fr)_4rem] items-center gap-3"
            >
              <span>{sentence(dimension.name)}</span>
              <Bar value={dimension.points} max={dimension.max} />
              <span className="text-right text-meta text-ink-secondary tabular-nums">
                {points(dimension.points)} / {String(dimension.max)}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <Card title="Over time" note="Weekly, the last 13 weeks">
        <QualityChart
          lines={lines}
          merged={merged}
          label={`${quality.resource.label}: score and documentation score by week`}
        />
      </Card>
      {missing.length > 0 && (
        <Card
          title={
            <>
              Missing <span className="tab-count">{missing.length}</span>
            </>
          }
          note="Most points first"
        >
          <DataTable
            label="Missing"
            head={["Check", "Who fixes it", "File", "Points"]}
          >
            {missing.map((check) => (
              <DataRow
                key={`${check.dimension}:${check.check}`}
                cells={[
                  <span key="check" className="flex flex-col gap-0.5">
                    <CheckTitle check={check} />
                    <span className="text-meta text-ink-muted">
                      {sentence(check.dimension)}
                    </span>
                  </span>,
                  <Who key="who" who={check.who} />,
                  fileCell(check.file),
                  <span key="points" className="tabular-nums">
                    +{points(missingPoints(check))}
                  </span>,
                ]}
              />
            ))}
          </DataTable>
        </Card>
      )}
      <Card title="Every check" note="By dimension">
        <DataTable
          label="Every check"
          grouped
          head={["Check", "Who fixes it", "File", "Points"]}
        >
          {quality.dimensions.map((dimension) => (
            <DataGroup
              key={dimension.name}
              label={`${sentence(dimension.name)}, ${String(dimension.max)} points`}
            >
              {quality.checks
                .filter((check) => check.dimension === dimension.name)
                .map((check) => (
                  <DataRow
                    key={check.check}
                    cells={[
                      <CheckTitle key="check" check={check} />,
                      <Who key="who" who={check.who} />,
                      fileCell(check.file),
                      <span key="points" className="tabular-nums">
                        {points(check.points * check.earned)} /{" "}
                        {points(check.points)}
                      </span>,
                    ]}
                  />
                ))}
            </DataGroup>
          ))}
        </DataTable>
      </Card>
    </div>
  );
}
