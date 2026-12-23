import { ResourceMeta } from "../../shell/resource-meta";
import { useRecordVisit } from "../../home/record-visit";
import { useQuery } from "@tanstack/react-query";
import { Link, getRouteApi } from "@tanstack/react-router";
import { ArrowRight, ChevronDown, CircleX } from "lucide-react";
import { ApiError } from "../../api/client";
import { DataRow, DataTable } from "../../shell/data-table";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { Breadcrumbs } from "../../shell/page";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { readable } from "../../shell/text";
import {
  DATA_SOURCE_VIEWS,
  DATA_SOURCE_VIEW_LABELS,
  type DataSourceView,
} from "../../url-state";
import { dataSourceView, usePipelineAnchor } from "./anchors";
import { ExecutionTime } from "./execution";
import { lineageQuery, sourcesQuery, type Sources } from "./queries";
import { readerZone } from "./period";
import { ResourceInventory } from "./source-resources";
import { sourceState } from "./source-state";
import {
  nextRun,
  PlannedTime,
  scheduleCadence,
  SourceSchedules,
  useScheduleClock,
} from "./source-schedules";
import {
  count,
  failedSteps,
  loadFailed,
  loadFailure,
  Stat,
  StatusPill,
} from "./status";
import "./pipelines.css";

const route = getRouteApi("/shell/tree/catalog/data-sources/$source");
const sourceCrumb = {
  label: "Data sources",
  link: { to: "/catalog/data-sources" },
} as const;
type Source = Sources["sources"][number];
type Run = NonNullable<Source["recent_runs"]>[number];

export default function SourceDetail() {
  const { source: id } = route.useParams();
  const { tab, view, only } = route.useSearch();
  const currentView = dataSourceView(tab ?? view, usePipelineAnchor());
  const sources = useQuery(sourcesQuery);
  const source = sources.data?.sources.find((item) => item.id === id);
  // No other screen lists a source that never loaded, so none can keep it.
  const listed = source !== undefined && !holdsNothing(source);
  useRecordVisit("source", listed ? source.name : undefined, sources.isSuccess);
  return (
    <>
      <Breadcrumbs trail={[sourceCrumb]} />
      <h1 className="page-title wrap-anywhere">
        {source ? (source.label ?? readable(source.name)) : "Data source"}
      </h1>
      {listed && (
        <ResourceMeta
          kind="source"
          target={source.name}
          label={source.label ?? readable(source.name)}
        />
      )}
      {sources.isPending && <Loading what="data source" />}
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
        (source ? (
          <SourceContent
            source={source}
            view={currentView}
            failedOnly={only === "failed"}
          />
        ) : (
          <EmptyState title="Source unavailable">
            This source has no visible entry in the published catalog.
          </EmptyState>
        ))}
    </>
  );
}

function SourceContent({
  source,
  view,
  failedOnly,
}: {
  source: Source;
  view: DataSourceView;
  failedOnly: boolean;
}) {
  const apart = standsApart(source, useScheduleClock());
  return (
    <>
      {source.description && (
        <p className="page-note wrap-anywhere">{source.description}</p>
      )}
      <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink-secondary">
        {apart ? (
          <span>{apart.words}</span>
        ) : (
          source.history_visible && (
            <StatusPill status={source.execution?.latest_status} />
          )
        )}
        {/* Left out where this reader may not be told an address. */}
        {source.owner !== undefined && (
          <span>Code owner {source.owner ?? "unassigned"}</span>
        )}
      </p>
      <nav aria-label="Source views" className="tabs mt-3">
        {DATA_SOURCE_VIEWS.map((tab) => (
          <Link
            key={tab}
            className="tab"
            to="/catalog/data-sources/$source"
            params={{ source: source.id }}
            search={tab === "overview" ? {} : { tab }}
            activeOptions={{
              exact: true,
              explicitUndefined: true,
              includeHash: true,
            }}
            aria-current={view === tab ? "page" : undefined}
          >
            {DATA_SOURCE_VIEW_LABELS[tab]}
            {tab === "resources" && (
              <span className="tab-count">{source.resources.length}</span>
            )}
          </Link>
        ))}
      </nav>
      <section
        aria-label={DATA_SOURCE_VIEW_LABELS[view]}
        className="mt-5 space-y-6"
      >
        {view === "overview" && <SourceOverview source={source} />}
        {view === "resources" &&
          (source.resources.length ? (
            <ResourceInventory source={source} />
          ) : (
            <p className="page-note">
              {apart?.kind === "never"
                ? "Not loaded yet, so it has no tables."
                : "No resources are visible in the published catalog."}
            </p>
          ))}
        {view === "history" && (
          <LoadHistory source={source} failedOnly={failedOnly} />
        )}
      </section>
    </>
  );
}

/** Whether the source has never loaded, so it has no table and no lineage. */
const holdsNothing = (source: Source) =>
  source.freshness?.state === "never" && source.resources.length === 0;

/** The state of a source whose latest load says nothing of its data: one that
 * never loaded, a one-time copy, or one whose loads read nothing. */
function standsApart(source: Source, now: number) {
  const state = sourceState(source, now, readerZone());
  if (!["never", "copy", "quiet"].includes(state.kind)) return null;
  const { kind, words, note } = state;
  return {
    kind,
    words: note ? `${words}${kind === "copy" ? "," : ""} ${note}` : words,
  };
}

function SourceOverview({ source }: { source: Source }) {
  const execution = source.execution;
  const latestRun = source.recent_runs?.[0];
  const schedules = source.refresh_schedules;
  const now = useScheduleClock();
  const next = schedules ? nextRun(schedules, now) : undefined;
  const apart = standsApart(source, now);
  const copy = apart?.kind === "copy";
  return (
    <>
      {loadFailed(source) && (
        <div role="note" className="pipeline-notice">
          <CircleX size={16} aria-hidden="true" />
          <p>
            <strong>The latest load failed.</strong> {loadFailure(source)}{" "}
            <Link
              to="/catalog/data-sources/$source"
              params={{ source: source.id }}
              search={{ tab: "history", only: "failed" }}
              className="link"
            >
              What happened and what to do
            </Link>
          </p>
        </div>
      )}
      {/* The nightly loads of a copy say nothing of its data; its history keeps them. */}
      {!copy && (
        <dl className="kpi-tiles pipeline-stats">
          <Stat label="Latest load">
            {source.history_visible ? (
              <>
                {apart?.kind === "never" ? (
                  <strong className="font-medium">
                    {latestRun ? "Brought no rows" : "None yet"}
                  </strong>
                ) : (
                  <StatusPill status={execution?.latest_status} />
                )}
                {latestRun && (
                  <span className="text-meta text-ink-muted">
                    <ExecutionTime value={latestRun.started_at} />
                  </span>
                )}
              </>
            ) : (
              "Unavailable"
            )}
          </Stat>
          <Stat label="Last good load">
            <strong className="font-medium">
              {apart?.kind === "never" ? (
                "None yet"
              ) : execution?.last_success_at ? (
                <ExecutionTime value={execution.last_success_at} />
              ) : source.history_visible ? (
                "None recorded"
              ) : (
                "Unavailable"
              )}
            </strong>
          </Stat>
          <Stat label="Next run">
            <strong className="font-medium">
              {next ? (
                <PlannedTime value={next} />
              ) : schedules === undefined ? (
                (source.schedule ?? "No schedule published")
              ) : (
                "None planned"
              )}
            </strong>
            {schedules !== undefined && schedules.length > 0 && (
              <span className="text-meta text-ink-muted">
                {scheduleCadence(schedules)}
              </span>
            )}
          </Stat>
          <Stat label="Rows in the latest load">
            <strong className="font-medium tabular-nums">
              {latestRun?.loaded_rows != null
                ? latestRun.loaded_rows.toLocaleString("en-GB")
                : source.history_visible
                  ? "Not recorded"
                  : "Unavailable"}
            </strong>
            {latestRun && (
              <span className="text-meta text-ink-muted">
                across {count(latestRun.resource_count, "resource")}
              </span>
            )}
          </Stat>
        </dl>
      )}
      {schedules !== undefined && !copy && (
        <SourceSchedules schedules={schedules} />
      )}
      {source.resources.length > 0 && (
        <section aria-labelledby="source-resources">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="source-resources" className="section-title">
              Resources
            </h2>
            <Link
              to="/catalog/data-sources/$source"
              params={{ source: source.id }}
              search={{ tab: "resources" }}
              className="link text-meta"
            >
              Raw tables
            </Link>
          </div>
          <DataTable
            label="Resource activity"
            head={[
              "Resource",
              "Latest load",
              "Rows in it",
              "Last received rows",
            ]}
          >
            {source.resources.map((resource) => {
              const load = source.resource_loads?.find(
                (entry) => entry.resource === resource.name,
              );
              return (
                <DataRow
                  key={resource.id}
                  linked
                  cells={[
                    <span className="grid min-w-0">
                      <Link
                        className={`link wrap-anywhere ${LINK_CARD_TARGET}`}
                        to="/catalog/data-sources/$source"
                        params={{ source: source.id }}
                        search={{ tab: "resources" }}
                        hash={`pipeline-${resource.id}`}
                        title={resource.name}
                      >
                        {resource.label ?? readable(resource.name)}
                      </Link>
                      <span className="text-meta text-ink-muted">
                        {count(resource.tables.length, "raw table")}
                      </span>
                    </span>,
                    source.history_visible ? (
                      <StatusPill
                        status={load?.status}
                        empty="No load recorded"
                      />
                    ) : (
                      "Unavailable"
                    ),
                    load?.rows != null
                      ? load.rows.toLocaleString("en-GB")
                      : null,
                    load?.last_received_at ? (
                      <ExecutionTime value={load.last_received_at} />
                    ) : null,
                  ]}
                />
              );
            })}
          </DataTable>
        </section>
      )}
      {/* A source without a table feeds nothing, and has no lineage to open. */}
      {!holdsNothing(source) && <Feeds source={source} />}
    </>
  );
}

const FEED_KINDS = new Set(["dbt_model", "model", "dataset"]);

/** The models and datasets downstream of the pipeline, nearest first. */
function Feeds({ source }: { source: Source }) {
  const lineage = useQuery(lineageQuery(source.id, "table"));
  const feeds = (lineage.data?.nodes ?? [])
    .flatMap((node) => (node.kind === "node" ? [node] : []))
    .filter((node) => FEED_KINDS.has(node.node_kind))
    .sort((left, right) => left.depth - right.depth)
    .slice(0, 12);
  return (
    <section aria-labelledby="source-feeds">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="source-feeds" className="section-title">
          What it feeds
        </h2>
        <Link
          to="/catalog/lineage/$node"
          params={{ node: source.id }}
          className="link text-meta"
        >
          Source lineage
        </Link>
      </div>
      {lineage.isPending && lineage.fetchStatus !== "idle" && (
        <Loading what="what it feeds" />
      )}
      {lineage.isError && (
        <p className="text-meta text-ink-muted">
          What this pipeline feeds is unavailable right now. Source lineage
          shows it.
        </p>
      )}
      {lineage.isSuccess &&
        (feeds.length ? (
          <ol className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            {feeds.map((node, index) => (
              <li key={node.id} className="flex min-w-0 items-center gap-2">
                {index > 0 && (
                  <ArrowRight
                    size={13}
                    aria-hidden="true"
                    className="shrink-0 text-ink-muted"
                  />
                )}
                {node.node_kind === "dataset" ? (
                  <Link
                    to="/catalog/datasets/$name"
                    params={{ name: node.name }}
                    title={node.name}
                    className="badge"
                  >
                    {node.label ?? readable(node.name)} dataset
                  </Link>
                ) : (
                  <Link
                    to="/catalog/lineage/$node"
                    params={{ node: node.id }}
                    title={node.name}
                    className="link wrap-anywhere"
                  >
                    {node.label ?? readable(node.name)}
                  </Link>
                )}
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-meta text-ink-muted">
            No visible model reads this pipeline's raw tables yet.
          </p>
        ))}
    </section>
  );
}

function LoadHistory({
  source,
  failedOnly,
}: {
  source: Source;
  failedOnly: boolean;
}) {
  const all = source.recent_runs ?? [];
  const runs = failedOnly ? all.filter((run) => run.status === "failed") : all;
  if (!source.history_visible)
    return (
      <p className="page-note">
        Load history is unavailable with your current access.
      </p>
    );
  return (
    <>
      <nav aria-label="Which runs" className="mb-segmented">
        {(["all", "failed"] as const).map((which) => (
          <Link
            key={which}
            to="/catalog/data-sources/$source"
            params={{ source: source.id }}
            search={
              which === "failed"
                ? { tab: "history", only: "failed" }
                : { tab: "history" }
            }
            aria-current={
              (which === "failed") === failedOnly ? "page" : undefined
            }
          >
            {which === "failed" ? "Failed only" : "All runs"}
          </Link>
        ))}
      </nav>
      {runs.length ? (
        <ol
          aria-label="Recent source loads"
          className="divide-y divide-border rounded-card border border-border"
        >
          {runs.map((run) => (
            <li key={run.run_id}>
              {run.status === "failed" ? (
                <FailedRun run={run} />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3">
                  <RunSummary run={run} />
                  <StatusPill status={run.status} />
                </div>
              )}
            </li>
          ))}
        </ol>
      ) : (
        <p className="page-note">
          {failedOnly && all.length
            ? `No failed run among the last ${count(all.length, "load")}.`
            : "No pipeline loads have been recorded."}
        </p>
      )}
    </>
  );
}

function RunSummary({ run }: { run: Run }) {
  return (
    <span className="grid min-w-0">
      <strong className="font-medium">
        <ExecutionTime value={run.started_at} />
      </strong>
      <span className="flex flex-wrap gap-x-3 text-meta text-ink-secondary">
        {run.loaded_rows !== null && (
          <span>{count(run.loaded_rows, "row")}</span>
        )}
        {run.duration_ms !== null && (
          <span>{loadDuration(run.duration_ms)}</span>
        )}
        <span>
          {run.resource_count} resource{" "}
          {run.resource_count === 1 ? "step" : "steps"}
        </span>
      </span>
    </span>
  );
}

function FailedRun({ run }: { run: Run }) {
  const steps = failedSteps(run);
  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 marker:hidden hover:bg-state-hover [&::-webkit-details-marker]:hidden">
        <RunSummary run={run} />
        <span className="flex items-center gap-2">
          <StatusPill status="failed" />
          <ChevronDown
            size={14}
            aria-hidden="true"
            className="text-ink-muted group-open:rotate-180"
          />
        </span>
      </summary>
      <div className="space-y-3 px-4 pb-4">
        <p className="max-w-(--measure)">
          <strong>What happened.</strong>{" "}
          {steps.length
            ? `The load stopped in ${steps.join(", ")}. `
            : "The load failed before any resource step was recorded. "}
          The catalog keeps which steps failed, not the error itself; the run's
          log in Operations has it.
        </p>
        <p className="max-w-(--measure)">
          <strong>What to do.</strong> Fix the cause, then the next scheduled
          run loads again. If the source refused a credential, a person sets a
          new one with <code>mb secrets set &lt;NAME&gt;</code>, using the name
          this pipeline has in <code>secrets.yml</code>. The value never appears
          here.
        </p>
        {run.steps.length > 0 && (
          <DataTable
            label="Resource steps"
            head={["Resource", "Status", "Rows"]}
          >
            {run.steps.map((step, index) => (
              <DataRow
                key={index}
                cells={[
                  readable(step.resource),
                  <StatusPill status={step.status} />,
                  step.rows?.toLocaleString("en-GB") ?? null,
                ]}
              />
            ))}
          </DataTable>
        )}
        {run.resource_count > run.steps.length && (
          <p className="text-meta text-ink-muted">
            Showing {run.steps.length} of {run.resource_count} steps. Failed
            steps appear first.
          </p>
        )}
      </div>
    </details>
  );
}

function loadDuration(ms: number) {
  if (ms < 1000) return `${String(ms)} ms`;
  const seconds = Math.floor(ms / 1000);
  return seconds < 60
    ? `${String(seconds)}s`
    : `${String(Math.floor(seconds / 60))}m ${String(seconds % 60)}s`;
}
