/*
 * The Budget tab's logic, apart from React: a year's periods, which of them
 * are closed, the spreadsheet block a person pastes, and decimal entries.
 * Money stays a string from the cell to the API (rule 8); only the display
 * of an Actual and a Variance goes through numbers.
 */

export const GRAINS = ["month", "quarter", "year"] as const;
export type Grain = (typeof GRAINS)[number];

export type Period = {
  grain: Grain;
  from: string;
  to: string;
  label: string;
};

const pad = (value: number) => String(value).padStart(2, "0");
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const lastDay = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The periods of a year at a grain, with the first and last day a record attaches to. */
export function periodsOf(year: number, grain: Grain): Period[] {
  const span = grain === "month" ? 1 : grain === "quarter" ? 3 : 12;
  const periods: Period[] = [];
  for (let first = 1; first <= 12; first += span) {
    const last = first + span - 1;
    periods.push({
      grain,
      from: `${String(year)}-${pad(first)}-01`,
      to: `${String(year)}-${pad(last)}-${pad(lastDay(year, last))}`,
      label:
        grain === "month"
          ? `${MONTHS[first - 1] ?? ""} ${String(year)}`
          : grain === "quarter"
            ? `Q${String((first - 1) / 3 + 1)} ${String(year)}`
            : String(year),
    });
  }
  return periods;
}

/** The years the page offers: this one and two either side. */
export const offeredYears = (now: Date) =>
  [-2, -1, 0, 1, 2].map((offset) => now.getUTCFullYear() + offset);

/** The first day of the month `now` falls in, in UTC. */
export const monthStart = (now: Date) =>
  `${String(now.getUTCFullYear())}-${pad(now.getUTCMonth() + 1)}-01`;

/**
 * A period is closed once it starts before the current UTC month or holds a
 * closed day, which is the same test: its first day is before this month.
 */
export const isClosed = (period: Pick<Period, "from">, now: Date) =>
  period.from < monthStart(now);

const DECIMAL = /^-?\d+(\.\d+)?$/u;
/** The entry as the exact decimal string the API takes, or null when it is not a number. */
export function decimal(entry: string): string | null {
  const text = entry.replace(/[\s ]/gu, "");
  return DECIMAL.test(text) ? text : null;
}

/** A spreadsheet block: tab-separated cells, one row per line. */
export function parsePaste(text: string): string[][] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => line.split("\t").map((cell) => cell.trim()));
}

/** Display arithmetic for Actual minus Budget; never sent anywhere. */
export function variance(actual: number | null, budget: string | null) {
  if (actual === null || budget === null) return null;
  const planned = Number(budget);
  const amount = actual - planned;
  return { amount, percent: planned === 0 ? null : amount / planned };
}
