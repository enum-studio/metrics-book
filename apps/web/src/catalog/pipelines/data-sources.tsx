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
import { aheadWords, readerZone } from "./period";
import { sourcesFor, type Sources } from "./queries";
import { PeriodControl } from "./source-period";
import { name, RunList, SourcesPanel } from "./source-runs";
import { nextRun, useScheduleClock } from "./source-schedules";
import { newestLoad, sourceState, verdict, whenWords } from "./source-state";
import { count } from "./status";
import { RunNow } from "./run-now";
import "./pipelines.css";

const route = getRouteApi("/shell/tree/catalog/data-sources");

type Source = Sources["sources"][number];
type Schedule = NonNullable<Source["refresh_schedules"]>[number];

const REFRESH_MS = 300_000;
const FAILED_MS = 60_000;

export default function DataSources() {
  const state = route.useSearch();
  const now = useScheduleClock();
  // A page left open must not go on saying that all is well.
  const sources = useQuery({
    ...sourcesFor(state),
    refetchInterval: ({ state: { status } }) =>
      status === "error" ? FAILED_MS : REFRESH_MS,
  });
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
            <Overview data={sources.data} now={now} />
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

function Overview({ data, now }: { data: Sources; now: number }) {
  return (
    <div className="grid min-w-0 gap-5">
      <Verdict data={data} now={now} />
      <SourcesPanel data={data} now={now} />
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
  const { sources, models } = data;
  const { tone, words, names } = verdict(data, now, zone, name);
  const Icon = ICON[tone];
  const states = sources.map((source) => sourceState(source, now, zone));
  const having = (kind: string) =>
    states.filter((entry) => entry.kind === kind).length;
  const hidden = having("hidden");
  const unscheduled = having("unscheduled");
  const lastLoad = newestLoad(sources);
  const schedules = distinctSchedules(sources);
  const loads = schedules.filter(
    (schedule) => schedule.loads_pipelines !== false,
  );
  const next = nextRun(loads, now);
  const due = loads.filter((schedule) => nextRun([schedule], now) === next);
  // Whose load is next, where no load of every source comes with it.
  const nextOf = due.some((schedule) => !loadsOnly(schedule, sources))
    ? undefined
    : due[0] && loadsOnly(due[0], sources);
  const facts = [
    names === "run" &&
      models?.started_at &&
      `Started ${whenWords(models.started_at, now, zone)}`,
    // Beside a source that failed, another one's good load would mislead.
    tone !== "bad" &&
      lastLoad &&
      names !== "load" &&
      `Last load ${whenWords(lastLoad, now, zone)}`,
    next &&
      `${lastLoad || !words ? "Next" : "First"} load ${nextOf ? `of ${nextOf} ` : ""}${whenWords(next, now, zone)}, ${aheadWords(Date.parse(next) - now)}`,
    ...schedules.map((schedule) => scheduleWords(schedule, sources)),
    schedules.length === 0 &&
      sources.some((source) => source.refresh_schedules) &&
      "Nothing is scheduled, runs start by hand",
    // Said where the words above count only some of the sources.
    words && hidden > 0 && `${count(hidden, "source")} not shown to you`,
    schedules.length > 0 &&
      unscheduled > 0 &&
      `${count(unscheduled, "source")} without a schedule`,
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
      {data.can_start_run && (
        <RunNow
          now={now}
          loading={data.sources.some(
            (source) => !!source.freshness?.loading_since,
          )}
        />
      )}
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

/** The one source, or how many, that a schedule loads; undefined for all of them. */
function loadsOnly(
  schedule: Schedule,
  sources: readonly Source[],
): string | undefined {
  const known = sources.filter((source) => source.refresh_schedules);
  const loaded = known.filter((source) =>
    source.refresh_schedules?.some(
      (each) => each.job === schedule.job && each.cron === schedule.cron,
    ),
  );
  if (loaded.length === known.length) return undefined;
  return loaded.length === 1 && loaded[0]
    ? name(loaded[0])
    : count(loaded.length, "source");
}

/** When a job runs, what it does when it does not load, and which sources it loads. */
function scheduleWords(schedule: Schedule, sources: readonly Source[]): string {
  const when = `${schedule.example ? "Example: " : ""}${schedule.summary ?? schedule.cron}`;
  const only = loadsOnly(schedule, sources);
  if (schedule.loads_pipelines !== false)
    return only ? `${when}, ${only} only` : when;
  return schedule.stages?.length === 1 && schedule.stages[0] === "publish"
    ? `${when}, publishes only`
    : `${when}, models only`;
}
