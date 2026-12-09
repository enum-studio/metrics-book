import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  ArrowRight,
  CircleX,
  Database,
  FileText,
  Lock,
  Send,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { ApiError } from "../../api/client";
import { DataRow, DataTable } from "../../shell/data-table";
import { Breadcrumbs } from "../../shell/page";
import { PolicyTags, type PolicyTagNote } from "../../shell/policy-tags";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { readable } from "../../shell/text";
import type { ReverseEtlView } from "../../url-state";
import { ExecutionTime } from "./execution";
import { lineageQuery, syncsQuery } from "./queries";
import {
  SyncDatasets,
  SyncModel,
  syncTriggerLabel,
  type Sync,
} from "./reverse-etl";
import { deliveryFailed, deliveryFailure, Stat, StatusPill } from "./status";
import "./pipelines.css";

const route = getRouteApi("/shell/tree/catalog/reverse-etl/$sync");
const reverseEtl = [
  { label: "Reverse ETL", link: { to: "/catalog/reverse-etl" } },
] as const;

export default function SyncDetail() {
  const { sync: name } = route.useParams();
  const { view } = route.useSearch();
  const query = useQuery(syncsQuery);
  const sync = query.data?.syncs.find((entry) => entry.name === name);
  return (
    <>
      <Breadcrumbs trail={reverseEtl} />
      {query.isPending && <Loading what="sync" />}
      {query.isError &&
        (query.error instanceof ApiError && query.error.status === 403 ? (
          <RefusalState error={query.error} />
        ) : (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ))}
      {query.isSuccess &&
        (sync ? (
          <SyncContent sync={sync} view={view} />
        ) : (
          <>
            <h1 className="page-title">Sync not found</h1>
            <p className="page-note">
              This sync does not exist, or you do not have access to it.
            </p>
            <Link to="/catalog/reverse-etl" className="mb-button mt-4">
              Open reverse ETL
            </Link>
          </>
        ))}
    </>
  );
}

const modelName = (model: string) => model.split(".").at(-1) ?? model;

function SyncContent({
  sync,
  view,
}: {
  sync: Sync;
  view: ReverseEtlView | undefined;
}) {
  const mapping = useRef<HTMLElement>(null);
  const history = useRef<HTMLElement>(null);
  // Older links name a part of the page in `view`; the page shows it in place.
  useEffect(() => {
    const target =
      view === "mapping" ? mapping : view === "history" ? history : null;
    target?.current?.scrollIntoView({ block: "start" });
  }, [view]);
  return (
    <>
      <h1 className="page-title wrap-anywhere" title={sync.name}>
        {readable(sync.name)}
      </h1>
      <p className="page-note wrap-anywhere">
        {sync.purpose ?? (
          <>
            Sends <SyncModel model={sync.model} />
            {sync.destination && ` to ${readable(sync.destination)}`}.
          </>
        )}
      </p>
      <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink-secondary">
        <StatusPill
          status={sync.execution?.latest_status}
          empty={sync.example ? "No sample requests" : "No requests recorded"}
        />
        <span>{syncTriggerLabel(sync.trigger)}</span>
        <span>Code owner {sync.owner ?? "unassigned"}</span>
        {sync.example && <span>Read-only demo example</span>}
      </p>
      <div className="mt-5 space-y-6">
        {deliveryFailed(sync) && <FailureNotice sync={sync} />}
        <SyncNumbers sync={sync} />
        <FieldMapping sync={sync} anchor={mapping} />
        <DeliveryHistory sync={sync} anchor={history} />
        <KeptSafe sync={sync} />
      </div>
    </>
  );
}

function FailureNotice({ sync }: { sync: Sync }) {
  return (
    <div role="note" className="pipeline-notice">
      <CircleX size={16} aria-hidden="true" />
      <div className="space-y-1">
        <p>
          <strong>The latest request failed.</strong> {deliveryFailure(sync)}
        </p>
        <p>
          <strong>Who fixes it.</strong>{" "}
          {sync.owner
            ? `${sync.owner}, the sync's code owner,`
            : "The sync's code owner"}{" "}
          reads the refusal and its recovery options with{" "}
          <code>mb sync status {sync.name}</code>. A refusal at the destination
          is fixed there; a refusal by an access rule is fixed by a pull
          request.
        </p>
      </div>
    </div>
  );
}

function SyncNumbers({ sync }: { sync: Sync }) {
  const latest = sync.history?.[0];
  return (
    <dl className="kpi-tiles pipeline-stats">
      <Stat label="Latest request">
        <StatusPill
          status={sync.execution?.latest_status}
          empty={sync.example ? "No sample requests" : "No requests recorded"}
        />
        {latest && (
          <span className="text-meta text-ink-muted">
            <ExecutionTime value={latest.started_at} />
          </span>
        )}
      </Stat>
      <Stat label="Last good delivery">
        <strong className="font-medium">
          {sync.execution?.last_success_at ? (
            <ExecutionTime value={sync.execution.last_success_at} />
          ) : (
            "None recorded"
          )}
        </strong>
      </Stat>
      <Stat label="Rows in the latest delivery">
        <strong className="font-medium tabular-nums">
          {latest?.rows != null
            ? latest.rows.toLocaleString("en-GB")
            : "Not recorded"}
        </strong>
      </Stat>
      <Stat label="Destination">
        <strong className="font-medium">
          {sync.destination ? readable(sync.destination) : "Unavailable"}
        </strong>
        {sync.datasets.length > 0 && (
          <span className="text-meta text-ink-muted">
            <SyncDatasets datasets={sync.datasets} inline />
          </span>
        )}
      </Stat>
    </dl>
  );
}

/** The mart's column tags, from the catalog's lineage of the synced model. */
function useColumnTags(model: string) {
  const node = `dbt_model:${modelName(model)}`;
  const lineage = useQuery(lineageQuery(node, "column"));
  const root = lineage.data?.nodes.find(
    (entry) => entry.kind === "node" && entry.id === node,
  );
  const tags = new Map<string, readonly PolicyTagNote[]>();
  if (root?.kind === "node")
    for (const column of root.columns ?? [])
      if (column.policy_tags?.length) tags.set(column.name, column.policy_tags);
  return tags;
}

function FieldMapping({
  sync,
  anchor,
}: {
  sync: Sync;
  anchor: RefObject<HTMLElement | null>;
}) {
  const tags = useColumnTags(sync.model);
  const keys = new Set(sync.primary_key ?? []);
  const mappings = sync.mappings ?? [];
  return (
    <section ref={anchor} aria-label="Field mapping" className="scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="section-title">
          Field mapping <span className="tab-count">{mappings.length}</span>
        </h2>
        <span className="text-meta text-ink-muted">
          From the published mart to{" "}
          {sync.destination ? readable(sync.destination) : "the destination"}
        </span>
      </div>
      {mappings.length ? (
        <DataTable
          label="Field mapping"
          head={["Mart column", "Destination field", "Rule", "Policy tags"]}
        >
          {mappings.map(({ source, target }) => (
            <DataRow
              key={source}
              cells={[
                <code className="wrap-anywhere">{source}</code>,
                <span className="inline-flex min-w-0 items-center gap-2">
                  <ArrowRight
                    size={13}
                    aria-hidden="true"
                    className="shrink-0 text-ink-muted"
                  />
                  <code className="wrap-anywhere">{target}</code>
                </span>,
                keys.has(source) ? (
                  "Key"
                ) : (
                  <span className="text-ink-muted">As is</span>
                ),
                <PolicyTags tags={tags.get(source)} />,
              ]}
            />
          ))}
        </DataTable>
      ) : (
        <EmptyState title="No field mapping available">
          The catalog has no field mapping for this sync.
        </EmptyState>
      )}
    </section>
  );
}

function DeliveryHistory({
  sync,
  anchor,
}: {
  sync: Sync;
  anchor: RefObject<HTMLElement | null>;
}) {
  const showRecovery =
    !sync.example && !!sync.history?.some((entry) => entry.status === "failed");
  return (
    <section ref={anchor} aria-label="Delivery history" className="scroll-mt-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="section-title">Deliveries</h2>
        <span className="text-meta text-ink-muted">Newest first</span>
      </div>
      {sync.example && sync.history?.length ? (
        <p className="page-note mb-3">
          Sample deliveries. No data is sent to this destination.
        </p>
      ) : null}
      {sync.history === undefined ? (
        <p className="text-meta text-ink-muted">
          Delivery history is unavailable with your current access.
        </p>
      ) : sync.history.length === 0 ? (
        <EmptyState title="No deliveries recorded">
          {sync.example
            ? "Demo examples are read-only."
            : "The latest requests for this sync will appear here."}
        </EmptyState>
      ) : (
        <DataTable
          label="Delivery history"
          head={[
            "Requested",
            "Result",
            "Mode",
            "Rows sent",
            ...(showRecovery ? ["Next step"] : []),
          ]}
        >
          {sync.history.map((entry) => (
            <DataRow
              key={entry.request_id}
              cells={[
                <ExecutionTime value={entry.started_at} />,
                <StatusPill status={entry.status} />,
                entry.mode === "discard_preview"
                  ? "Discard preview"
                  : entry.mode
                    ? readable(entry.mode)
                    : null,
                entry.rows == null ? null : entry.rows.toLocaleString("en-GB"),
                ...(showRecovery
                  ? [
                      entry.status === "failed" ? (
                        <span>
                          Check <code>mb sync status {sync.name}</code> for the
                          failure reason and recovery options.
                        </span>
                      ) : null,
                    ]
                  : []),
              ]}
            />
          ))}
        </DataTable>
      )}
    </section>
  );
}

function KeptSafe({ sync }: { sync: Sync }) {
  const mart = modelName(sync.model);
  const points: [typeof Lock, ReactNode][] = [
    [
      Lock,
      "Each request is a data request. Cerbos decides it before any row is read, and the audit log records it.",
    ],
    [
      Database,
      <>
        It reads one published generation of the <code>{mart}</code> mart, never
        a table being rebuilt.
      </>,
    ],
    [
      Send,
      "It sends from the isolated jobs lane, under Postgres grants the API issues for that request only.",
    ],
    [
      FileText,
      "The mapping is defined in the project's git repository. A change is a pull request.",
    ],
  ];
  return (
    <section
      aria-labelledby="sync-kept-safe"
      className="rounded-card border border-border px-4 py-3 sm:px-5"
    >
      <h2 id="sync-kept-safe" className="section-title mb-2">
        How this sync is kept safe
      </h2>
      <ul className="space-y-2.5 text-ink-secondary">
        {points.map(([Icon, text], index) => (
          <li key={index} className="flex items-start gap-2.5">
            <Icon
              size={15}
              aria-hidden="true"
              className="mt-1 shrink-0 text-ink-muted"
            />
            <span className="min-w-0">{text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
