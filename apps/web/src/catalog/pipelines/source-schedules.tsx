import { Link } from "@tanstack/react-router";
import { ArrowRight, CalendarClock } from "lucide-react";
import { useSyncExternalStore } from "react";
import { readable } from "../../shell/text";
import { readerZone, stampIn, zoneName } from "./period";
import type { Sources } from "./queries";

type Source = Sources["sources"][number];
type Schedule = NonNullable<Source["refresh_schedules"]>[number];
type ScheduleList = readonly Schedule[];

type Stage = "Load" | "Transform" | "Publish";
const JOB_STEPS: Record<Schedule["job"], Stage[]> = {
  load: ["Load"],
  chain: ["Load", "Transform", "Publish"],
  transform: ["Transform"],
  publish: ["Publish"],
};

const PLANNED_TIME = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const listeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleTick() {
  clockTimer = setTimeout(
    () => {
      clockTimer = undefined;
      if (listeners.size) scheduleTick();
      for (const listener of listeners) listener();
    },
    MINUTE - (Date.now() % MINUTE),
  );
}

function subscribeClock(listener: () => void) {
  listeners.add(listener);
  if (clockTimer === undefined) scheduleTick();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearTimeout(clockTimer);
      clockTimer = undefined;
    }
  };
}

function clockSnapshot() {
  return Math.floor(Date.now() / MINUTE) * MINUTE;
}

export function useScheduleClock() {
  return useSyncExternalStore(subscribeClock, clockSnapshot, clockSnapshot);
}

/** A planned moment in the reader's zone, with UTC on hover. */
export function PlannedTime({ value }: { value: string }) {
  const zone = readerZone();
  return (
    <time dateTime={value} title={`${stampIn(value, "UTC")} UTC`}>
      {stampIn(value, zone)} {zoneName(zone, Date.parse(value))}
    </time>
  );
}

export function cadence(schedule: Schedule) {
  const minutes = schedule.daily_minutes;
  if (!minutes?.length) return "Cron schedule";
  if (schedule.active_dates)
    return `${String(minutes.length)} ${minutes.length === 1 ? "run" : "runs"} on scheduled days`;
  if (minutes.length === 1) return "Daily";
  const first = minutes[0] ?? 0;
  const interval = 1440 / minutes.length;
  if (minutes.every((minute, index) => minute === first + interval * index)) {
    if (interval === 60) return "Hourly";
    if (interval > 60 && interval % 60 === 0)
      return `Every ${String(interval / 60)} hours`;
    if (interval === 1) return "Every minute";
    if (interval < 60) return `Every ${String(interval)} minutes`;
  }
  return `${String(minutes.length)} times per day`;
}

function plannedTimes(schedule: Schedule, after: number): string[] {
  const upcoming = new Set(
    schedule.upcoming.map(Date.parse).filter((timestamp) => timestamp > after),
  );
  const minutes = schedule.daily_minutes;
  if (minutes?.length && upcoming.size < 4) {
    const midnight = Math.floor(after / DAY) * DAY;
    const dates = schedule.active_dates
      ? schedule.active_dates.map((day) => Date.parse(`${day}T00:00:00Z`))
      : Array.from({ length: 5 }, (_, index) => midnight + index * DAY);
    for (const day of dates) {
      if (day < midnight) continue;
      for (const minute of minutes) {
        const timestamp = day + minute * MINUTE;
        if (timestamp > after) upcoming.add(timestamp);
        if (upcoming.size >= 4) break;
      }
      if (upcoming.size >= 4) break;
    }
  }
  return [...upcoming]
    .sort((left, right) => left - right)
    .slice(0, 4)
    .map((timestamp) => new Date(timestamp).toISOString());
}

function JobSequence({ job }: { job: Schedule["job"] }) {
  return (
    <span
      aria-label="Job sequence"
      className="flex flex-wrap items-center gap-2 font-medium"
    >
      {JOB_STEPS[job].map((step, index) => (
        <span key={step} className="flex items-center gap-2">
          {index > 0 && (
            <ArrowRight
              size={13}
              aria-hidden="true"
              className="text-ink-muted"
            />
          )}
          {step}
        </span>
      ))}
    </span>
  );
}

/** The next planned run across a pipeline's schedules, if one is known. */
export function nextRun(
  schedules: ScheduleList,
  after: number,
): string | undefined {
  return schedules
    .flatMap((schedule) => plannedTimes(schedule, after))
    .sort()[0];
}

/** How often a pipeline refreshes, in words. */
export function scheduleCadence(schedules: ScheduleList): string {
  const [first] = schedules;
  if (!first) return "No schedule configured";
  if (schedules.length === 1) return cadence(first);
  return `${String(schedules.length)} schedules`;
}

const STAGES: Stage[] = ["Load", "Transform", "Publish"];
export const STAGE_CLASS = {
  Load: "refresh-load",
  Transform: "refresh-transform",
  Publish: "refresh-publish",
} satisfies Record<Stage, string>;
const STAGE_NOTE = {
  Load: "dlt fills the raw tables",
  Transform: "dbt rebuilds the models",
  Publish: "anfra reads the new marts",
} satisfies Record<Stage, string>;

type Mark = { minute: number; stages: Stage[]; past: boolean; next: boolean };

/** Today's planned runs in UTC, the stages each runs, and which comes next. */
function dayMarks(schedules: ScheduleList, now: number): Mark[] {
  const midnight = Math.floor(now / DAY) * DAY;
  const today = new Date(midnight).toISOString().slice(0, 10);
  const runs = schedules.flatMap((schedule) => {
    const minutes = schedule.daily_minutes?.length
      ? schedule.active_dates && !schedule.active_dates.includes(today)
        ? []
        : schedule.daily_minutes
      : schedule.upcoming
          .map(Date.parse)
          .filter((time) => time >= midnight && time < midnight + DAY)
          .map((time) => Math.floor((time - midnight) / MINUTE));
    return minutes.map((minute) => ({ minute, job: schedule.job }));
  });
  // More than 96 runs a day draw as one mark per quarter hour.
  const quarter = runs.length > 96;
  const marks = new Map<number, Set<Stage>>();
  for (const { minute, job } of runs) {
    const at = quarter ? Math.floor(minute / 15) * 15 : minute;
    const stages = marks.get(at) ?? new Set<Stage>();
    for (const stage of JOB_STEPS[job]) stages.add(stage);
    marks.set(at, stages);
  }
  const nowMinute = (now - midnight) / MINUTE;
  const ordered = [...marks.entries()].sort(([left], [right]) => left - right);
  const next = ordered.find(([minute]) => minute >= nowMinute)?.[0];
  return ordered.map(([minute, stages]) => ({
    minute,
    stages: STAGES.filter((stage) => stages.has(stage)),
    past: minute < nowMinute,
    next: minute === next,
  }));
}

/** Places a mark along the day through the CSSOM; the CSP refuses style attributes. */
export const placeAt =
  (percent: number, width?: number) => (element: HTMLElement | null) => {
    element?.style.setProperty("--x", `${String(percent)}%`);
    if (width !== undefined)
      element?.style.setProperty("--w", `${String(width)}%`);
  };

export const dayPercent = (minute: number) => (minute / 1440) * 100;

export function StageLegend() {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-ink-secondary">
      {STAGES.map((stage) => (
        <span key={stage} className="me-3 inline-flex items-center gap-2">
          <span
            className={`refresh-stage ${STAGE_CLASS[stage]}`}
            aria-hidden="true"
          />
          <span>
            {stage} <span className="text-ink-muted">{STAGE_NOTE[stage]}</span>
          </span>
        </span>
      ))}
    </p>
  );
}

function TrackAxis({ now, labelled }: { now: number; labelled: boolean }) {
  const minute = Math.floor((now % DAY) / MINUTE);
  return (
    <div
      className={
        labelled ? "refresh-row refresh-axis-row" : "refresh-row-single"
      }
      aria-hidden="true"
    >
      {labelled && <span />}
      <div className="refresh-axis text-meta">
        {[0, 6, 12, 18, 24].map((hour) => (
          <span key={hour} ref={placeAt((hour / 24) * 100)}>
            {String(hour).padStart(2, "0")}:00
          </span>
        ))}
        <span className="refresh-now-label" ref={placeAt(dayPercent(minute))}>
          Now
        </span>
      </div>
    </div>
  );
}

function RefreshTrack({
  name,
  schedules,
  now,
}: {
  name: string;
  schedules: ScheduleList;
  now: number;
}) {
  const marks = dayMarks(schedules, now);
  const next = nextRun(schedules, now);
  const wide = marks.length <= 6;
  const description = `${name} refreshes ${scheduleCadence(schedules).toLowerCase()}; ${
    marks.length
      ? `${String(marks.length)} ${marks.length === 1 ? "run" : "runs"} today`
      : "no run today"
  }${next ? `, next ${PLANNED_TIME.format(new Date(next))} UTC` : ""}`;
  return (
    <div
      className="refresh-track"
      role="img"
      aria-label={description}
      data-refresh-track={name}
    >
      {marks.map((mark) => (
        <span
          key={mark.minute}
          ref={placeAt(dayPercent(mark.minute), wide ? 2 : undefined)}
          className={[
            "refresh-run",
            mark.past && "refresh-run-past",
            mark.next && "refresh-run-next",
          ]
            .filter(Boolean)
            .join(" ")}
          data-next={mark.next ? "true" : undefined}
          title={`${String(Math.floor(mark.minute / 60)).padStart(2, "0")}:${String(mark.minute % 60).padStart(2, "0")} UTC: ${mark.stages.join(", then ").toLowerCase()}`}
        >
          {(wide ? mark.stages : mark.stages.slice(0, 1)).map((stage) => (
            <span key={stage} className={STAGE_CLASS[stage]} />
          ))}
        </span>
      ))}
      <span
        className="refresh-now"
        ref={placeAt(dayPercent((now % DAY) / MINUTE))}
      />
    </div>
  );
}

/** Every pipeline on one 24-hour UTC track, with the time now as a line. */
export function TodaysRefreshes({ sources }: { sources: readonly Source[] }) {
  const now = useScheduleClock();
  // Nine bars that all say the same help no one: say it once.
  if (
    sources.every(
      ({ refresh_schedules }) =>
        refresh_schedules === undefined || refresh_schedules.length === 0,
    ) &&
    sources.some(({ refresh_schedules }) => refresh_schedules !== undefined)
  )
    return (
      <section
        aria-labelledby="todays-refreshes"
        className="min-w-0 rounded-card border border-border px-4 py-3 sm:px-5"
      >
        <h2 id="todays-refreshes" className="section-title mb-2">
          Today's refreshes
        </h2>
        <p className="text-ink-secondary">
          Nothing is scheduled. Runs start by hand.
        </p>
      </section>
    );
  return (
    <section
      aria-labelledby="todays-refreshes"
      className="min-w-0 rounded-card border border-border px-4 py-3 sm:px-5"
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="todays-refreshes" className="section-title">
          Today's refreshes
        </h2>
        <span className="text-meta text-ink-muted">UTC</span>
      </div>
      <div className="refresh-tracks">
        <StageLegend />
        <TrackAxis now={now} labelled />
        {sources.map((source) => {
          const name = source.label ?? readable(source.name);
          const schedules = source.refresh_schedules ?? [];
          return (
            <div key={source.id} className="refresh-row">
              <span className="grid min-w-0">
                <Link
                  to="/catalog/data-sources/$source"
                  params={{ source: source.id }}
                  className="link wrap-anywhere font-medium pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
                >
                  {name}
                </Link>
                <span className="text-meta text-ink-muted">
                  {source.refresh_schedules === undefined
                    ? "No schedule published"
                    : scheduleCadence(schedules)}
                </span>
              </span>
              <RefreshTrack name={name} schedules={schedules} now={now} />
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-meta text-ink-muted">
        Each mark is a planned run; the outlined one is next. Marks show which
        stages a run includes, not how long each takes.
      </p>
    </section>
  );
}

export function SourceScheduleSummary({
  schedules,
}: {
  schedules: ScheduleList;
}) {
  const after = useScheduleClock();
  if (!schedules.length)
    return (
      <span className="text-meta text-ink-muted">No schedule configured</span>
    );
  const upcoming = nextRun(schedules, after);
  const example = schedules.every((schedule) => schedule.example);
  return (
    <span>
      {example && "Example: "}
      {scheduleCadence(schedules)}
      {upcoming && (
        <>
          {" · next "}
          <PlannedTime value={upcoming} />
        </>
      )}
    </span>
  );
}

function ScheduleHeading({ children }: { children: string }) {
  return (
    <h2 className="section-title flex items-center gap-2">
      <CalendarClock
        size={16}
        aria-hidden="true"
        className="shrink-0 text-accent"
      />
      {children}
    </h2>
  );
}

export function SourceSchedules({
  name,
  schedules,
}: {
  name?: string;
  schedules: ScheduleList;
}) {
  const after = useScheduleClock();
  return (
    <section aria-label="Refresh schedules" className="min-w-0">
      <ScheduleHeading>Refresh schedule</ScheduleHeading>
      {schedules.length > 0 && (
        <div className="refresh-tracks mt-2 rounded-card border border-border px-4 py-3">
          <StageLegend />
          <TrackAxis now={after} labelled={false} />
          <RefreshTrack
            name={name ?? "This pipeline"}
            schedules={schedules}
            now={after}
          />
        </div>
      )}
      {schedules.length ? (
        <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
          {schedules.map((schedule) => {
            const upcoming = plannedTimes(schedule, after);
            return (
              <li
                key={`${schedule.job}:${schedule.cron}`}
                className="min-w-0 px-4 py-3"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <JobSequence job={schedule.job} />
                  <span className="text-meta text-ink-muted">
                    {schedule.example && "Example · "}
                    {cadence(schedule)}
                    {" · "}
                    <code title="Cron expression">{schedule.cron}</code>{" "}
                    {schedule.timezone}
                  </span>
                </div>
                {upcoming.length ? (
                  <dl className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-meta">
                    <dt className="text-ink-muted">
                      {schedule.example
                        ? "Example upcoming runs"
                        : "Upcoming runs"}
                    </dt>
                    {upcoming.map((date) => (
                      <dd key={date}>
                        <PlannedTime value={date} />
                      </dd>
                    ))}
                  </dl>
                ) : (
                  <p className="mt-2 text-meta text-ink-muted">
                    No upcoming runs are available.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-2 text-meta text-ink-muted">No schedule configured</p>
      )}
    </section>
  );
}
