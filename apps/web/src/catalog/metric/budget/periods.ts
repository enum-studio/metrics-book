/*
 * The Targets tab's logic, apart from React: a year's periods and a month's
 * days, which of them are closed, the spreadsheet block a person pastes, and
 * decimal entries.
 * Money stays a string from the cell to the API (rule 8); only the display
 * of an Actual and a Variance goes through numbers.
 */

export const GRAINS = ["day", "month", "quarter", "year"] as const;
export type Grain = (typeof GRAINS)[number];
/** A record's grain: a type may also take weeks, which this tab shows and does not enter. */
export type RecordGrain = Grain | "week";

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

/** A period as a person names it: Jun 2027, Q2 2027 or 2027. */
export function labelOf(grain: RecordGrain, from: string): string {
  const year = from.slice(0, 4);
  const month = Number(from.slice(5, 7));
  const day = `${String(Number(from.slice(8)))} ${MONTHS[month - 1] ?? ""}`;
  if (grain === "day") return day;
  if (grain === "week") return `the week of ${day}`;
  if (grain === "month") return `${MONTHS[month - 1] ?? ""} ${year}`;
  return grain === "quarter" ? `Q${String((month - 1) / 3 + 1)} ${year}` : year;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
/** The days of a month: each is a period of one day. */
export function daysOf(year: number, month: number): Period[] {
  return Array.from({ length: lastDay(year, month) }, (_, index) => {
    const from = `${String(year)}-${pad(month)}-${pad(index + 1)}`;
    const weekday = new Date(`${from}T00:00:00Z`).getUTCDay();
    return {
      grain: "day",
      from,
      to: from,
      label: `${WEEKDAYS[weekday] ?? ""} ${labelOf("day", from)}`,
    };
  });
}

/** The number of days from the first to the last, both counted. */
export const spanOf = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

/** The periods of a year at a grain, with the first and last day a record attaches to. */
export function periodsOf(
  year: number,
  grain: Exclude<Grain, "day">,
): Period[] {
  const span = grain === "month" ? 1 : grain === "quarter" ? 3 : 12;
  const periods: Period[] = [];
  for (let first = 1; first <= 12; first += span) {
    const last = first + span - 1;
    const from = `${String(year)}-${pad(first)}-01`;
    periods.push({
      grain,
      from,
      to: `${String(year)}-${pad(last)}-${pad(lastDay(year, last))}`,
      label: labelOf(grain, from),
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

/** A decimal string with its point moved, exactly: 0.625 by two places is 62.5. */
function shifted(text: string, places: number): string {
  const negative = text.startsWith("-");
  const [whole = "0", fraction = ""] = text.replace("-", "").split(".");
  const at = whole.length + places;
  const all = (whole + fraction)
    .padEnd(at, "0")
    .padStart(whole.length + fraction.length + Math.max(0, 1 - at), "0");
  const point = Math.max(1, at);
  const head = all.slice(0, point).replace(/^0+(?=\d)/u, "");
  const tail = all.slice(point).replace(/0+$/u, "");
  return `${negative ? "-" : ""}${head}${tail === "" ? "" : `.${tail}`}`;
}

/**
 * How a target is typed. A percentage is stored as a fraction and typed as the
 * percent it reads as, so 62 or "62%" is 0.62; any other number is typed as it is.
 */
export const entryOf = (stored: string, percent: boolean) =>
  percent && decimal(stored) !== null ? shifted(stored, 2) : stored;
/** The exact decimal string the API takes for what was typed, or null when it is not a number. */
export function typedValue(entry: string, percent: boolean): string | null {
  if (!percent) return decimal(entry);
  const text = decimal(entry.replace(/%\s*$/u, ""));
  return text === null ? null : shifted(text, -2);
}

/**
 * An amount shared over a number of periods, exactly: every part is the same
 * and the last takes what does not divide, so the parts add up to the amount.
 */
export function shareOf(amount: string, parts: number, scale: number) {
  const negative = amount.startsWith("-");
  const [whole = "0", written = ""] = amount.replace("-", "").split(".");
  const fraction = written.replace(/0+$/u, "");
  const places = Math.max(scale, fraction.length);
  const units = BigInt(whole + fraction.padEnd(places, "0"));
  const each = units / BigInt(parts);
  const text = (value: bigint) => {
    const digits = value.toString().padStart(places + 1, "0");
    const point = digits.length - places;
    const decimals = digits.slice(point).replace(/0+$/u, "");
    const number = `${digits.slice(0, point)}${decimals === "" ? "" : `.${decimals}`}`;
    return negative && value !== 0n ? `-${number}` : number;
  };
  return Array.from({ length: parts }, (_, index) =>
    text(index === parts - 1 ? units - each * BigInt(parts - 1) : each),
  );
}

/** Days as runs a person reads: 1 Jun to 9 Jun, 20 Jun. */
export function runsOf(
  all: readonly Period[],
  some: ReadonlySet<string>,
): string {
  const runs: [string, string][] = [];
  let open = false;
  for (const { from, grain } of all) {
    const label = labelOf(grain, from);
    const last = runs.at(-1);
    if (!some.has(from)) open = false;
    else if (open && last !== undefined) last[1] = label;
    else {
      runs.push([label, label]);
      open = true;
    }
  }
  return runs
    .map(([first, last]) => (first === last ? first : `${first} to ${last}`))
    .join(", ");
}

/** A spreadsheet block: tab-separated cells, one row per line. */
export function parsePaste(text: string): string[][] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => line.split("\t").map((cell) => cell.trim()));
}

/** Display arithmetic for Actual minus Target; never sent anywhere. */
export function variance(actual: number | null, budget: string | null) {
  if (actual === null || budget === null) return null;
  const planned = Number(budget);
  const amount = actual - planned;
  return { amount, percent: planned === 0 ? null : amount / planned };
}

/** A pasted block turned over, for a grid whose periods run down. */
export const turned = (block: readonly string[][]): string[][] =>
  Array.from(
    { length: Math.max(0, ...block.map((row) => row.length)) },
    (_, at) => block.map((row) => row[at] ?? ""),
  );

/** What each row of a pasted block is: a line of the grid or a period. */
export type PastedRows = "line" | "period";

/** One way to read a pasted block, and where a split's total stands in it. */
export type Reading = { rows: PastedRows; total: "first" | "last" | null };

/**
 * Every way a pasted block can be read. The grid places it only when there is
 * one: a number on the wrong month or country looks as right as any other.
 */
export function readingsOf(
  block: readonly string[][],
  room: {
    /** The split's values from the pasted cell on. */
    values: number;
    periods: number;
    split: boolean;
    /** Where a row of sums may stand beside the values, or none for a level. */
    totals: readonly ("first" | "last")[];
    /** The columns of numbers on screen: the target, and what came of it. */
    columns: number;
  },
): Reading[] {
  const height = block.length;
  const width = Math.max(0, ...block.map((row) => row.length));
  if (height === 0 || width === 0) return [];
  if (!room.split) {
    // Longer than the periods left, it holds more than targets: sums, or a heading.
    if (width === 1)
      return height <= room.periods ? [{ rows: "period", total: null }] : [];
    // As wide as the grid, a row is a target beside its actual, not periods.
    return height === 1 && width > room.columns && width <= room.periods
      ? [{ rows: "line", total: null }]
      : [];
  }
  const read = (rows: PastedRows, lines: number, periods: number): Reading[] =>
    periods > room.periods
      ? []
      : lines <= room.values
        ? [{ rows, total: null }]
        : lines === room.values + 1
          ? room.totals.map((total) => ({ rows, total }))
          : [];
  // A column runs down the fields under the one it was pasted into.
  return [
    ...read("line", height, width),
    ...(width === 1 ? [] : read("period", width, height)),
  ];
}

/** A block as lines of periods, without the total a reading found in it. */
export function linesOf(
  block: readonly string[][],
  { rows, total }: Reading,
): readonly string[][] {
  const lines = rows === "line" ? block : turned(block);
  return total === "first"
    ? lines.slice(1)
    : total === "last"
      ? lines.slice(0, -1)
      : lines;
}

/**
 * Whether a row or column of a block adds up the ones next to it, as a
 * quarter between its months does. Such a block fits the grid and still puts
 * every number after the sum on the wrong period. Three or more make a sum: a
 * quarter's months are three, and two that add up to a third are common.
 */
export function holdsSums(
  block: readonly string[][],
  valueOf: (entry: string) => string | null,
): boolean {
  const summed = (lines: readonly string[][]) => {
    const numbers = lines.map((line) =>
      line.map((entry) => {
        const value = valueOf(entry);
        return value === null ? Number.NaN : Number(value);
      }),
    );
    const length = Math.max(0, ...numbers.map((line) => line.length));
    const adds = (at: number, from: number, to: number) =>
      numbers.some((line) => line[at] !== 0) &&
      numbers.every((line) => {
        const sum = line.slice(from, to).reduce((all, each) => all + each, 0);
        const own = line[at] ?? Number.NaN;
        return Math.abs(sum - own) <= Math.abs(own) * 1e-9;
      });
    for (let at = 0; at < length; at += 1) {
      for (let from = at - 3; from >= 0; from -= 1)
        if (adds(at, from, at)) return true;
      for (let to = at + 4; to <= length; to += 1)
        if (adds(at, at + 1, to)) return true;
    }
    return false;
  };
  return summed(block) || summed(turned(block));
}

/**
 * How periods fold: a month's days by week, from Monday, and a year's months
 * by quarter. Each names the places of its periods in the list.
 */
export function foldsOf(
  periods: readonly Period[],
): { from: string; label: string; columns: number[] }[] {
  const folds: Period[][] = [];
  periods.forEach((period, at) => {
    const starts =
      period.grain === "day"
        ? new Date(`${period.from}T00:00:00Z`).getUTCDay() === 1
        : at % 3 === 0;
    const open = folds.at(-1);
    if (open === undefined || starts) folds.push([period]);
    else open.push(period);
  });
  return folds.map((fold) => {
    const from = fold[0]?.from ?? "";
    const day = fold[0]?.grain === "day";
    return {
      from,
      label: day
        ? runsOf(fold, new Set(fold.map((period) => period.from)))
        : labelOf("quarter", from),
      columns: fold.map((period) => periods.indexOf(period)),
    };
  });
}
