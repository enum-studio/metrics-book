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

/** The labels of the connections or the app that an action goes to, by name. */
export function serviceLabels(
  connections: Connections,
  target: CatalogAction["target"],
) {
  if ("app" in target) return { [target.app]: target.label };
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
  const shown = value.slice(0, NAMED).map(said);
  if (rest > 0) return `${shown.join(", ")} and ${number.format(rest)} more`;
  // "or" closes the list, so a part that follows it does not read as one more.
  return shown.length < 2
    ? shown.join("")
    : `${shown.slice(0, -1).join(", ")} or ${shown.at(-1) ?? ""}`;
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

/** What a reading says where a rule decides and cannot be put in words. */
export const MORE_RULES = "more rules apply";

/** A bound of one press as a size, such as "under 1,000 DKK"; undefined for no most. */
export function mostWords({
  op,
  value,
  unit,
  column,
}: Limit): string | undefined {
  if (typeof value !== "number" || (op !== "<" && op !== "<="))
    return undefined;
  const each =
    unit === null && column !== null
      ? `${number.format(value)} (${inTheRows(column)})`
      : written(value, unit);
  return `${op === "<" ? "under " : ""}${each}`;
}

/** What one press may take of a field, for a sentence about a person. */
export function eachWords(
  name: string,
  /** The action has several numbers, so the sentence says which. */
  named: boolean,
  limit: Limit,
): string {
  const most = mostWords(limit);
  if (most === undefined) return limitWords(name, limit);
  const size = most.startsWith("under ") ? most : `up to ${most}`;
  return `${named ? `${words(name)} ` : ""}${size} each time`;
}

/** What each person was given under a name, said of everyone who holds a role. */
export const ownWords = (attribute: string) => `own ${words(attribute)}`;

/** A field or a column held to what each person was given, or to themselves. */
export const againstOwn = (
  name: string,
  op: Op,
  /** The assigned value's name; null for their address or id. */
  attribute: string | null,
) =>
  `${words(name)} ${WORDS[op]} ${attribute === null ? "their own" : `their ${ownWords(attribute)}`}`;

/** The span of a total as a rate: "a day", "in 7 days". */
export const spanWords = (within: string) =>
  within === "1d"
    ? "a day"
    : within === "1h"
      ? "an hour"
      : `in ${span(within)}`;

/** The cap of a total in a column of its own, without its span. */
export function capWords(
  total: Total,
  limit: Limit,
  /** The assigned value that is the cap, in place of a figure. */
  attribute: string | null,
): string {
  const { op, value } = limit;
  const most =
    attribute !== null
      ? `${op === "<" ? "under " : ""}${ownWords(attribute)}`
      : !("sum" in total) &&
          typeof value === "number" &&
          (op === "<" || op === "<=")
        ? `${number.format(presses({ op, value }))} ${times(presses({ op, value }))}`
        : mostWords(limit);
  return `${capital(most ?? "a limit")}${total.per === "everyone" ? " for everyone" : ""}`;
}

/** What one press is of, where the action takes no number: "1 product". */
export const oneOf = (entity: string | undefined) =>
  `1 ${words((entity?.split(".").at(-1) ?? "time").replace(/_(?:id|key|code|number)$/u, ""))}`;

/** One column of a role's line: its parts, or what stands there without any. */
export const columnText = (
  parts: readonly string[],
  none: string,
  more: boolean,
) =>
  parts.length > 0
    ? capital([...new Set(parts)].join(", "))
    : more
      ? capital(MORE_RULES)
      : none;

/**
 * A person's reading: how much each time and what is left in total first, which
 * is what one looks for, then which rows.
 */
export function personText(
  parts: {
    on: readonly string[];
    each: readonly string[];
    total: readonly string[];
  },
  more: boolean,
): string {
  const rows = [...new Set(parts.on)].join(" and ");
  const said = [
    [...parts.each, ...parts.total].join(", "),
    rows === "" ? "" : `only where ${rows}`,
    more ? MORE_RULES : "",
  ].filter((each) => each !== "");
  return said.length === 0
    ? "No limit."
    : said.map((each) => `${capital(each)}.`).join(" ");
}

/** Why a person may not, in the words of whoever reads about them. */
export const notAllowed = {
  noRole: "Not allowed. They have no role now.",
  roles: (roles: readonly string[]) =>
    `Not allowed. ${capital(together.format(roles.map(words)))} may.`,
  policy: "Not allowed. The access policies refuse it.",
  data: "Not allowed. They may not read its data.",
  rule: "Not allowed. The action's own rule refuses it.",
  unread: "Not allowed. It cannot be run now.",
  without: (attributes: readonly string[]) =>
    `Not allowed. They were given no ${together.format(attributes.map(words))}.`,
  usedUp: (full: readonly string[]) =>
    `Not now. ${full.map((each) => `${capital(each)}.`).join(" ")}`,
};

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
    : onRow
      ? `You may not use ${label} on this row.`
      : `You cannot run ${label}.`;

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
