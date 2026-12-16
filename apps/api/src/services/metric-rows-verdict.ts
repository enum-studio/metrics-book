import { isDecimal } from "@metrics-book/charts";
import type { ResultTally } from "./query-results-store.js";
import type { PolicyTagNote } from "./catalog-shapes.js";
import type { How, NoRows, RowList } from "./metric-rows-plan.js";
import type {
  RowsAnswer,
  RowsFilter,
  RowsReason,
} from "./metric-rows-shapes.js";

/**
 * Whether a list of rows comes to its number, and the words for when it does
 * not or when there is no list (docs/specs/2026-12-16-rows-behind-a-number.md,
 * R1 and R2). The words are shown to people as they are.
 */
export type Reason = NonNullable<RowsAnswer["reason"]>;

export const reason = (
  code: RowsReason,
  message: string,
  suggestion: string | null = null,
  tag: PolicyTagNote | null = null,
): Reason => ({
  code,
  message,
  suggestion,
  tag: tag && { name: tag.name, description: tag.description },
});

const BUILT_ON = "Open the metric to see what it is built on.";
export const NO_LIST: Record<NoRows, Reason> = {
  share_of_total: reason(
    "share_of_total",
    "This number is a share of a total, so no rows add up to it.",
    BUILT_ON,
  ),
  other_period: reason(
    "other_period",
    "This number compares with another period, so no rows add up to it.",
    "Open the rows of the metric itself, one period at a time.",
  ),
  running_total: reason(
    "running_total",
    "This number runs over several periods, so the rows of one do not add up to it.",
    BUILT_ON,
  ),
  nested_totals: reason(
    "nested_totals",
    "This number is worked out from totals, such as an average of daily totals, so no rows add up to it.",
    BUILT_ON,
  ),
  conditional: reason(
    "conditional",
    "This number depends on a condition on totals, so no rows add up to it.",
    BUILT_ON,
  ),
  many_parts: reason(
    "many_parts",
    "This number is worked out from many others, so there is no one list of rows.",
    BUILT_ON,
  ),
  not_modelled: reason(
    "not_modelled",
    "This number is defined in a way that has no list of rows.",
    BUILT_ON,
  ),
};

/**
 * Whether two numbers are the same, but for what adding floating points loses.
 * That grows with `size`, what was added up without its signs: amounts that
 * cancel out lose as much as any others.
 */
export function sameNumber(
  left: string | null,
  right: string | null,
  size = 0,
) {
  if (left === right) return true;
  const a = Number(left ?? 0);
  const b = Number(right ?? 0);
  return Math.abs(a - b) <= 1e-11 * Math.max(Math.abs(a), Math.abs(b), size);
}

/**
 * Whether the number leaves out a filter its rows are held to: one the caller
 * sent, the period among them, or a condition of its own, on a field `of_all`
 * names.
 */
export const leavesOut = (
  { number, aql, ignores, conditions }: RowList,
  filters: readonly Pick<RowsFilter, "field">[],
) =>
  number !== aql &&
  [...filters.map(({ field }) => field), ...conditions].some(
    (field) => ignores === null || ignores.includes(field),
  );

const NOUN: Partial<Record<How, string>> = {
  average: "average",
  median: "median",
  lowest: "lowest value",
  highest: "highest value",
};

/**
 * How much of the number the listed rows cover, past the cap of a sum. Null
 * for anything else, and where rows below 0 take it past the whole.
 */
export function shareOf(
  how: How,
  value: string | null,
  sum: string | null,
): number | null {
  if (how !== "sum") return null;
  const share = Number(sum ?? 0) / Number(value ?? 0);
  return share >= 0 && share <= 1 ? share : null;
}

const NO_NUMBER: ReadonlySet<string | undefined> = new Set([
  "date",
  "datetime",
  "json",
  "text",
  "truefalse",
]);
/** Whether a value is a number a list can be checked against: a first date or a last name is none. */
export const isNumber = (value: string | null, type: string | undefined) =>
  !NO_NUMBER.has(type) && (value === null || isDecimal(value));

/** Whether the rows come to the number, and what to say when they do not. */
export function judge(
  how: How,
  value: string | null,
  tally: ResultTally,
  {
    capped = false,
    ignores = false,
    countsMasked = false,
    called = null,
  }: {
    capped?: boolean;
    /** The number leaves out a filter of its rows (leavesOut). */
    ignores?: boolean;
    /** The rows are the masked things counted, which no filter can narrow. */
    countsMasked?: boolean;
    /** What the number is called where it is a part of the one asked for. */
    called?: string | null;
  } = {},
): Pick<RowsAnswer, "status" | "reason"> {
  const number = called ?? "the number";
  const first = called ?? "The number";
  if (tally.keys < tally.rows)
    return {
      status: "differs",
      reason: reason(
        "rows_repeat",
        `Some rows are listed more than once: ${String(tally.rows)} rows hold ${String(tally.keys)} different ones, so they do not add up to ${number}.`,
      ),
    };
  const leftOut: Pick<RowsAnswer, "status" | "reason"> = {
    status: "differs",
    reason: reason(
      "ignores_filters",
      `${first} leaves out some of the filters, so it covers more than these rows.`,
    ),
  };
  // Past the cap the rows cannot be checked, so a number that may cover more
  // than they do is said to.
  if (capped) return ignores ? leftOut : { status: "capped", reason: null };
  const counts = how === "count" || how === "distinct";
  const measured =
    how === "sum" || counts
      ? tally.sum
      : how === "average"
        ? tally.average
        : how === "median"
          ? tally.median
          : how === "lowest"
            ? tally.lowest
            : tally.highest;
  // Only a sum and an average add their rows up, and lose what that loses.
  const added = Number(tally.size ?? 0);
  const size =
    how === "sum"
      ? added
      : how === "average"
        ? added / Math.max(tally.rows, 1)
        : 0;
  if (!sameNumber(measured, value, size))
    return ignores
      ? leftOut
      : {
          status: "differs",
          reason: reason(
            "does_not_add_up",
            `The ${NOUN[how] ?? "sum"} of these rows is not ${number}. ${first} is worked out over the whole period at once, and these rows one at a time.`,
          ),
        };
  // A row without a counted value adds 0: a masked value cannot be filtered
  // on, so its list keeps the one row that stands for none.
  const counted = countsMasked ? tally.adding : tally.rows;
  if (counts && !sameNumber(String(counted), value))
    return {
      status: "differs",
      reason:
        counted > Number(value ?? 0)
          ? reason(
              "does_not_add_up",
              `Some of these rows add nothing to ${number}: it is ${value ?? "0"}, and there are ${String(counted)} rows.`,
            )
          : reason(
              "rows_repeat",
              `${first} counts some rows more than once: it is ${value ?? "0"}, and there are ${String(counted)} different rows.`,
            ),
    };
  return {
    status: how === "sum" || counts ? "adds_up" : "summary",
    reason: null,
  };
}
