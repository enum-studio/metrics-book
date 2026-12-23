import { INPUT_BEHIND_HOURS } from "./page-freshness.js";
import { z } from "zod";

/**
 * The period a data-sources read looks at, and the arithmetic over it: the
 * days in the reader's zone, the runs the schedule planned, the plain-words
 * summary of a schedule, and whether a pipeline is behind it. Pure functions,
 * so the screen and the CLI read the same numbers from one answer.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** One request reads at most this many days, and starts at most this far back. */
export const PERIOD_MAX_DAYS = 31;
export const PERIOD_MAX_BACK_DAYS = 400;
/** Planned instants are listed (not only counted) up to this many days. */
export const PLANNED_LIST_DAYS = 2;
export const PLANNED_LIST_LIMIT = 1440;
/** A run started this long before its planned time still counts as that run. */
const EARLY_MS = 2 * MINUTE;
/** A run this long after its planned time still counts as that run. */
const LATEST_MATCH_MS = 120 * MINUTE;
const LOOKBACK_DAYS = 35;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "Use YYYY-MM-DD.");
const validDate = (value: string) =>
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/u;
/** The runtime's own IANA names; a name only the runtime knows as an alias also passes. */
export function validZone(zone: string): boolean {
  if (zone === "UTC" || zoneNames().has(zone)) return true;
  if (!ZONE_NAME.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
let names: Set<string> | undefined;
function zoneNames(): Set<string> {
  names ??= new Set(Intl.supportedValuesOf("timeZone"));
  return names;
}

function distance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1)
      next[j] = Math.min(
        (next[j - 1] ?? 0) + 1,
        (row[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    row = next;
  }
  return row[right.length] ?? 0;
}

/** The nearest IANA zone to a mistyped one, or UTC when none is close. */
export function nearestZone(zone: string): string {
  const wanted = zone.toLowerCase();
  let best = "UTC";
  let bestDistance = Math.max(3, Math.floor(wanted.length / 4));
  for (const candidate of zoneNames()) {
    const apart = distance(wanted, candidate.toLowerCase());
    if (apart < bestDistance) {
      best = candidate;
      bestDistance = apart;
    }
  }
  return best;
}

/**
 * The query of the sources read; no field at all means today. The shape is
 * checked here; what a period may span is `periodRefusal`, which says which
 * field to change and a value that passes.
 */
export const sourcesPeriodQuery = z.strictObject({
  since: date.optional(),
  until: date.optional(),
  day: date.optional(),
  tz: z.string().min(1).max(64).optional(),
});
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

export const addDays = (value: string, days: number) =>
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

export type PeriodRefusal = {
  field: string;
  value: string;
  rule: string;
  suggestion: string;
};

/** Why a period is refused, with a value that passes; null when it is fine. */
export function periodRefusal(
  query: SourcesPeriodQuery,
  now: number,
): PeriodRefusal | null {
  const { day, since, until } = query;
  if (day && (since || until))
    return {
      field: "day",
      value: day,
      rule: "Use day, or since and until, not both.",
      suggestion: `Send day=${day} alone, or since and until without day.`,
    };
  if (until && !since)
    return {
      field: "until",
      value: until,
      rule: "Give since with until.",
      suggestion: `Send since=${until}&until=${until} for that one day.`,
    };
  for (const [field, value] of [
    ["day", day],
    ["since", since],
    ["until", until],
  ] as const)
    if (value !== undefined && !validDate(value))
      return {
        field,
        value,
        rule: "Use a real calendar date.",
        suggestion: `Write ${field} as YYYY-MM-DD, such as ${localDate(now, "UTC")}.`,
      };
  const { tz } = query;
  if (tz !== undefined && !validZone(tz))
    return {
      field: "tz",
      value: tz,
      rule: "Use an IANA time zone such as Europe/Copenhagen.",
      suggestion: `Send tz=${nearestZone(tz)}.`,
    };
  const zone = tz ?? "UTC";
  const first = day ?? since;
  const last = day ?? until ?? first;
  if (first && last && first > last)
    return {
      field: "since",
      value: first,
      rule: "since is after until.",
      suggestion: `Send since=${last} and until=${first}.`,
    };
  const earliest = addDays(localDate(now, zone), -PERIOD_MAX_BACK_DAYS);
  if (first && first < earliest)
    return {
      field: day ? "day" : "since",
      value: first,
      rule: `A period starts at most ${String(PERIOD_MAX_BACK_DAYS)} days back.`,
      suggestion: `Start on ${earliest} or later.`,
    };
  if (
    first &&
    last &&
    (Date.parse(last) - Date.parse(first)) / DAY >= PERIOD_MAX_DAYS
  )
    return {
      field: "until",
      value: last,
      rule: `A period is at most ${String(PERIOD_MAX_DAYS)} days.`,
      suggestion: `Send until=${addDays(first, PERIOD_MAX_DAYS - 1)} or earlier.`,
    };
  return null;
}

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

/** The wall clock and zone name of a UTC minute of the day, on the day `now` falls in. */
function localClock(minute: number, tz: string, now: number) {
  const instant = Math.floor(now / DAY) * DAY + minute * MINUTE;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    day: "numeric",
  }).formatToParts(new Date(instant));
  const part = (type: string) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return {
    clock: `${part("hour")}:${part("minute")}`,
    zone: part("timeZoneName"),
    day: Number(part("day")),
    utcDay: new Date(instant).getUTCDate(),
  };
}

/**
 * "Every day at 03:00 CET (02:00 UTC)": one schedule's cadence in plain words,
 * in the reader's time first and UTC second. A cadence of whole gaps ("every 6
 * hours") needs no zone.
 */
export function describeSchedule(
  schedule: Schedule,
  tz = "UTC",
  now = Date.now(),
): string {
  const minutes = schedule.daily_minutes;
  if (!minutes?.length) return `On the schedule ${schedule.cron}`;
  const days = dayWords(schedule.cron);
  const at = (listed: number[], more: boolean) => {
    const local = listed.map((minute) => localClock(minute, tz, now));
    const utc = listed.map(clock).join(", ");
    const tail = more ? ", and more" : "";
    const first = local[0];
    if (tz === "UTC" || !first)
      return `${local.map((entry) => entry.clock).join(", ")}${tail} UTC`;
    const shifted = local.some((entry) => entry.day !== entry.utcDay);
    return `${local.map((entry) => entry.clock).join(", ")}${tail} ${first.zone} (${utc}${tail} UTC)${shifted ? ", on the UTC days" : ""}`;
  };
  if (minutes.length === 1) return `${days} at ${at([minutes[0] ?? 0], false)}`;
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
        ? ` from ${at([minutes[0] ?? 0], false)}`
        : "";
    return days === "Every day"
      ? every + from
      : `${days}, ${every.toLowerCase()}${from}`;
  }
  return `${days} at ${at(minutes.slice(0, 4), minutes.length > 4)}`;
}

export type Freshness = {
  /** `copy`: declared a one-time copy, so its age is no fault. `quiet`: its loads pass and read nothing. */
  state:
    | "fresh"
    | "late"
    | "loading"
    | "never"
    | "unscheduled"
    | "failed"
    | "copy"
    | "quiet";
  last_success_at: string | null;
  age_seconds: number | null;
  /** The newest planned load whose grace has passed: the newest good load should have reached it. */
  expected_after: string | null;
  /** How long after a planned load a pipeline may stay behind. */
  grace_seconds: number | null;
  /** The run whose load of this pipeline failed last, while that is its latest. */
  failed_run_id: string | null;
  /** When that run started. */
  failed_at: string | null;
  /** When the run that is loading the pipeline now started. */
  loading_since: string | null;
  /** When rows last came, for `quiet` only. */
  no_new_rows_since?: string;
};

/** What the catalog and the run history say of a pipeline beside its loads. */
export type Standing = {
  /** False when the warehouse holds no table a row ever reached. */
  loaded: boolean;
  /** Its pipeline.yml says it is a one-time copy. */
  copy: boolean;
  /** When rows last came, while its newest load read nothing; else null. */
  silentSince: string | null;
};

/** A load that reads nothing is news only once a day's load would have shown. */
const QUIET_AFTER = INPUT_BEHIND_HOURS * 60 * MINUTE;

/** The grace for a planned load whose nearest planned times are known. */
function graceAround(before: number, planned: number, after: number): number {
  const gap = Math.min(planned - before, after - planned);
  return Math.min(2 * 60 * MINUTE, Math.max(15 * MINUTE, gap / 4));
}

/** The wait after a planned load before a pipeline counts as behind. */
export function graceFor(schedules: Schedule[], planned: number): number {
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
  latest: { status: string; run_id: string; at: string } | null = null,
  loadingSince: string | null = null,
  { loaded, copy, silentSince }: Standing = {
    loaded: true,
    copy: false,
    silentSince: null,
  },
): Freshness {
  const age =
    lastSuccess === null
      ? null
      : Math.max(0, Math.round((now - Date.parse(lastSuccess)) / 1000));
  const base = {
    last_success_at: lastSuccess,
    age_seconds: age,
    expected_after: null,
    grace_seconds: null,
    failed_run_id: null,
    failed_at: null,
    loading_since: loadingSince,
  };
  // A load that failed is the news, whatever the schedule says: Late is for a
  // pipeline nothing loaded.
  if (latest?.status === "failed")
    return {
      ...base,
      state: "failed",
      failed_run_id: latest.run_id,
      failed_at: latest.at,
    };
  // A load that passed without a row, such as one that waits for its login, has
  // not loaded the source.
  if (lastSuccess === null || !loaded)
    return {
      ...base,
      last_success_at: null,
      age_seconds: null,
      state: loadingSince ? "loading" : "never",
    };
  if (copy) return { ...base, state: "copy" };
  const onTime = (state: "fresh" | "unscheduled") =>
    silentSince !== null && now - Date.parse(silentSince) >= QUIET_AFTER
      ? { state: "quiet" as const, no_new_rows_since: silentSince }
      : { state };
  const loads = (schedules ?? []).filter(
    (schedule) => !schedule.example && loadsPipelines(schedule.job),
  );
  if (!loads.length) return { ...base, ...onTime("unscheduled") };
  // Judged by the newest planned load whose own grace has passed. The newest of
  // all would give every new one a fresh grace, so a pipeline planned each hour
  // would look on time for the first minutes of every hour, however long dead.
  const past = loads
    .flatMap((schedule) =>
      plannedIn(schedule, now - LOOKBACK_DAYS * DAY, now + 1),
    )
    .sort((left, right) => right - left);
  const due = past.find((time) => now > time + graceFor(loads, time));
  if (due === undefined) return { ...base, ...onTime("fresh") };
  const grace = graceFor(loads, due);
  const late = Date.parse(lastSuccess) < due;
  return {
    ...base,
    ...(!late
      ? onTime("fresh")
      : { state: loadingSince ? ("loading" as const) : ("late" as const) }),
    expected_after: new Date(due).toISOString(),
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
 * scheduled run of its job has started for it (from two minutes before it
 * until the next planned time, at most two hours), once the same grace that
 * makes a pipeline Late has passed. `countsSince` is the oldest run's start
 * when the runs were cut there: a load planned before it is not called missed,
 * since its run may be among those left out. `firstRun` is the start of the
 * pipeline's first run ever, null when it has none: a past time before it is no
 * planned load, unless that run is the one it planned, since nothing was set up
 * to miss it.
 *
 * Known limit: the schedules are today's, for past days too. After a change
 * from nightly to hourly, earlier days show hourly loads that did not run.
 */
export function dayCounts(
  period: Period,
  runs: LeanRun[],
  schedules: Schedule[],
  now: number,
  countsSince: number | null = null,
  firstRun: number | null = Number.NEGATIVE_INFINITY,
): {
  days: DayCounts[];
  planned: { at: string; job: string; missed: boolean; ran: boolean }[];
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
  // Each planned time's grace comes from its neighbours in this plan, found
  // once; only the first and last time look outside the period. A month of
  // every-minute loads stays one sort and one pass, not one plan per load.
  const distinct = [...new Set(planned.map((entry) => entry.at))];
  const neighbours = new Map<number, number>();
  distinct.forEach((at, index) => {
    const before = distinct[index - 1];
    const after = distinct[index + 1];
    neighbours.set(
      at,
      before === undefined || after === undefined
        ? graceFor(loads, at)
        : graceAround(before, at, after),
    );
  });
  // Scheduled runs by job, oldest first, so a planned time finds its run by
  // bisection instead of scanning every run.
  const scheduled = new Map<string, LeanRun[]>();
  for (const run of [...runs].sort((a, b) => a.started_at - b.started_at))
    if (run.trigger === "schedule")
      scheduled.set(run.job, [...(scheduled.get(run.job) ?? []), run]);
  const used = new Set<LeanRun>();
  const matched = planned.map((entry, index) => {
    // A run belongs to this planned time until the next one, at most two
    // hours on; a run that starts a little late is still this run.
    const next = planned[index + 1]?.at ?? Number.POSITIVE_INFINITY;
    const until = Math.min(next, entry.at + LATEST_MATCH_MS);
    const candidates = scheduled.get(entry.job) ?? [];
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((candidates[middle]?.started_at ?? 0) < entry.at - EARLY_MS)
        low = middle + 1;
      else high = middle;
    }
    let run: LeanRun | undefined;
    for (let at = low; at < candidates.length; at += 1) {
      const candidate = candidates[at];
      if (!candidate || candidate.started_at >= until) break;
      if (!used.has(candidate)) {
        run = candidate;
        break;
      }
    }
    if (run) used.add(run);
    return {
      ...entry,
      ran: Boolean(run),
      missed:
        !run &&
        (countsSince === null || entry.at - EARLY_MS > countsSince) &&
        now >= entry.at + (neighbours.get(entry.at) ?? 0),
    };
  });
  const checked = matched.filter(
    (entry) => entry.ran || entry.at >= (firstRun ?? now),
  );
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
      ran: entry.ran,
    })),
  };
}
