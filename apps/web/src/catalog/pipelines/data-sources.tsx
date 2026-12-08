import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Database } from "lucide-react";
import { ApiError } from "../../api/client";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { LINK_CARD_TARGET, LinkCard } from "../../shell/link-card";
import { readable } from "../../shell/text";
import { ExecutionTime } from "./execution";
import { sourcesQuery, type Sources } from "./queries";
import { SourceScheduleSummary, TodaysRefreshes } from "./source-schedules";
import {
  count,
  FailedPill,
  loadFailed,
  loadFailure,
  StatusPill,
} from "./status";
import "./pipelines.css";

type Source = Sources["sources"][number];

export default function DataSources() {
  const sources = useQuery(sourcesQuery);
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Data sources</h1>
      <p className="page-note">
        What dlt loads into the warehouse: each pipeline, the resources it reads
        and the raw tables it fills, and when it refreshes next.
      </p>
      <div className="mt-4">
        {sources.isPending && <Loading what="data sources" />}
        {sources.isError &&
          (sources.error instanceof ApiError && sources.error.status === 403 ? (
            <RefusalState error={sources.error} />
          ) : (
            <ErrorState
              error={sources.error}
              retry={() => void sources.refetch()}
            />
          ))}
        {sources.isSuccess &&
          (sources.data.sources.length ? (
            <SourcesOverview
              sources={sources.data.sources}
              truncated={sources.data.truncated}
            />
          ) : (
            <EmptyState title="No data sources">
              Visible dlt pipelines appear here after the project publishes its
              catalog.
            </EmptyState>
          ))}
      </div>
    </>
  );
}

function SourcesOverview({
  sources,
  truncated,
}: {
  sources: Source[];
  truncated: boolean;
}) {
  const failed = sources.filter(loadFailed);
  const resources = sources.reduce(
    (total, source) => total + source.resources.length,
    0,
  );
  const tables = sources.reduce(
    (total, source) => total + tableCount(source),
    0,
  );
  return (
    <div className="space-y-6">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-meta text-ink-secondary">
        <span>
          {count(sources.length, "pipeline")} · {count(resources, "resource")} ·{" "}
          {count(tables, "raw table")}
        </span>
        {failed.length > 0 && (
          <FailedPill>{`${String(failed.length)} last load failed`}</FailedPill>
        )}
      </p>
      {failed.length > 0 && (
        <section
          aria-labelledby="needs-attention"
          className="pipeline-attention rounded-card border px-4 py-3 sm:px-5"
        >
          <h2 id="needs-attention" className="section-title">
            Needs attention <span className="tab-count">{failed.length}</span>
          </h2>
          <ul className="mt-2 divide-y divide-border">
            {failed.map((source) => (
              <li
                key={source.id}
                className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2.5"
              >
                <span className="min-w-0 flex-1">
                  <Link
                    to="/catalog/data-sources/$source"
                    params={{ source: source.id }}
                    search={{ tab: "history", only: "failed" }}
                    className="link wrap-anywhere font-medium pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
                  >
                    {source.label ?? readable(source.name)}
                  </Link>
                  <span className="block text-ink-secondary">
                    {loadFailure(source)}
                  </span>
                </span>
                <FailedPill>Last load failed</FailedPill>
              </li>
            ))}
          </ul>
        </section>
      )}
      {sources.some(
        ({ refresh_schedules }) => refresh_schedules !== undefined,
      ) && <TodaysRefreshes sources={sources} />}
      <section aria-labelledby="all-pipelines">
        <h2 id="all-pipelines" className="section-title mb-2">
          Pipelines <span className="tab-count">{sources.length}</span>
        </h2>
        <div className="pipeline-cards">
          {sources.map((source) => (
            <SourceCard key={source.id} source={source} />
          ))}
        </div>
        {truncated && (
          <p className="mt-3 text-ink-muted">
            Some visible sources or tables are omitted.
          </p>
        )}
      </section>
    </div>
  );
}

const tableCount = (source: Source) =>
  source.resources.reduce(
    (total, resource) => total + resource.tables.length,
    0,
  );

function SourceCard({ source }: { source: Source }) {
  const latestRun = source.recent_runs?.[0];
  return (
    <LinkCard
      as="article"
      className="grid min-w-0 content-start gap-2 rounded-card border border-border px-4 py-3 hover:border-strong"
    >
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <Database
          size={16}
          aria-hidden="true"
          className="shrink-0 text-accent"
        />
        <h3
          className="me-auto min-w-0 font-semibold wrap-anywhere"
          title={source.name}
        >
          <Link
            to="/catalog/data-sources/$source"
            params={{ source: source.id }}
            className={`row-link ${LINK_CARD_TARGET}`}
          >
            {source.label ?? readable(source.name)}
          </Link>
        </h3>
        {source.history_visible && (
          <StatusPill status={source.execution?.latest_status} />
        )}
      </header>
      {source.description && (
        <p className="wrap-anywhere text-ink-secondary">{source.description}</p>
      )}
      <dl className="pipeline-facts text-meta">
        <div>
          <dt>Reads</dt>
          <dd>
            {count(source.resources.length, "resource")} into{" "}
            {count(tableCount(source), "raw table")}
          </dd>
        </div>
        <div>
          <dt>Refreshes</dt>
          <dd>
            {source.refresh_schedules !== undefined ? (
              <SourceScheduleSummary schedules={source.refresh_schedules} />
            ) : (
              (source.schedule ?? "No schedule published")
            )}
          </dd>
        </div>
        {source.history_visible ? (
          <>
            <div>
              <dt>Latest load</dt>
              <dd>
                {latestRun ? (
                  <ExecutionTime value={latestRun.started_at} />
                ) : source.execution?.latest_status ? (
                  "Time not recorded"
                ) : (
                  "No loads recorded"
                )}
              </dd>
            </div>
            <div>
              <dt>Last good load</dt>
              <dd>
                {source.execution?.last_success_at ? (
                  <ExecutionTime value={source.execution.last_success_at} />
                ) : (
                  "None recorded"
                )}
              </dd>
            </div>
          </>
        ) : (
          <div>
            <dt>Loads</dt>
            <dd>Unavailable with your access</dd>
          </div>
        )}
      </dl>
    </LinkCard>
  );
}
