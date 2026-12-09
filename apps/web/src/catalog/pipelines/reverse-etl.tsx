import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Send } from "lucide-react";
import { ApiError } from "../../api/client";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { readable } from "../../shell/text";
import { LINK_CARD_TARGET, LinkCard } from "../../shell/link-card";
import { ExecutionTime, executionStatus } from "./execution";
import { syncsQuery, type Syncs } from "./queries";
import { count, deliveryFailed, FailedPill, StatusPill } from "./status";
import "./pipelines.css";

export type Sync = Syncs["syncs"][number];

const route = getRouteApi("/shell/tree/catalog/reverse-etl");

export default function ReverseEtl() {
  const syncs = useQuery(syncsQuery);
  const { by } = route.useSearch();
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Reverse ETL</h1>
      <p className="page-note">
        Syncs send published data to the tools teams work in. Each is defined in
        git and runs as a data request: access rules decide it and the audit log
        records it.
      </p>
      <div className="mt-4">
        {syncs.isPending && <Loading what="reverse ETL syncs" />}
        {syncs.isError &&
          (syncs.error instanceof ApiError && syncs.error.status === 403 ? (
            <RefusalState error={syncs.error} />
          ) : (
            <ErrorState
              error={syncs.error}
              retry={() => void syncs.refetch()}
            />
          ))}
        {syncs.isSuccess &&
          (syncs.data.syncs.length ? (
            <SyncGroups
              syncs={syncs.data.syncs}
              byDestination={by === "destination"}
            />
          ) : (
            <EmptyState title="No reverse ETL syncs">
              A new sync is a file in <code>syncs/</code> and a pull request.
              Visible syncs appear here once the project publishes them.
            </EmptyState>
          ))}
      </div>
    </>
  );
}

const destinationOf = (sync: Sync) =>
  sync.destination ? readable(sync.destination) : "No destination published";

const STATE_GROUPS = [
  { title: "Needs attention", has: deliveryFailed },
  {
    title: "Delivering",
    has: (sync: Sync) => sync.execution?.latest_status === "passed",
  },
  {
    title: "Not delivered yet",
    has: (sync: Sync) => !sync.execution?.latest_status,
  },
  {
    title: "Other states",
    has: (sync: Sync) =>
      !!sync.execution?.latest_status &&
      sync.execution.latest_status !== "passed" &&
      !deliveryFailed(sync),
  },
];

function groupSyncs(syncs: Sync[], byDestination: boolean) {
  if (!byDestination)
    return STATE_GROUPS.map(({ title, has }) => ({
      title,
      syncs: syncs.filter(has),
    })).filter((group) => group.syncs.length);
  const destinations = [...new Set(syncs.map(destinationOf))].sort();
  return destinations.map((title) => ({
    title,
    syncs: syncs.filter((sync) => destinationOf(sync) === title),
  }));
}

function SyncGroups({
  syncs,
  byDestination,
}: {
  syncs: Sync[];
  byDestination: boolean;
}) {
  const failed = syncs.filter(deliveryFailed).length;
  const destinations = new Set(
    syncs.flatMap((sync) => (sync.destination ? [sync.destination] : [])),
  ).size;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-meta text-ink-secondary">
          <span>
            {count(syncs.length, "sync")} to{" "}
            {count(destinations, "destination")}
          </span>
          {failed > 0 && <FailedPill>{`${String(failed)} failed`}</FailedPill>}
        </p>
        <nav aria-label="Group syncs by" className="mb-segmented">
          <Link
            to="/catalog/reverse-etl"
            search={{}}
            aria-current={byDestination ? undefined : "page"}
          >
            By state
          </Link>
          <Link
            to="/catalog/reverse-etl"
            search={{ by: "destination" }}
            aria-current={byDestination ? "page" : undefined}
          >
            By destination
          </Link>
        </nav>
      </div>
      {groupSyncs(syncs, byDestination).map((group) => (
        <section key={group.title} aria-label={group.title}>
          <h2 className="section-title mb-2">
            {group.title}{" "}
            <span className="tab-count">{group.syncs.length}</span>
          </h2>
          <div className="pipeline-cards">
            {group.syncs.map((sync) => (
              <SyncCard key={sync.name} sync={sync} />
            ))}
          </div>
        </section>
      ))}
      <p className="text-meta text-ink-muted">
        A new sync is a file in <code>syncs/</code> and a pull request.
      </p>
    </div>
  );
}

function SyncCard({ sync }: { sync: Sync }) {
  const latest = sync.history?.[0];
  return (
    <LinkCard
      as="article"
      className={`grid min-w-0 content-start gap-2 rounded-card border px-4 py-3 hover:border-strong ${
        deliveryFailed(sync) ? "pipeline-attention" : "border-border"
      }`}
    >
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <Send size={15} aria-hidden="true" className="shrink-0 text-accent" />
        <h3
          className="me-auto min-w-0 font-semibold wrap-anywhere"
          title={sync.name}
        >
          <Link
            to="/catalog/reverse-etl/$sync"
            params={{ sync: sync.name }}
            className={`row-link ${LINK_CARD_TARGET}`}
          >
            {readable(sync.name)}
          </Link>
        </h3>
        <StatusPill
          status={sync.execution?.latest_status}
          empty={sync.example ? "No sample requests" : "No requests recorded"}
        />
      </header>
      {sync.example && (
        <p className="text-meta text-ink-muted">Read-only demo example</p>
      )}
      <dl className="pipeline-facts text-meta">
        <div>
          <dt>Sends</dt>
          <dd>
            <SyncModel model={sync.model} />
            {sync.datasets.length > 0 && (
              <>
                {" from "}
                <SyncDatasets datasets={sync.datasets} inline />
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>To</dt>
          <dd>{destinationOf(sync)}</dd>
        </div>
        <div>
          <dt>When</dt>
          <dd>{syncTriggerLabel(sync.trigger)}</dd>
        </div>
        <div>
          <dt>Last delivery</dt>
          <dd>
            {latest ? (
              <>
                {executionStatus(latest.status)},{" "}
                <ExecutionTime value={latest.started_at} />
                {latest.rows != null && `, ${count(latest.rows, "row")}`}
              </>
            ) : sync.execution?.last_success_at ? (
              <>
                Succeeded,{" "}
                <ExecutionTime value={sync.execution.last_success_at} />
              </>
            ) : (
              syncLatestRequest(sync)
            )}
          </dd>
        </div>
      </dl>
    </LinkCard>
  );
}

export function syncLatestRequest(sync: Sync) {
  return sync.execution?.latest_status
    ? executionStatus(sync.execution.latest_status)
    : sync.example
      ? "No sample requests"
      : "No requests recorded";
}

export function syncTriggerLabel(trigger: Sync["trigger"]) {
  return trigger === "after_publish"
    ? "After the source table refreshes"
    : "Manual";
}

export function SyncModel({ model }: { model: string }) {
  const modelName = model.split(".").at(-1) ?? model;
  return (
    <Link
      to="/catalog/lineage/$node"
      params={{ node: `dbt_model:${modelName}` }}
      title={model}
      className="link wrap-anywhere"
    >
      {readable(modelName)}
    </Link>
  );
}

export function SyncDatasets({
  datasets,
  inline = false,
}: {
  datasets: string[];
  inline?: boolean;
}) {
  return (
    <ul className={inline ? "inline" : "flex flex-wrap gap-x-3 gap-y-1"}>
      {datasets.map((dataset, index) => (
        <li key={dataset} className={inline ? "inline" : "min-w-0"}>
          {inline && index > 0 && ", "}
          <Link
            to="/catalog/datasets/$name"
            params={{ name: dataset }}
            title={dataset}
            className="link wrap-anywhere"
          >
            {readable(dataset)}
          </Link>
          {inline && index === datasets.length - 1 && (
            <>{datasets.length === 1 ? " dataset" : " datasets"}</>
          )}
        </li>
      ))}
    </ul>
  );
}
