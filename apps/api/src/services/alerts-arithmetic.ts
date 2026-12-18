import { bucketOf, day } from "./metric-values-data.js";
import { WEEK_STARTS } from "../brand/load.js";
import type {
  CatalogAlertRule,
  ExpectedRange,
} from "../access/page-catalog.js";

export type AlertValue = {
  by: Record<string, string | boolean | null>;
  value: string | null;
};
export type AlertGroup = AlertValue & {
  compared: string | null;
  change: number | null;
  triggered: boolean;
};
export type AlertPeriod = { start: string; end: string };
const shift = (date: Date, days: number) =>
  new Date(date.getTime() + days * 86_400_000);

/** The end is exclusive, so a timestamp anywhere in the current period leaves it out. */
export function alertPeriod(
  grain: CatalogAlertRule["grain"],
  weekStarts: string,
  asOf: Date,
): AlertPeriod {
  const weekStart = WEEK_STARTS.findIndex((day) => day === weekStarts);
  if (weekStart < 0)
    throw new Error("Alerts requires a valid project week start");
  const end = new Date(bucketOf(day(asOf), grain, weekStart));
  const start =
    grain === "month"
      ? new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1))
      : shift(end, grain === "week" ? -7 : -1);
  return { start: day(start), end: day(end) };
}

export function comparisonPeriod(
  period: AlertPeriod,
  grain: CatalogAlertRule["grain"],
  against: "prior_period" | "prior_year",
): AlertPeriod {
  if (against === "prior_period")
    return alertPeriod(
      grain,
      WEEK_STARTS[new Date(period.start).getUTCDay()] ?? "monday",
      new Date(period.start),
    );
  if (grain === "week")
    return {
      start: day(shift(new Date(period.start), -364)),
      end: day(shift(new Date(period.end), -364)),
    };
  const previousYear = (value: string) => {
    const date = new Date(value);
    const target = new Date(
      Date.UTC(date.getUTCFullYear() - 1, date.getUTCMonth(), 1),
    );
    const last = new Date(
      Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
    ).getUTCDate();
    target.setUTCDate(Math.min(date.getUTCDate(), last));
    return day(target);
  };
  const start = previousYear(period.start);
  const at = new Date(start);
  const end =
    grain === "month"
      ? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
      : shift(at, 1);
  return { start, end: day(end) };
}

/** Missing members stay missing: an absent value is never an invented zero. Change is a fraction. */
export function alertGroups(
  when: CatalogAlertRule["when"],
  current: AlertValue[],
  previous: AlertValue[],
  expected?: ExpectedRange,
  /** A group whose by values are all empty (null or "") is left out. */
  skipEmpty = false,
  includePreviousOnly = true,
): AlertGroup[] {
  const kept = (groups: AlertValue[]) =>
    skipEmpty
      ? groups.filter((group) => {
          const values = Object.values(group.by);
          return (
            values.length === 0 || values.some((v) => v !== null && v !== "")
          );
        })
      : groups;
  current = kept(current);
  previous = kept(previous);
  const key = (group: AlertValue) =>
    JSON.stringify(
      Object.entries(group.by).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    );
  const before = new Map(previous.map((group) => [key(group), group]));
  const groups = new Map(current.map((group) => [key(group), group]));
  if (includePreviousOnly)
    for (const [name, group] of before)
      if (!groups.has(name)) groups.set(name, { by: group.by, value: null });
  return [...groups]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, group]) => {
      const compared = before.get(name)?.value ?? null;
      let change: number | null = null;
      let triggered = false;
      if (group.value !== null) {
        // above and below exclude their value; at_most and at_least include
        // theirs, so a value that moves past the far bound is in no band of
        // this rule and does not trigger it.
        if ("above" in when)
          triggered =
            align(group.value, String(when.above))[0] > 0n &&
            (when.at_most === undefined ||
              align(group.value, String(when.at_most))[0] <= 0n);
        if ("below" in when)
          triggered =
            align(group.value, String(when.below))[0] < 0n &&
            (when.at_least === undefined ||
              align(group.value, String(when.at_least))[0] >= 0n);
        if ("outside" in when && expected)
          triggered =
            align(group.value, expected.min)[0] < 0n ||
            align(group.value, expected.max)[0] > 0n;
        if ("change" in when && compared !== null) {
          const [delta, base] = align(group.value, compared);
          const absoluteBase = base < 0n ? -base : base;
          if (absoluteBase !== 0n) {
            const fraction = Number(delta) / Number(absoluteBase);
            if (Number.isFinite(fraction)) change = fraction;
            const percentage = decimal(when.change.slice(1, -1));
            const left = 100n * delta * 10n ** BigInt(percentage.places);
            const right = percentage.coefficient * absoluteBase;
            triggered = when.change.startsWith("+")
              ? left >= right
              : when.change.startsWith("-")
                ? left <= -right
                : (left < 0n ? -left : left) >= right;
          }
        }
      }
      return { ...group, compared, change, triggered };
    });
}

export function validExpectedRange(
  range: ExpectedRange | undefined,
): range is ExpectedRange {
  return range !== undefined && align(range.min, range.max)[0] <= 0n;
}

export function decimal(value: string) {
  const match = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(
    value,
  );
  if (match === null) throw new Error("An alert value is not decimal text");
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const places = fraction.length - Number(exponent);
  if (!Number.isSafeInteger(places) || Math.abs(places) > 1000)
    throw new Error("An alert value exceeds the decimal scale limit");
  const coefficient = BigInt(`${sign}${whole}${fraction}`);
  return places < 0
    ? { coefficient: coefficient * 10n ** BigInt(-places), places: 0 }
    : { coefficient, places };
}

/** Scale both decimals together so subtraction and boundary comparisons stay exact. */
function align(value: string, base: string): [bigint, bigint, number] {
  const left = decimal(value),
    right = decimal(base);
  const places = Math.max(left.places, right.places);
  const scaledBase = right.coefficient * 10n ** BigInt(places - right.places);
  return [
    left.coefficient * 10n ** BigInt(places - left.places) - scaledBase,
    scaledBase,
    places,
  ];
}

type Score = { numerator: bigint; denominator: bigint };

function compareScores(left: Score, right: Score): number {
  const difference =
    left.numerator * right.denominator - right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/** A signed distance from the threshold, or the exact change fraction. */
function breachScore(
  when: CatalogAlertRule["when"],
  group: AlertGroup,
  expected?: ExpectedRange,
): Score | null {
  if (group.value === null) return null;
  if ("change" in when) {
    if (group.compared === null) return null;
    const [delta, base] = align(group.value, group.compared);
    if (base === 0n) return null;
    const falling = when.change.startsWith("-");
    const either = when.change.startsWith("±");
    return {
      numerator: falling || (either && delta < 0n) ? -delta : delta,
      denominator: base < 0n ? -base : base,
    };
  }
  const distance = (value: string, bound: string): Score => {
    const [numerator, , places] = align(value, bound);
    return { numerator, denominator: 10n ** BigInt(places) };
  };
  if ("above" in when) return distance(group.value, String(when.above));
  if ("below" in when) return distance(String(when.below), group.value);
  if (!expected) return null;
  const lower = distance(expected.min, group.value);
  const upper = distance(group.value, expected.max);
  return compareScores(lower, upper) > 0 ? lower : upper;
}

/** Over the limit first, then furthest past the limit. Ties retain evaluation order. */
export function rankGroups(
  when: CatalogAlertRule["when"],
  groups: readonly AlertGroup[],
  expected?: ExpectedRange,
): AlertGroup[] {
  return groups
    .map((group) => ({ group, score: breachScore(when, group, expected) }))
    .sort((left, right) => {
      if (left.group.triggered !== right.group.triggered)
        return left.group.triggered ? -1 : 1;
      if (left.score === null) return right.score === null ? 0 : 1;
      if (right.score === null) return -1;
      return compareScores(right.score, left.score);
    })
    .map(({ group }) => group);
}
