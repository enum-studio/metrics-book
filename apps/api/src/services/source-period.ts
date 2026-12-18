import { z } from "zod";

/**
 * The period a data-sources read looks at, and the arithmetic over it: the
 * days in the reader's zone, the runs the schedule planned, the plain-words
 * summary of a schedule, and whether a pipeline is behind it. Pure functions,
 * so the screen and the CLI read the same numbers from one answer.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const PERIOD_MAX_DAYS = 93;
/** Planned instants are listed (not only counted) up to this many days. */
export const PLANNED_LIST_DAYS = 2;
export const PLANNED_LIST_LIMIT = 1440;
/** A scheduled run counts as missed once this long has passed with no run. */
export const MISSED_AFTER_MS = 30 * MINUTE;
const LOOKBACK_DAYS = 35;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "Use YYYY-MM-DD.");
const validDate = (value: string) =>
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const validZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** The query of the sources read; no field at all means today. */
export const sourcesPeriodQuery = z
  .strictObject({
    since: date.optional(),
    until: date.optional(),
    day: date.optional(),
    tz: z.string().min(1).max(64).optional(),
  })
  .refine(
    ({ day, since, until }) => day === undefined || (!since && !until),
    "Use day, or since and until, not both.",
  )
  .refine(({ since, until }) => !(until && !since), "Give since with until.")
  .refine(
    ({ day, since, until }) =>
      [day, since, until].every(
        (value) => value === undefined || validDate(value),
      ),
    "Use a real calendar date.",
  )
  .refine(
    ({ tz }) => tz === undefined || validZone(tz),
    "Use an IANA time zone such as Europe/Copenhagen.",
  )
  .refine(
    ({ since, until }) => !since || !until || since <= until,
    "since is after until.",
  )
  .refine(
    ({ since, until }) =>
      !since ||
      !until ||
      (Date.parse(`${until}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) /
        DAY <
        PERIOD_MAX_DAYS,
    `A period is at most ${String(PERIOD_MAX_DAYS)} days.`,
  );
export type SourcesPeriodQuery = z.infer<typeof sourcesPeriodQuery>;

export type PeriodDay = { date: string; start: number; end: number };
export type Period = {
  since: number;
  until: number;
  tz: string;
  days: PeriodDay[];
};

function zoneOffset(instant: number, tz: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(instant))
      .map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The instant a calendar date starts in a zone (daylight saving included). */
export function dayStart(value: string, tz: string): number {
  const nominal = Date.parse(`${value}T00:00:00Z`);
  let guess = nominal;
  for (let step = 0; step < 3; step += 1)
    guess = nominal - zoneOffset(guess, tz);
  return guess;
}

const addDays = (value: string, days: number) =>
  new Date(Date.parse(`${value}T00:00:00Z`) + days * DAY)
    .toISOString()
    .slice(0, 10);

export const localDate = (instant: number, tz: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));

export function resolvePeriod(query: SourcesPeriodQuery, now: number): Period {
  const tz = query.tz ?? "UTC";
  const first = query.day ?? query.since ?? localDate(now, tz);
  const last = query.day ?? query.until ?? first;
  const days: PeriodDay[] = [];
  for (let day = first; day <= last; day = addDays(day, 1))
    days.push({
      date: day,
      start: dayStart(day, tz),
      end: dayStart(addDays(day, 1), tz),
    });
  return {
    since: days[0]?.start ?? now,
    until: days.at(-1)?.end ?? now,
    tz,
    days,
  };
}

export type Schedule = {
  job: "load" | "chain" | "transform" | "publish";
  cron: string;
  timezone: "UTC";
  upcoming: string[];
  daily_minutes?: number[] | undefined;
  active_dates?: string[] | undefined;
  example: boolean;
};

/** Planned instants of a schedule in [start, end): UTC minutes on its days. */
export function plannedIn(
  schedule: Schedule,
  start: number,
  end: number,
): number[] {
  const minutes = schedule.daily_minutes;
  if (!minutes?.length)
    return schedule.upcoming
      .map(Date.parse)
      .filter((time) => time >= start && time < end);
  const planned: number[] = [];
  for (let day = Math.floor(start / DAY) * DAY; day < end; day += DAY) {
    if (
      schedule.active_dates &&
      !schedule.active_dates.includes(new Date(day).toISOString().slice(0, 10))
    )
      continue;
    for (const minute of minutes) {
      const time = day + minute * MINUTE;
      if (time >= start && time < end) planned.push(time);
    }
  }
  return planned;
}

const LOADS = new Set(["load", "chain"]);
export const loadsPipelines = (job: Schedule["job"]) => LOADS.has(job);

const STAGES = {
  load: ["load"],
  chain: ["load", "transform", "publish"],
  transform: ["transform"],
  publish: ["publish"],
} as const;
export const stagesOf = (job: Schedule["job"]) => [...STAGES[job]];

const two = (value: number) => String(value).padStart(2, "0");
const clock = (minute: number) =>
  `${two(Math.floor(minute / 60))}:${two(minute % 60)}`;
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function dayWords(cron: string): string {
  const [, , dayOfMonth, month, dayOfWeek] = cron.trim().split(/\s+/u);
  if (dayOfMonth === "*" && month === "*" && dayOfWeek === "*")
    return "Every day";
  if (dayOfMonth === "*" && month === "*" && dayOfWeek) {
    if (dayOfWeek === "1-5") return "On weekdays";
    if (dayOfWeek === "0,6" || dayOfWeek === "6,0") return "At weekends";
    const days = dayOfWeek
      .split(",")
      .map((part) => WEEKDAYS[Number(part) % 7])
      .filter((name): name is string => name !== undefined);
    if (days.length && /^[\d,]+$/u.test(dayOfWeek))
      return `Every ${days.join(" and ")}`;
  }
  if (month === "*" && dayOfWeek === "*" && /^\d+$/u.test(dayOfMonth ?? ""))
    return `On day ${String(Number(dayOfMonth))} of every month`;
  return "On the days the schedule names";
}

/** "Every day at 02:00 UTC": the cadence of one schedule in plain words. */
export function describeSchedule(schedule: Schedule): string {
  const minutes = schedule.daily_minutes;
  if (!minutes?.length) return `On the schedule ${schedule.cron}`;
  const days = dayWords(schedule.cron);
  if (minutes.length === 1) return `${days} at ${clock(minutes[0] ?? 0)} UTC`;
  const gap = (minutes[1] ?? 0) - (minutes[0] ?? 0);
  const even =
    gap > 0 &&
    1440 % gap === 0 &&
    minutes.length === 1440 / gap &&
    minutes.every(
      (minute, index) => minute === (minutes[0] ?? 0) + gap * index,
    );
  if (even) {
    const every =
      gap === 1
        ? "Every minute"
        : gap < 60
          ? `Every ${String(gap)} minutes`
          : gap === 60
            ? "Every hour"
            : gap % 60 === 0
              ? `Every ${String(gap / 60)} hours`
              : `Every ${String(gap)} minutes`;
    const from =
      gap >= 60 && (minutes[0] ?? 0) !== 0
        ? ` from ${clock(minutes[0] ?? 0)} UTC`
        : "";
    return days === "Every day"
      ? every + from
      : `${days}, ${every.toLowerCase()}${from}`;
  }
  const listed = minutes.slice(0, 4).map(clock).join(", ");
  return `${days} at ${listed}${minutes.length > 4 ? ", and more" : ""} UTC`;
}

export type Freshness = {
  state: "fresh" | "late" | "never" | "unscheduled";
  last_success_at: string | null;
  age_seconds: number | null;
  /** The planned load the newest good load should have reached. */
  expected_after: string | null;
  /** How long after a planned load a pipeline may stay behind. */
  grace_seconds: number | null;
};

/** The wait after a planned load before a pipeline counts as behind. */
function graceFor(schedules: Schedule[], planned: number): number {
  const loads = schedules.filter((schedule) => loadsPipelines(schedule.job));
  const times = loads
    .flatMap((schedule) =>
      plannedIn(schedule, planned - DAY * 2, planned + DAY * 2),
    )
    .sort((left, right) => left - right);
  const before = times.filter((time) => time < planned).at(-1);
  const after = times.find((time) => time > planned);
  const gaps = [
    before === undefined ? undefined : planned - before,
    after === undefined ? undefined : after - planned,
  ].filter((gap): gap is number => gap !== undefined);
  const gap = gaps.length ? Math.min(...gaps) : DAY;
  return Math.min(2 * 60 * MINUTE, Math.max(15 * MINUTE, gap / 4));
}

export function freshnessOf(
  schedules: Schedule[] | undefined,
  lastSuccess: string | null,
  now: number,
): Freshness {
  const age =
    lastSuccess === null
      ? null
      : Math.max(0, Math.round((now - Date.parse(lastSuccess)) / 1000));
  const none = { expected_after: null, grace_seconds: null };
  if (lastSuccess === null)
    return {
      state: "never",
      last_success_at: null,
      age_seconds: null,
      ...none,
    };
  const loads = (schedules ?? []).filter(
    (schedule) => !schedule.example && loadsPipelines(schedule.job),
  );
  if (!loads.length)
    return {
      state: "unscheduled",
      last_success_at: lastSuccess,
      age_seconds: age,
      ...none,
    };
  const latest = Math.max(
    ...loads.flatMap((schedule) =>
      plannedIn(schedule, now - LOOKBACK_DAYS * DAY, now + 1),
    ),
    Number.NEGATIVE_INFINITY,
  );
  if (!Number.isFinite(latest))
    return {
      state: "fresh",
      last_success_at: lastSuccess,
      age_seconds: age,
      ...none,
    };
  const grace = graceFor(loads, latest);
  const late = now > latest + grace && Date.parse(lastSuccess) < latest;
  return {
    state: late ? "late" : "fresh",
    last_success_at: lastSuccess,
    age_seconds: age,
    expected_after: new Date(latest).toISOString(),
    grace_seconds: Math.round(grace / 1000),
  };
}

export type LeanRun = {
  job: string;
  trigger: string;
  started_at: number;
  status: string;
  rows: number;
};

export type DayCounts = {
  date: string;
  start: string;
  end: string;
  runs: number;
  passed: number;
  failed: number;
  skipped: number;
  planned: number;
  missed: number;
  rows_loaded: number;
};

/**
 * Per day: what ran and what was planned. A planned load is missed when no
 * scheduled run of its job started within MISSED_AFTER_MS of it, once that
 * long has passed.
 */
export function dayCounts(
  period: Period,
  runs: LeanRun[],
  schedules: Schedule[],
  now: number,
): {
  days: DayCounts[];
  planned: { at: string; job: string; missed: boolean }[];
} {
  const loads = schedules.filter(
    (schedule) => !schedule.example && loadsPipelines(schedule.job),
  );
  const planned = loads
    .flatMap((schedule) =>
      plannedIn(schedule, period.since, period.until).map((at) => ({
        at,
        job: schedule.job,
      })),
    )
    .sort((left, right) => left.at - right.at);
  const used = new Set<LeanRun>();
  const checked = planned.map((entry) => {
    const run = runs.find(
      (candidate) =>
        !used.has(candidate) &&
        candidate.trigger === "schedule" &&
        candidate.job === entry.job &&
        candidate.started_at >= entry.at - 2 * MINUTE &&
        candidate.started_at < entry.at + MISSED_AFTER_MS,
    );
    if (run) used.add(run);
    return { ...entry, missed: !run && now >= entry.at + MISSED_AFTER_MS };
  });
  const days = period.days.map((day) => {
    const inDay = runs.filter(
      (run) => run.started_at >= day.start && run.started_at < day.end,
    );
    const plannedInDay = checked.filter(
      (entry) => entry.at >= day.start && entry.at < day.end,
    );
    return {
      date: day.date,
      start: new Date(day.start).toISOString(),
      end: new Date(day.end).toISOString(),
      runs: inDay.length,
      passed: inDay.filter((run) => run.status === "passed").length,
      failed: inDay.filter((run) => run.status === "failed").length,
      skipped: inDay.filter((run) => run.status === "skipped").length,
      planned: plannedInDay.length,
      missed: plannedInDay.filter((entry) => entry.missed).length,
      rows_loaded: inDay.reduce((total, run) => total + run.rows, 0),
    };
  });
  const listed =
    period.days.length <= PLANNED_LIST_DAYS
      ? checked.slice(0, PLANNED_LIST_LIMIT)
      : [];
  return {
    days,
    planned: listed.map((entry) => ({
      at: new Date(entry.at).toISOString(),
      job: entry.job,
      missed: entry.missed,
    })),
  };
}
