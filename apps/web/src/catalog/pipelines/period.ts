import type { SourcesState } from "../../url-state";

/** The reader's zone, as the browser names it. */
export const readerZone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const DAY = 86_400_000;

/** A calendar date, YYYY-MM-DD, as it reads in a zone at an instant. */
export const dateIn = (instant: number, zone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);

export const shiftDate = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY)
    .toISOString()
    .slice(0, 10);

export type SourcesRequest = {
  day?: string;
  since?: string;
  until?: string;
  tz: string;
};

/** What the sources route is asked for: days in the reader's zone. */
export function periodRequest(
  state: SourcesState,
  now: number,
  zone: string,
): SourcesRequest {
  const today = dateIn(now, zone);
  switch (state.period) {
    case "yesterday":
      return { day: shiftDate(today, -1), tz: zone };
    case "7d":
      return { since: shiftDate(today, -6), until: today, tz: zone };
    case "30d":
      return { since: shiftDate(today, -29), until: today, tz: zone };
    case "day":
      return state.day ? { day: state.day, tz: zone } : { tz: zone };
    default:
      return { tz: zone };
  }
}

const DAY_LABEL = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
export const dayLabel = (date: string) =>
  DAY_LABEL.format(new Date(`${date}T00:00:00Z`));

/** The period in words, after "Rows" or "Nothing ran": "today", "on Thu 17 Dec". */
export function periodWords(state: SourcesState): string {
  switch (state.period) {
    case "yesterday":
      return "yesterday";
    case "7d":
      return "in 7 days";
    case "30d":
      return "in 30 days";
    case "day":
      return state.day ? `on ${dayLabel(state.day)}` : "today";
    default:
      return "today";
  }
}

/** A zone's short name at an instant: CET, GMT+1, UTC. */
export function zoneName(zone: string, at: number): string {
  return (
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, timeZoneName: "short" })
      .formatToParts(at)
      .find((part) => part.type === "timeZoneName")?.value ?? zone
  );
}

const CLOCK = (zone: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
const STAMP = (zone: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

/** "03:00" in the zone. */
export const clockIn = (value: string | number, zone: string) =>
  CLOCK(zone).format(new Date(value));
/** "Sat 19 Dec, 03:00" in the zone. */
export const stampIn = (value: string | number, zone: string) =>
  STAMP(zone).format(new Date(value));
/** "17 Dec 2026, 03:00 CET": a moment in a zone, for a sentence. */
export function momentWords(value: string, zone: string): string {
  const at = new Date(value);
  const words = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: zone,
  }).format(at);
  return `${words} ${zoneName(zone, at.getTime())}`;
}
const UTC_CLOCK = CLOCK("UTC");
/** The moment in UTC, for a tooltip: "02:00 UTC". */
export const utcClock = (value: string | number) =>
  `${UTC_CLOCK.format(new Date(value))} UTC`;

/** How long ago, in the coarsest unit that is not zero: "6 h ago". */
export function ageWords(seconds: number): string {
  if (seconds < 90) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${String(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${String(hours)} h ago`;
  return `${String(Math.round(hours / 24))} days ago`;
}

/** How far ahead, in the coarsest unit that says enough: "in 21 min". */
export function aheadWords(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 90) return `in ${String(minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${String(hours)} h`;
  return `in ${String(Math.round(hours / 24))} days`;
}

/** A run's length: "9 min", "42 s", "1 h 05 min". */
export function lengthWords(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min`;
  return `${String(Math.floor(minutes / 60))} h ${String(minutes % 60).padStart(2, "0")} min`;
}
