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
import { duration } from "./format";
import type { components } from "../../api/schema";
const KINDS: Readonly<Record<string, string>> = {
  dlt_resource: "Data load",
  dbt_model: "dbt model",
};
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
  items,
  measure,
}: {
  title: string;
  items: components["schemas"]["OpsItem"][];
  measure: string;
}) {
  return (
    <section className="panel min-w-0" aria-label={title}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 className="section-title">{title}</h2>
        <span className="text-meta text-ink-muted">
          Last 7 days, longest first
        </span>
      </div>
      {items.length === 0 ? (
        <p className="py-3 text-ink-muted">
          Nothing recorded in the last 7 days.
        </p>
      ) : (
        <ol className="divide-y divide-border">
          {items.slice(0, 10).map((item) => (
            <li
              key={`${item.kind}:${item.name}`}
              className="flex justify-between gap-4 py-2"
            >
              <span className="min-w-0 break-words">
                <ReadableName value={item.name} className="text-ink" />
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

/** Server load without monitoring: the heading and why, no switches. */
export function NoMonitoring() {
  return (
    <section className="panel ops-load min-w-0" aria-label="Server load">
      <h2 className="section-title">Server load</h2>
      <EmptyState title="No monitoring on this stack">
        Server load comes from monitoring, which this stack does not run. Health
        checks and the slowest work below still work.
      </EmptyState>
    </section>
  );
}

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
  });
  const top = useQuery({
    queryKey: ["ops", "top"],
    queryFn: () =>
      read(
        api.GET("/api/v1/ops/top", {
          params: { query: { since: "168h", sort: "wall" } },
        }),
      ),
  });
  const queries = useQuery({
    queryKey: ["ops", "queries"],
    queryFn: () =>
      read(
        api.GET("/api/v1/ops/queries", {
          params: { query: { since: "168h", slow: "false" } },
        }),
      ),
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
            <Doctor checks={doctor.data.checks} gitSha={doctor.data.git_sha} />
          )}
        </OpsState>
      </section>
      {noMonitoring(usage.error) ? (
        <NoMonitoring />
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
        <OpsState pending={top.isPending} error={top.error} empty={false}>
          <Slowest
            title="Slowest pipeline steps"
            measure="wall_ms"
            items={
              top.data?.items.filter(
                (item) =>
                  !["query", "embedding", "parent_measurement"].includes(
                    item.kind,
                  ),
              ) ?? []
            }
          />
        </OpsState>
        <OpsState
          pending={queries.isPending}
          error={queries.error}
          empty={false}
        >
          <Slowest
            title="Slowest queries"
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
