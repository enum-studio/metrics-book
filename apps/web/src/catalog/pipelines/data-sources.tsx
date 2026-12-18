import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { CircleAlert, CircleCheck, Clock } from "lucide-react";
import { ApiError } from "../../api/client";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { readable } from "../../shell/text";
import type { SourcesState } from "../../url-state";
import { aheadWords, readerZone } from "./period";
import { sourcesFor, type Sources } from "./queries";
import { PeriodControl } from "./source-period";
import { failedAfterLoad, RunList, SourcesPanel } from "./source-runs";
import { nextRun, useScheduleClock } from "./source-schedules";
import { sourceState, whenWords } from "./source-state";
import "./pipelines.css";

const route = getRouteApi("/shell/tree/catalog/data-sources");

type Source = Sources["sources"][number];
type Schedule = NonNullable<Source["refresh_schedules"]>[number];

export default function DataSources() {
  const state = route.useSearch();
  const now = useScheduleClock();
  const sources = useQuery(sourcesFor(state));
  return (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h1 className="page-title">Data sources</h1>
        <PeriodControl state={state} now={now} />
      </div>
      <div className="mt-6">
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
            <Overview data={sources.data} state={state} now={now} />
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

function Overview({
  data,
  state,
  now,
}: {
  data: Sources;
  state: SourcesState;
  now: number;
}) {
  return (
    <div className="grid min-w-0 gap-5">
      <Verdict data={data} now={now} />
      <SourcesPanel data={data} state={state} now={now} />
      <RunList data={data} />
      {data.truncated && (
        <p className="text-ink-muted">
          Some visible sources or tables are omitted.
        </p>
      )}
    </div>
  );
}

const ICON = { bad: CircleAlert, good: CircleCheck, idle: Clock };

/** Whether the data can be trusted now, then the last load and the next. */
function Verdict({ data, now }: { data: Sources; now: number }) {
  const zone = readerZone();
  const { sources } = data;
  const states = sources.map((source) => sourceState(source, now, zone));
  const bad = sources.filter((_, index) => states[index]?.tone === "bad");
  const loaded = states.filter((entry) => entry.tone === "good").length;
  const shown = sources.some((source) => source.history_visible);
  const broken = failedAfterLoad(data, now);
  const [one] = bad;
  const tone =
    bad.length || broken
      ? "bad"
      : shown && loaded === sources.length
        ? "good"
        : "idle";
  const words = !shown
    ? null
    : bad.length
      ? one && bad.length === 1
        ? `${one.label ?? readable(one.name)} needs attention`
        : `${String(bad.length)} of ${String(sources.length)} sources need attention`
      : broken
        ? `The latest run loaded, then failed to ${broken}`
        : loaded === sources.length
          ? "All sources are up to date"
          : loaded === 0
            ? "Nothing has loaded yet"
            : `${String(sources.length - loaded)} of ${String(sources.length)} sources have not loaded yet`;
  const Icon = ICON[tone];
  const lastGood = sources
    .flatMap((source) =>
      source.history_visible
        ? (source.freshness?.last_success_at ??
          source.execution?.last_success_at ??
          [])
        : [],
    )
    .sort((left, right) => Date.parse(left) - Date.parse(right))
    .at(-1);
  const schedules = distinctSchedules(sources);
  const loads = schedules.filter(
    (schedule) => schedule.loads_pipelines !== false,
  );
  const next = nextRun(loads, now);
  const facts = [
    lastGood && `Last load ${whenWords(lastGood, now, zone)}`,
    next &&
      `${lastGood || !shown ? "Next" : "First"} load ${whenWords(next, now, zone)}, ${aheadWords(Date.parse(next) - now)}`,
    ...schedules.map(scheduleWords),
    schedules.length === 0 &&
      sources.some((source) => source.refresh_schedules) &&
      "Nothing is scheduled, runs start by hand",
  ].filter((fact) => typeof fact === "string");
  return (
    <section aria-label="Status" className="source-verdict" data-tone={tone}>
      {words && <Icon size={22} aria-hidden="true" />}
      <div className="min-w-0">
        {words && <h2 className="source-verdict-words">{words}</h2>}
        <p className="text-ink-secondary">
          {facts.map((fact) => (
            <span key={fact} className="source-fact">
              {fact}
            </span>
          ))}
        </p>
      </div>
    </section>
  );
}

/** A schedule once per job and cron, however many pipelines carry it. */
function distinctSchedules(sources: readonly Source[]): Schedule[] {
  const seen = new Map<string, Schedule>();
  for (const source of sources)
    for (const schedule of source.refresh_schedules ?? [])
      seen.set(`${schedule.job}:${schedule.cron}`, schedule);
  return [...seen.values()];
}

/** When a job runs, and what it does when it does not load. */
function scheduleWords(schedule: Schedule): string {
  const when = `${schedule.example ? "Example: " : ""}${schedule.summary ?? schedule.cron}`;
  if (schedule.loads_pipelines !== false) return when;
  return schedule.stages?.length === 1 && schedule.stages[0] === "publish"
    ? `${when}, publishes only`
    : `${when}, models only`;
}
