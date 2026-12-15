import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ApiError, api, read } from "../../api/client";
import { MONITORING_NOT_CONFIGURED } from "../../api/query-retry";
import { ReadableName } from "../../shell/page";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { sentence } from "../../shell/text";
import { LoadChart } from "./chart";
import { Doctor } from "./doctor";
import { settingUp, setupOf } from "./setup";
import { dateTime, duration } from "./format";
import type { components } from "../../api/schema";
const KINDS: Readonly<Record<string, string>> = {
  dlt_resource: "Data load",
  dbt_model: "dbt model",
  publish: "Publish to the app",
  prepare_serving: "Prepare for the app",
  lineage: "Catalog and lineage",
};
/** A dbt model without the project it is in, which every one of them shares. */
const stepName = (item: components["schemas"]["OpsItem"]) =>
  item.kind === "dbt_model"
    ? item.name.replace(/^model\.[^.]+\./, "")
    : item.name;
export function OpsState({
  pending,
  error,
  empty,
  children,
}: {
  pending: boolean;
  error: Error | null;
  empty: boolean;
  children: ReactNode;
}) {
  if (error) return <ErrorState error={error} />;
  if (pending) return <Loading what="this section" />;
  if (empty)
    return (
      <EmptyState title="No data yet">
        Data appears once the system has run. Check it with mb ops doctor.
      </EmptyState>
    );
  return children;
}
export function Slowest({
  title,
  window,
  items,
  measure,
}: {
  title: string;
  /** What the list covers, such as the run and when it started. */
  window: string;
  items: components["schemas"]["OpsItem"][];
  measure: string;
}) {
  return (
    <section className="panel min-w-0" aria-label={title}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 className="section-title">{title}</h2>
        <span className="text-meta text-ink-muted">{window}</span>
      </div>
      {items.length === 0 ? (
        <p className="py-3 text-ink-muted">Nothing recorded yet.</p>
      ) : (
        <ol className="divide-y divide-border">
          {items.slice(0, 10).map((item) => (
            <li
              key={`${item.kind}:${item.name}`}
              className="flex justify-between gap-4 py-2"
            >
              <span className="min-w-0 break-words">
                <ReadableName value={stepName(item)} className="text-ink" />
                <span className="block text-meta text-ink-muted">
                  {KINDS[item.kind] ?? sentence(item.kind)}
                </span>
              </span>
              <span className="shrink-0 look-numbers tabular-nums">
                {item.values[measure] == null
                  ? "-"
                  : duration(Number(item.values[measure]))}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
/** The api's own code for a stack that runs no monitoring: a state, not a failure. */
export const noMonitoring = (error: Error | null) =>
  error instanceof ApiError && error.kind === MONITORING_NOT_CONFIGURED;

/** Monitoring is set up and does not answer: an outage, and the health checks say what to do. */
export const monitoringDown = (error: Error | null) =>
  error instanceof ApiError &&
  error.status === 503 &&
  error.detail?.field === "monitoring" &&
  !noMonitoring(error);

/** Server load without monitoring: the heading and why, no switches. */
export function NoMonitoring({ down = false }: { down?: boolean }) {
  return (
    <section className="panel ops-load min-w-0" aria-label="Server load">
      <h2 className="section-title">Server load</h2>
      <EmptyState
        title={down ? "Monitoring does not answer" : "Monitoring is not set up"}
      >
        {down
          ? "Processor, memory and disk use come from monitoring, which is set up but did not answer. The health checks above say what to do."
          : "Processor, memory and disk use come from monitoring, which this server does not run. The rest of this page works without it."}
      </EmptyState>
    </section>
  );
}

const HOUR_MS = 3_600_000;
const hoursText = (hours: number) =>
  hours === 1 ? "hour" : `${String(hours)} hours`;
/** Whole hours back to a moment, as far as the queries read goes: 720. */
export const hoursSince = (at: string, now: number) =>
  Math.min(720, Math.max(1, Math.ceil((now - Date.parse(at)) / HOUR_MS)));

export default function Operations() {
  const { range, measure } = getRouteApi(
    "/shell/notree/administration/admin/ops",
  ).useSearch();
  const usage = useQuery({
    queryKey: ["ops", "usage", range],
    queryFn: () =>
      read(api.GET("/api/v1/ops/usage", { params: { query: { range } } })),
  });
  const doctor = useQuery({
    queryKey: ["ops", "doctor"],
    queryFn: () => read(api.GET("/api/v1/ops/doctor")),
    // A version's first jobs end on their own, so the page follows them.
    refetchInterval: (query) =>
      settingUp(setupOf(query.state.data?.items ?? [])) ? 15_000 : false,
  });
  const run = useQuery({
    queryKey: ["ops", "run", "last_passed"],
    queryFn: () =>
      read(
        api.GET("/api/v1/ops/runs/{id}", {
          params: { path: { id: "last_passed" } },
        }),
      ),
  });
  const noRun = run.error instanceof ApiError && run.error.status === 404;
  // Queries belong to no run, so theirs are the ones since it started.
  const started = run.data?.started_at;
  const queries = useQuery({
    queryKey: ["ops", "queries", started ?? "day"],
    enabled: !run.isPending,
    queryFn: async () => {
      const hours =
        started === undefined ? 24 : hoursSince(started, Date.now());
      const report = await read(
        api.GET("/api/v1/ops/queries", {
          params: { query: { since: `${String(hours)}h`, slow: "false" } },
        }),
      );
      return { hours, items: report.items };
    },
  });
  const graph = measure ?? "cpu";
  return (
    <div className="block-stack flex flex-col">
      <header>
        <h1 className="page-title">Ops</h1>
        <p className="page-note">
          Is the server healthy, and is it big enough for what it does. All
          times are UTC.
        </p>
      </header>
      <section className="panel min-w-0" aria-labelledby="ops-checks">
        <h2 className="section-title" id="ops-checks">
          Health checks
        </h2>
        <OpsState
          pending={doctor.isPending}
          error={doctor.error}
          empty={doctor.data?.checks.length === 0}
        >
          {doctor.data && (
            <Doctor
              checks={doctor.data.checks}
              gitSha={doctor.data.git_sha}
              setup={setupOf(doctor.data.items)}
            />
          )}
        </OpsState>
      </section>
      {noMonitoring(usage.error) || monitoringDown(usage.error) ? (
        <NoMonitoring down={monitoringDown(usage.error)} />
      ) : (
        <OpsState
          pending={usage.isPending}
          error={usage.error}
          empty={
            usage.data !== undefined &&
            !usage.data.cpu.some((item) => item.points.length > 0) &&
            !usage.data.memory.some((item) => item.points.length > 0) &&
            usage.data.disk.used.length === 0
          }
        >
          {usage.data && <LoadChart usage={usage.data} graph={graph} />}
        </OpsState>
      )}
      <div className="ops-slowest">
        <OpsState
          pending={run.isPending}
          error={noRun ? null : run.error}
          empty={false}
        >
          <Slowest
            title="Slowest pipeline steps"
            window={
              started === undefined
                ? "No run has passed yet"
                : `Latest run, ${dateTime(started)}`
            }
            measure="wall_ms"
            items={run.data?.items.filter((item) => item.kind in KINDS) ?? []}
          />
        </OpsState>
        <OpsState
          pending={queries.isPending}
          error={queries.error}
          empty={false}
        >
          <Slowest
            title="Slowest queries"
            window={
              started === undefined
                ? "Last 24 hours"
                : `Since the latest run, last ${hoursText(queries.data?.hours ?? 1)}`
            }
            measure="p95_ms"
            items={
              queries.data?.items.filter((item) => item.kind === "dataset") ??
              []
            }
          />
        </OpsState>
      </div>
    </div>
  );
}
