import { Link } from "@tanstack/react-router";
import { CircleX, Minus } from "lucide-react";
import type { ReactNode } from "react";
import { DataRow, DataTable } from "../../shell/data-table";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { usePhone } from "../../shell/phone";
import { readable } from "../../shell/text";
import type { SourcesState } from "../../url-state";
import {
  clockIn,
  dayLabel,
  lengthWords,
  momentWords,
  periodWords,
  readerZone,
  stampIn,
  utcClock,
  zoneName,
} from "./period";
import type { Sources } from "./queries";
import {
  nextRun,
  placeAt,
  STAGE_CLASS,
  useScheduleClock,
} from "./source-schedules";
import { count, StatusPill } from "./status";

type Source = Sources["sources"][number];
type Activity = NonNullable<Source["activity"]>;
type PeriodRun = Activity["runs"][number];
type Schedule = NonNullable<Source["refresh_schedules"]>[number];
type Day = NonNullable<Sources["period"]>["days"][number];

const STAGE_TITLE = {
  load: "Load",
  transform: "Transform",
  publish: "Publish",
};
const STAGE_ORDER = ["load", "transform", "publish"] as const;
const TRIGGER = {
  schedule: "Schedule",
  manual: "Started by hand",
  deploy: "A deploy",
} as Record<string, string>;
const triggerWords = (trigger: string) => TRIGGER[trigger] ?? readable(trigger);

const name = (source: Source) => source.label ?? readable(source.name);
const detailLink = (source: Source, failed: boolean) =>
  ({
    to: "/catalog/data-sources/$source",
    params: { source: source.id },
    search: failed ? { tab: "history", only: "failed" } : { tab: "history" },
  }) as const;

const growAt = (grow: number) => (element: HTMLElement | null) => {
  element?.style.setProperty("--grow", String(Math.max(1, Math.round(grow))));
};

/** A schedule once per job and cron, however many pipelines carry it. */
function distinctSchedules(sources: readonly Source[]): Schedule[] {
  const seen = new Map<string, Schedule>();
  for (const source of sources)
    for (const schedule of source.refresh_schedules ?? [])
      seen.set(`${schedule.job}:${schedule.cron}`, schedule);
  return [...seen.values()];
}

/** What a job does, without naming a pipeline it does not load. */
function jobWords(schedule: Schedule, pipelines: number): string {
  const stages = (schedule.stages ?? []).map((stage) => stage);
  const loads =
    schedule.loads_pipelines === false
      ? ""
      : ` · loads ${pipelines === 1 ? "this pipeline" : `all ${String(pipelines)} pipelines`}`;
  if (schedule.loads_pipelines === false)
    return stages.length === 1 && stages[0] === "publish"
      ? "Publishes the built models"
      : "Rebuilds the models from the rows already loaded";
  return `${stages
    .map((stage) => STAGE_TITLE[stage])
    .join(", then ")
    .toLowerCase()
    .replace(/^./u, (first) => first.toUpperCase())}${loads}`;
}

function ScheduleStrip({
  sources,
  now,
}: {
  sources: readonly Source[];
  now: number;
}) {
  const defined = sources.filter((source) => source.refresh_schedules);
  if (!defined.length) return null;
  const schedules = distinctSchedules(defined);
  const zone = readerZone();
  if (!schedules.length)
    return (
      <p className="mb-3 text-ink-secondary">
        Nothing is scheduled. Runs start by hand.
      </p>
    );
  const upcoming = nextRun(schedules, now);
  return (
    <div className="mb-3 grid gap-1">
      <ul className="grid gap-1">
        {schedules.map((schedule) => (
          <li
            key={`${schedule.job}:${schedule.cron}`}
            className="flex flex-wrap items-baseline gap-x-2 text-ink-secondary"
          >
            <span className="font-medium text-ink">
              {schedule.example && "Example: "}
              {schedule.summary ?? schedule.cron}
            </span>
            <span className="text-ink-muted">
              {jobWords(schedule, defined.length)}
            </span>
          </li>
        ))}
      </ul>
      {upcoming && (
        <p className="text-meta text-ink-muted">
          Next run{" "}
          <time dateTime={upcoming} title={utcClock(upcoming)}>
            {stampIn(upcoming, zone)} {zoneName(zone, Date.parse(upcoming))}
          </time>
        </p>
      )}
    </div>
  );
}

function StateLegend({ days }: { days: boolean }) {
  return (
    <p className="mb-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-meta text-ink-secondary">
      {!days &&
        STAGE_ORDER.map((stage) => (
          <span key={stage} className="inline-flex items-center gap-2">
            <span
              className={`refresh-stage ${STAGE_CLASS[STAGE_TITLE[stage] as "Load"]}`}
              aria-hidden="true"
            />
            {STAGE_TITLE[stage]}
          </span>
        ))}
      <span className="inline-flex items-center gap-2">
        <span className="refresh-key refresh-run-failed" aria-hidden="true" />
        Failed
      </span>
      <span className="inline-flex items-center gap-2">
        <span className="refresh-key refresh-planned" aria-hidden="true" />
        Planned
      </span>
      <span className="inline-flex items-center gap-2">
        <span className="refresh-key refresh-missed" aria-hidden="true" />
        Planned, no load
      </span>
      {!days && (
        <span className="inline-flex items-center gap-2">
          <span className="refresh-key refresh-run-manual" aria-hidden="true" />
          Started by hand
        </span>
      )}
      {!days && (
        <span className="inline-flex items-center gap-2">
          <span
            className="refresh-key refresh-run-partial"
            aria-hidden="true"
          />
          Only some models
        </span>
      )}
    </p>
  );
}

const runEnd = (run: PeriodRun) =>
  Date.parse(run.started_at) +
  Math.max(
    run.finished_at
      ? Date.parse(run.finished_at) - Date.parse(run.started_at)
      : 0,
    run.duration_ms ?? 0,
  );

function Axis({ day, zone }: { day: Day; zone: string }) {
  const start = Date.parse(day.start);
  const span = Date.parse(day.end) - start;
  return (
    <div className="refresh-row refresh-axis-row" aria-hidden="true">
      <span />
      <div className="refresh-axis text-meta">
        {[0, 6, 12, 18, 24].map((hour) => (
          <span key={hour} ref={placeAt(((hour * 3_600_000) / span) * 100)}>
            {hour === 24 ? "24:00" : clockIn(start + hour * 3_600_000, zone)}
          </span>
        ))}
      </div>
    </div>
  );
}

function DayTrack({
  source,
  day,
  now,
  zone,
}: {
  source: Source;
  day: Day;
  now: number;
  zone: string;
}) {
  const activity = source.activity;
  if (!activity) return null;
  const start = Date.parse(day.start);
  const span = Date.parse(day.end) - start;
  const percent = (time: number) =>
    Math.min(100, Math.max(0, ((time - start) / span) * 100));
  const runs = activity.runs.filter(
    (run) =>
      Date.parse(run.started_at) >= start &&
      Date.parse(run.started_at) < start + span,
  );
  const planned = activity.planned.filter((entry) => {
    const at = Date.parse(entry.at);
    return entry.missed || at > now || !entry.ran;
  });
  const upcoming = planned.find((entry) => Date.parse(entry.at) > now);
  const failed = runs.filter((run) => run.status === "failed").length;
  const missed = planned.filter((entry) => entry.missed).length;
  const label = `${name(source)}: ${count(runs.length, "run")}${
    failed ? `, ${String(failed)} failed` : ""
  }${missed ? `, ${count(missed, "planned load")} did not happen` : ""}`;
  return (
    <div
      className="refresh-track"
      role="img"
      aria-label={label}
      data-refresh-track={name(source)}
    >
      {planned.map((entry) => {
        const at = Date.parse(entry.at);
        return (
          <span
            key={entry.at + entry.job}
            ref={placeAt(percent(at))}
            className={[
              "refresh-mark",
              entry.missed ? "refresh-missed" : "refresh-planned",
              entry === upcoming && "refresh-run-next",
            ]
              .filter(Boolean)
              .join(" ")}
            title={`${entry.missed ? "No load at " : "Planned "}${clockIn(at, zone)} (${utcClock(at)})`}
          />
        );
      })}
      {runs.map((run) => {
        const begin = Date.parse(run.started_at);
        const width = Math.max(0.6, percent(runEnd(run)) - percent(begin));
        const stages = [
          ...(run.loaded
            ? [{ stage: "load", status: run.status, ms: run.duration_ms ?? 0 }]
            : []),
          ...run.stages.map((entry) => ({
            stage: entry.stage,
            status: entry.status,
            ms: entry.duration_ms,
          })),
        ];
        const classes = [
          "refresh-run",
          "refresh-actual",
          run.status === "failed" && "refresh-run-failed",
          run.status === "skipped" && "refresh-run-skipped",
          run.trigger === "manual" && "refresh-run-manual",
          run.partial && "refresh-run-partial",
        ]
          .filter(Boolean)
          .join(" ");
        const title = `${clockIn(begin, zone)} (${utcClock(begin)}) · ${stages
          .filter((entry) => entry.ms > 0 || entry.stage === "load")
          .map((entry) => STAGE_TITLE[entry.stage as "load"].toLowerCase())
          .join(", then ")} · ${triggerWords(run.trigger)}${
          run.partial ? " · only some models" : ""
        }${run.loaded ? "" : " · loaded nothing"} · ${
          run.status === "passed" ? "Succeeded" : readable(run.status)
        }`;
        const body = stages.map((entry) => (
          <span
            key={entry.stage}
            ref={growAt(entry.ms / 1000)}
            className={
              STAGE_CLASS[STAGE_TITLE[entry.stage as "load"] as "Load"]
            }
          />
        ));
        return run.status === "failed" ? (
          <Link
            key={run.run_id}
            {...detailLink(source, true)}
            ref={placeAt(percent(begin), width)}
            className={classes}
            title={title}
            aria-label={`Open the failed run: ${title}`}
          >
            {body}
          </Link>
        ) : (
          <span
            key={run.run_id}
            ref={placeAt(percent(begin), width)}
            className={classes}
            title={title}
          >
            {body}
          </span>
        );
      })}
      {now >= start && now < start + span && (
        <span className="refresh-now" ref={placeAt(percent(now))} />
      )}
    </div>
  );
}

type RunGroup = {
  id: string;
  job: string;
  trigger: string;
  started_at: string;
  took: number;
  stages: Set<string>;
  partial: boolean;
  outcomes: { source: Source; status: string; loaded: boolean }[];
};

/** One row per run, however many pipelines it loaded. */
function groupRuns(sources: readonly Source[], day: Day): RunGroup[] {
  const groups = new Map<string, RunGroup>();
  for (const source of sources)
    for (const run of source.activity?.runs ?? []) {
      const at = Date.parse(run.started_at);
      if (at < Date.parse(day.start) || at >= Date.parse(day.end)) continue;
      const group = groups.get(run.run_id) ?? {
        id: run.run_id,
        job: run.job,
        trigger: run.trigger,
        started_at: run.started_at,
        took: 0,
        stages: new Set<string>(),
        partial: false,
        outcomes: [],
      };
      group.took = Math.max(group.took, runEnd(run) - at);
      if (run.loaded) group.stages.add("load");
      if (run.partial) group.partial = true;
      for (const stage of run.stages) group.stages.add(stage.stage);
      group.outcomes.push({
        source,
        status: run.status,
        loaded: run.loaded,
      });
      groups.set(run.run_id, group);
    }
  return [...groups.values()].sort((left, right) =>
    right.started_at.localeCompare(left.started_at),
  );
}

const RUN_LIST_LIMIT = 100;

function RunList({
  sources,
  day,
  zone,
}: {
  sources: readonly Source[];
  day: Day;
  zone: string;
}) {
  const runs = groupRuns(sources, day);
  if (!runs.length) return null;
  return (
    <div className="mt-4">
      <DataTable
        label="Runs"
        head={["Started", "Ran", "Started by", "Took", "Outcome"]}
      >
        {runs.slice(0, RUN_LIST_LIMIT).map((run) => {
          const failing = run.outcomes.filter(
            (outcome) => outcome.status === "failed",
          );
          const status = failing.length
            ? "failed"
            : run.outcomes.every((outcome) => outcome.status === "skipped")
              ? "skipped"
              : "passed";
          // A run that failed before its first load failed in no pipeline.
          const failedIn = failing.filter((outcome) => outcome.loaded);
          const target = failing[0]?.source ?? run.outcomes[0]?.source;
          const time: ReactNode = target ? (
            <Link
              className={`link ${LINK_CARD_TARGET}`}
              {...detailLink(target, status === "failed")}
              title={utcClock(run.started_at)}
            >
              <time dateTime={run.started_at}>
                {clockIn(run.started_at, zone)}
              </time>
            </Link>
          ) : (
            clockIn(run.started_at, zone)
          );
          return (
            <DataRow
              key={run.id}
              linked
              cells={[
                time,
                STAGE_ORDER.filter((stage) => run.stages.has(stage))
                  .map((stage) => STAGE_TITLE[stage])
                  .join(", then ")
                  .toLowerCase()
                  .replace(/^./u, (first) => first.toUpperCase())
                  .concat(run.partial ? " (some models)" : ""),
                triggerWords(run.trigger),
                run.took > 0 ? lengthWords(run.took) : "Under a second",
                <span
                  key="outcome"
                  className="flex flex-wrap items-center gap-x-2 gap-y-1"
                >
                  <StatusPill status={status} />
                  {failedIn.length > 0 && (
                    <span className="text-ink-secondary">
                      in{" "}
                      {failedIn
                        .map((outcome) => name(outcome.source))
                        .join(", ")}
                    </span>
                  )}
                </span>,
              ]}
            />
          );
        })}
      </DataTable>
      {runs.length > RUN_LIST_LIMIT && (
        <p className="mt-2 text-meta text-ink-muted">
          The latest {String(RUN_LIST_LIMIT)} of {String(runs.length)} runs.
        </p>
      )}
    </div>
  );
}

type CellState = "failed" | "missed" | "passed" | "none";
const cellState = (day: Activity["days"][number] | undefined): CellState =>
  !day
    ? "none"
    : day.failed
      ? "failed"
      : day.missed
        ? "missed"
        : day.passed
          ? "passed"
          : "none";

const cellWords = (day: Activity["days"][number] | undefined) =>
  !day
    ? "no data"
    : `${count(day.runs, "run")}${day.failed ? `, ${String(day.failed)} failed` : ""}${
        day.missed
          ? `, ${count(day.missed, "planned load")} did not happen`
          : ""
      }`;

const columnsAt = (columns: number) => (element: HTMLElement | null) => {
  element?.style.setProperty("--days", String(columns));
};

function DaysGrid({
  sources,
  days,
}: {
  sources: readonly Source[];
  days: readonly Day[];
}) {
  const phone = usePhone();
  // Thirty cells have no room for a thumb on a phone: the day picker drills in.
  const tappable = !(phone && days.length > 14);
  return (
    <div className="refresh-tracks">
      <StateLegend days />
      <div className="refresh-row refresh-axis-row" aria-hidden="true">
        <span />
        <div className="refresh-days text-meta" ref={columnsAt(days.length)}>
          {days.map((day, index) => (
            <span key={day.date} className="text-center">
              {index === 0 ||
              index === days.length - 1 ||
              days.length <= 8 ||
              index % 7 === 0
                ? String(Number(day.date.slice(8)))
                : ""}
            </span>
          ))}
        </div>
      </div>
      {sources.map((source) => {
        const activity = source.activity;
        return (
          <div key={source.id} className="refresh-row">
            <span className="grid min-w-0">
              <Link
                to="/catalog/data-sources/$source"
                params={{ source: source.id }}
                className="link wrap-anywhere font-medium pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
              >
                {name(source)}
              </Link>
              {activity && (
                <span className="text-meta text-ink-muted">
                  {count(activity.run_count, "run")}
                  {activity.failed > 0 && `, ${String(activity.failed)} failed`}
                </span>
              )}
            </span>
            <div
              className="refresh-days"
              ref={columnsAt(days.length)}
              role="group"
              aria-label={`${name(source)} by day`}
            >
              {days.map((day) => {
                const entry = activity?.days.find(
                  (item) => item.date === day.date,
                );
                const state = cellState(entry);
                const words = `${dayLabel(day.date)}: ${cellWords(entry)}`;
                const body =
                  state === "failed" ? (
                    <CircleX size={12} strokeWidth={2.25} aria-hidden="true" />
                  ) : state === "missed" ? (
                    <Minus size={12} strokeWidth={2.25} aria-hidden="true" />
                  ) : null;
                const className = `refresh-cell refresh-cell-${state}`;
                return tappable ? (
                  <Link
                    key={day.date}
                    to="/catalog/data-sources"
                    search={{ period: "day", day: day.date }}
                    className={className}
                    title={words}
                    aria-label={`${name(source)}, ${words}. Open the day.`}
                  >
                    {body}
                  </Link>
                ) : (
                  <span
                    key={day.date}
                    className={className}
                    role="img"
                    aria-label={`${name(source)}, ${words}`}
                  >
                    {body}
                  </span>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * What ran and what is planned over the period: a 24-hour track per pipeline
 * for one day, a cell per day for several. A project with no schedule says so
 * once and still shows what ran.
 */
export function RefreshesCard({
  sources,
  period,
  state,
}: {
  sources: readonly Source[];
  period: NonNullable<Sources["period"]>;
  state: SourcesState;
}) {
  const now = useScheduleClock();
  const zone = readerZone();
  const read = sources.filter((source) => source.activity);
  const first = period.days[0];
  const one = period.days.length === 1 && first !== undefined;
  const nothingRan = read.every(
    ({ activity }) => activity?.run_count === 0 && activity.without_load === 0,
  );
  const nothingPlanned = read.every(
    (source) => (source.refresh_schedules ?? []).length === 0,
  );
  return (
    <section
      aria-labelledby="todays-refreshes"
      className="min-w-0 rounded-card border border-border px-4 py-3 sm:px-5"
    >
      <h2 id="todays-refreshes" className="section-title mb-2">
        {periodWords(state).title}
      </h2>
      <ScheduleStrip sources={sources} now={now} />
      {one && nothingRan && nothingPlanned ? (
        <p className="text-ink-muted">Nothing ran {periodWords(state).rows}.</p>
      ) : one ? (
        <div className="refresh-tracks">
          <StateLegend days={false} />
          <Axis day={first} zone={zone} />
          {read.map((source) => (
            <div key={source.id} className="refresh-row">
              <span className="grid min-w-0">
                <Link
                  to="/catalog/data-sources/$source"
                  params={{ source: source.id }}
                  className="link wrap-anywhere font-medium pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
                >
                  {name(source)}
                </Link>
              </span>
              <DayTrack source={source} day={first} now={now} zone={zone} />
            </div>
          ))}
        </div>
      ) : (
        <DaysGrid sources={read} days={period.days} />
      )}
      {one && <RunList sources={read} day={first} zone={zone} />}
      {period.counts_since && (
        <p className="mt-2 text-meta text-ink-muted">
          This period has more runs than one read counts. The counts cover what
          ran after {momentWords(period.counts_since, zone)}.
        </p>
      )}
      {read.some((source) => source.activity?.runs_truncated) && (
        <p className="mt-2 text-meta text-ink-muted">
          Some pipelines ran more often than the list holds
          {period.counts_since ? "." : "; the counts cover every run."}
        </p>
      )}
    </section>
  );
}
