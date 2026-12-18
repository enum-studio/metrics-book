import { ArrowRight, CalendarClock } from "lucide-react";
import { useSyncExternalStore } from "react";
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

/** Every planned load between two instants, earliest first. */
export function plannedWithin(
  schedules: ScheduleList,
  start: number,
  end: number,
): number[] {
  const times = new Set<number>();
  for (const schedule of schedules) {
    if (schedule.loads_pipelines === false) continue;
    for (const at of schedule.upcoming.map(Date.parse)) times.add(at);
    for (
      let day = Math.floor(start / DAY) * DAY;
      schedule.daily_minutes?.length && day < end;
      day += DAY
    ) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (schedule.active_dates && !schedule.active_dates.includes(date))
        continue;
      for (const minute of schedule.daily_minutes)
        times.add(day + minute * MINUTE);
    }
  }
  return [...times]
    .filter((at) => at >= start && at < end)
    .sort((left, right) => left - right);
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

export function SourceSchedules({ schedules }: { schedules: ScheduleList }) {
  const after = useScheduleClock();
  return (
    <section aria-label="Refresh schedules" className="min-w-0">
      <ScheduleHeading>Refresh schedule</ScheduleHeading>
      {schedules.length ? (
        <ul className="mt-2 divide-y divide-border rounded-card border border-border">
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
