import type { DataDays } from "@metrics-book/charts/page-filters";
import { z } from "zod";

/**
 * The days a page's numbers run on, and those of the clock alone. When a
 * project's sources were read decides the real ones (data-days.ts).
 */
export type DataDaysReader = {
  /**
   * The days, with `late` holding the metrics of the given datasets: those the
   * catalog shows, and a hidden one only where the caller `named` it.
   */
  read(scope: {
    datasets: ReadonlySet<string>;
    named?: readonly string[];
  }): Promise<DataDays>;
  /** The day it is in the project's time zone. */
  today(): string;
};

/**
 * The days by the clock alone, as in a project whose every source was read
 * after midnight: for a caller with no catalog to ask.
 */
export const clockDays = (
  now: () => Date = () => new Date(),
  timeZone = "UTC",
): DataDaysReader => {
  const today = () => dayIn(now(), timeZone);
  return {
    today,
    read: () =>
      Promise.resolve({ today: today(), through: dayBefore(today()) }),
  };
};

/**
 * The days as they will be on a coming day once its load has passed: what
 * that day's pages are compiled for ahead (compile-pages-ahead.ts).
 */
export const daysAhead = (today: string): DataDaysReader => ({
  today: () => today,
  read: () => Promise.resolve({ today, through: dayBefore(today) }),
});

const DAY = 86_400_000;

// One for each zone: making one costs far more than using it, and a read asks
// for the day of every raw table.
const calendars = new Map<string, Intl.DateTimeFormat>();
function calendarOf(timeZone: string): Intl.DateTimeFormat {
  const had = calendars.get(timeZone);
  if (had !== undefined) return had;
  const made = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  calendars.set(timeZone, made);
  return made;
}

/** The calendar day an instant falls on in a time zone, as YYYY-MM-DD. */
export function dayIn(at: Date, timeZone: string): string {
  const parts = calendarOf(timeZone).formatToParts(at);
  const part = (type: string) =>
    parts.find((each) => each.type === type)?.value ?? "";
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
}

/** The calendar day before one. */
export const dayBefore = (day: string) =>
  new Date(Date.parse(day) - DAY).toISOString().slice(0, 10);

/** The days as an answer carries them. */
export const dataDays = z.object({
  today: z.iso
    .date()
    .describe("The day it is in the project's time zone, brand.time_zone."),
  through: z.iso
    .date()
    .describe(
      "The last complete day. A change ends on it, on both sides; the number itself runs to today.",
    ),
  late: z
    .record(z.string(), z.iso.date())
    .optional()
    .describe(
      "The last complete day of each metric here with a source that is behind, by dataset.metric.",
    ),
});
