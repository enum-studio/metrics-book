/*
 * What a page says of its live columns, and what an app's answer is held to
 * (D17). The field names are the page answer's own; the types stand here until
 * the OpenAPI file names them.
 */

export type LiveType =
  "text" | "integer" | "decimal" | "bool" | "date" | "timestamp";

export type LivePartColumn = {
  type: LiveType;
  label?: string;
  unit?: string;
};

export type LivePart = {
  app: string;
  part: string;
  label: string;
  origin: string;
  url: string;
  contract: string;
  /** The dimension its keys are of; without it, one figure for a tile. */
  by?: string;
  columns: Readonly<Record<string, LivePartColumn>>;
};

export type LivePage = {
  live_parts?: Readonly<Record<string, LivePart>>;
  live_left_out?: readonly { app: string; label: string }[];
  /** The `app.part` left out because what names its rows is tagged. */
  live_tagged?: readonly string[];
  live_unchecked?: readonly string[];
};

/** One `live` entry of a table or a tile block: `from` is `<app>.<part>`. */
export type LiveRef = { from: string; column: string };

export type LiveValue = string | number | boolean | null;

export type LiveRow = ReadonlyMap<string, LiveValue>;
/** The answers of one part, by row key. */
export type LiveRows = ReadonlyMap<string, LiveRow>;

/** At most this many keys in one request. */
export const LIVE_KEYS = 200;
/** The keys in the requests they leave in, none of more than the limit. */
export const liveBatches = (keys: readonly string[]): string[][] =>
  Array.from({ length: Math.ceil(keys.length / LIVE_KEYS) }, (_, at) =>
    keys.slice(at * LIVE_KEYS, (at + 1) * LIVE_KEYS),
  );
/** A text is drawn no longer than this. */
const LIVE_TEXT = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A block's `live`, as `mb build` writes it. */
export function liveRefs(value: unknown): LiveRef[] {
  if (value === undefined) return [];
  const entries: readonly unknown[] = Array.isArray(value) ? value : [value];
  return entries.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry["from"] !== "string" ||
      typeof entry["column"] !== "string"
    )
      throw new Error("Live columns each name `from` and `column`.");
    return { from: entry["from"], column: entry["column"] };
  });
}

/** The app of a `from`: what stands before its dot. */
export const appOf = (from: string) => from.split(".", 1)[0] ?? from;

/**
 * The keys to ask about: the raw values of the rows shown, each once. A row
 * with no key is not asked about.
 */
export function liveKeys(
  rows: readonly Readonly<Record<string, unknown>>[],
  key: string,
): string[] {
  const keys = rows.flatMap((row) => {
    const value = row[key];
    return (typeof value === "string" && value !== "") ||
      typeof value === "number" ||
      typeof value === "boolean"
      ? [String(value)]
      : [];
  });
  // In one order, so sorting the rows asks nothing again.
  return [...new Set(keys)].sort();
}

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[T ](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/iu;
const DECIMAL = /^-?\d+(?:\.\d+)?$/u;
/** A number or a time is no longer than this: an app cannot fill the page. */
const LIVE_WRITTEN = 64;

const isDate = (value: string) => {
  if (!DATE.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value);
};

const HELD: Readonly<Record<LiveType, (value: unknown) => boolean>> = {
  text: (value) => typeof value === "string",
  integer: (value) => Number.isSafeInteger(value),
  decimal: (value) =>
    typeof value === "string"
      ? value.length <= LIVE_WRITTEN && DECIMAL.test(value)
      : // A larger number would be drawn as hundreds of digits.
        typeof value === "number" && Math.abs(value) <= Number.MAX_SAFE_INTEGER,
  bool: (value) => typeof value === "boolean",
  date: (value) => typeof value === "string" && isDate(value),
  timestamp: (value) => {
    const day =
      typeof value === "string" && value.length <= LIVE_WRITTEN
        ? TIMESTAMP.exec(value)?.[1]
        : undefined;
    return day !== undefined && isDate(day);
  },
};

const isValue = (
  value: unknown,
  type: LiveType,
): value is Exclude<LiveValue, null> =>
  Object.hasOwn(HELD, type) && HELD[type](value);

/**
 * An app's answer to the keys asked. Keys not asked for and columns not
 * declared are dropped; a value of another type, or another shape, refuses the
 * whole answer.
 */
export function liveAnswer(
  body: unknown,
  keys: readonly string[],
  columns: LivePart["columns"],
): LiveRows {
  const wrong = () => new Error("The app's answer is not what it declares.");
  if (!isRecord(body) || !isRecord(body["rows"])) throw wrong();
  const rows = body["rows"];
  const answers = new Map<string, LiveRow>();
  for (const key of keys) {
    // A key such as "constructor" is the app's only when it wrote it.
    if (!Object.hasOwn(rows, key)) continue;
    const row = rows[key];
    if (!isRecord(row)) throw wrong();
    const values = new Map<string, LiveValue>();
    for (const [name, { type }] of Object.entries(columns)) {
      // A column the row leaves out is nothing said, and not "there is none".
      if (!Object.hasOwn(row, name)) continue;
      const value = row[name];
      // An empty text is nothing said too.
      if (value === "") continue;
      if (value === null) values.set(name, null);
      else if (isValue(value, type)) values.set(name, value);
      else throw wrong();
    }
    answers.set(key, values);
  }
  return answers;
}

/** A value as its cell writes it. A decimal string is never made a float. */
export function liveText(value: Exclude<LiveValue, null>, type: LiveType) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number")
    return value.toLocaleString(undefined, { maximumFractionDigits: 20 });
  if (type !== "text") return value;
  const letters = Array.from(value);
  return letters.length > LIVE_TEXT
    ? `${letters.slice(0, LIVE_TEXT).join("")}…`
    : value;
}

/** A date this near today is written without its year. */
const NEAR_DAYS = 180;

/**
 * A value as a person reads it on the page: a date in words, a moment in the
 * reader's own time.
 */
export function liveShown(
  value: Exclude<LiveValue, null>,
  type: LiveType,
  now = Date.now(),
) {
  if (type === "timestamp" && typeof value === "string") {
    const at = Date.parse(value);
    // A leap second names no time here: it is written as it came.
    return Number.isNaN(at)
      ? value
      : new Intl.DateTimeFormat("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).format(at);
  }
  if (type !== "date" || typeof value !== "string" || !isDate(value))
    return liveText(value, type);
  const day = new Date(`${value}T00:00:00Z`);
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year:
      Math.abs(day.getTime() - now) < NEAR_DAYS * 86_400_000
        ? undefined
        : "numeric",
    timeZone: "UTC",
  }).format(day);
}
