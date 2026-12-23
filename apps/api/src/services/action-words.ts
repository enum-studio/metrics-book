import { sentence } from "@metrics-book/charts";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { LIMIT_OPS } from "../access/plan-limits.js";

/**
 * The one place that turns a limit or a total of an action into a sentence for a
 * person. It names the action by its label, a field or a column by its name in
 * words, and a total by its amount and span: never a file, a field id or a
 * total's name. Codes and names stay in the structured fields beside it.
 */

type Op = (typeof LIMIT_OPS)[number];
type Value = string | number | boolean;
type Total = NonNullable<CatalogAction["totals"]>[string];
type Connections = PageCatalog["connections"];

const number = new Intl.NumberFormat("en", { maximumFractionDigits: 20 });
/** The most values of a list the line of text names. */
const NAMED = 5;
const WORDS = {
  "<": "under",
  "<=": "at most",
  ">": "over",
  ">=": "at least",
  "==": "is",
  "!=": "is not",
  in: "is one of",
} as const;

const words = (name: string) => name.replaceAll("_", " ");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A field's name in words, as it starts a sentence. */
export const fieldWords = (name: string) => capital(words(name));

export const notAField = (field: string, label: string) =>
  `${fieldWords(field)} is not a field of ${label}.`;

export const fieldRequired = (field: string, label: string) =>
  `${fieldWords(field)} is required to run ${label}.`;

export const labelOf = (connections: Connections, name: string) =>
  connections.find((each) => each.name === name)?.label;

/** A connection's `label`, else its file's name written out. */
export const serviceName = (connections: Connections, name: string) =>
  labelOf(connections, name) ?? sentence(name);

/** The labels of the connections that an action goes to, by name. */
export function serviceLabels(
  connections: Connections,
  target: CatalogAction["target"],
) {
  const names =
    "connections" in target
      ? target.connections
      : "connection" in target
        ? [target.connection]
        : [];
  const found = names.flatMap((name) => {
    const label = labelOf(connections, name);
    return label === undefined ? [] : [[name, label] as const];
  });
  return found.length === 0 ? undefined : Object.fromEntries(found);
}

const together = new Intl.ListFormat("en-GB");

/**
 * What to do where a part was sent: who has it, who surely does not, and whom to
 * check. `unsure` are those where the calls do not say either.
 */
export function partWords(
  has: readonly string[],
  lacks: readonly string[],
  unsure: readonly string[],
): string {
  const check = [...lacks, ...unsure];
  if (check.length === 0)
    return "Check what is missing before you do the rest.";
  const not =
    lacks.length === 0
      ? ""
      : `, ${together.format(lacks)} ${lacks.length === 1 ? "does" : "do"} not`;
  const had =
    has.length === 0
      ? ""
      : `${together.format(has)} ${has.length === 1 ? "has" : "have"} it${not}. `;
  return `${had}Check ${together.format(check)} before you do the rest.`;
}

/** What to do where nobody can tell whether it went through. */
export const againWords = (names: readonly string[]) =>
  `Check ${names.length === 0 ? "the service" : together.format(names)} before you do it again.`;

/** A number with its unit: a currency stands beside it, and a word explains it. */
const written = (value: number, unit: string | null): string =>
  number.format(value) +
  (unit === null || unit === ""
    ? ""
    : /^[a-z]+$/u.test(unit)
      ? ` (${unit})`
      : ` ${unit}`);

/** A total's window, such as 7d or 24h, written out. */
function span(within: string): string {
  const count = Number(within.slice(0, -1));
  const word = within.endsWith("h") ? "hour" : "day";
  return `${number.format(count)} ${word}${count === 1 ? "" : "s"}`;
}

const times = (count: number) => (count === 1 ? "time" : "times");

/** How many more whole presses a count takes. */
export const presses = ({ op, value }: { op: "<" | "<="; value: number }) =>
  Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.max(0, op === "<=" ? Math.floor(value) : Math.ceil(value) - 1),
  );

function listed(value: Value | readonly Value[], unit: string | null): string {
  const said = (each: Value) =>
    typeof each === "number" ? written(each, unit) : String(each);
  if (typeof value !== "object") return said(value);
  const rest = value.length - NAMED;
  return (
    value.slice(0, NAMED).map(said).join(", ") +
    (rest > 0 ? ` and ${number.format(rest)} more` : "")
  );
}

type Limit = {
  op: Op;
  /** Null where the unit of a number is not known. */
  value: Value | readonly Value[] | null;
  unit: string | null;
  /** The column of the row that says the unit, where the row does. */
  column: string | null;
};

const inTheRows = (column: string) => `in the ${words(column)} of the row`;

/** One condition on a typed field or a column of the row. */
export function limitWords(
  name: string,
  { op, value, unit, column }: Limit,
): string {
  if (value === null)
    return `${words(name)} has a limit${column === null ? "" : ` ${inTheRows(column)}`}`;
  return `${words(name)} ${WORDS[op]} ${listed(value, unit)}`;
}

/** The limit of a total whose rest is not told: the figure and the span. */
export function totalWords(
  total: Total | undefined,
  { op, value, unit, column }: Limit,
): string {
  if (total === undefined) return "a running total has a limit";
  const within = `in ${span(total.within)}`;
  const whose = total.per === "everyone" ? "everyone's limit" : "a limit";
  if (value === null)
    return `${whose} ${within}${column === null ? "" : `, ${inTheRows(column)}`}`;
  if (typeof value === "number" && (op === "<" || op === "<=")) {
    if (!("sum" in total)) {
      const most = presses({ op, value });
      return `${whose} of ${number.format(most)} ${times(most)} ${within}`;
    }
    return `${whose} of ${op === "<" ? "under " : ""}${written(value, unit)} ${within}`;
  }
  const verb = op === "==" || op === "!=" || op === "in" ? "" : "is ";
  return `${total.per === "everyone" ? "everyone's total" : "the total"} ${within} ${verb}${WORDS[op]} ${listed(value, unit)}`;
}

/** What a total still takes, of how much. */
export function leftWords({
  counts,
  op,
  value,
  cap,
  unit,
  within,
  per,
}: {
  /** It counts how many times, and sums no field. */
  counts: boolean;
  op: "<" | "<=";
  value: number;
  cap: number;
  unit: string | null;
  within: string;
  per: Total["per"];
}): string {
  const whose = per === "everyone" ? "everyone's " : "";
  const left = counts ? presses({ op, value }) : value;
  const most = counts ? presses({ op, value: cap }) : cap;
  const of = `${whose}${counts ? `${number.format(most)} ${times(most)}` : written(most, unit)}`;
  if (left <= 0) return `nothing left of ${of} in ${span(within)}`;
  const under = !counts && op === "<" ? "under " : "";
  return `${under}${number.format(left)} of ${of} left in ${span(within)}`;
}

/** The line of the limits answer, where the action may be run. */
export const passingText = (label: string, clauses: readonly string[]) =>
  clauses.length === 0
    ? `You may run ${label}.`
    : `${capital(clauses.join("; "))}.`;

/** The line where no press would pass: what is used up, where that says it. */
export const cannotRun = (
  label: string,
  usedUp: readonly string[],
  onRow: boolean,
) =>
  usedUp.length > 0
    ? // A total is a person's or everyone's, so no other row would help.
      `You cannot run ${label}: ${usedUp.join("; ")}.`
    : `You cannot run ${label}${onRow ? " on this row" : ""}.`;

/** The no of an action's policy, where no rule of it has words of its own. */
export const mayNotRun = (label: string) =>
  `You may not run ${label} with these values.`;

export const notInTotal = (label: string) =>
  `${label} counts in a total that this send has no part in.`;

export const countsSomethingElse = (label: string) =>
  `${label} counts something else in a total than when this was sent.`;

export const uncountable = (field: string) =>
  `${fieldWords(field)} must be a number of at least 0, which a total counts.`;

/**
 * A number outside the most or the least that the action gives its field.
 * Undefined where the action's own bounds do not explain the refusal.
 */
export function outOfBounds(
  action: CatalogAction,
  problem: { code: string; field: string | null; value: unknown },
): string | undefined {
  if (problem.code !== "records.field_out_of_range") return undefined;
  const field = action.fields.find(({ name }) => name === problem.field);
  const given = problem.value;
  if (
    field?.type !== "number" ||
    (typeof given !== "number" && typeof given !== "string")
  )
    return undefined;
  const value = Number(given);
  const said = (bound: number) =>
    typeof field.unit === "object"
      ? `${number.format(bound)} (${inTheRows(field.unit.column)})`
      : written(bound, field.unit ?? null);
  const name = fieldWords(field.name);
  if (field.max !== undefined && value > field.max)
    return `${name} can be at most ${said(field.max)} each time you run ${action.label}.`;
  if (field.min !== undefined && value < field.min)
    return `${name} must be at least ${said(field.min)} to run ${action.label}.`;
  return undefined;
}
