import { decimal } from "./alerts-arithmetic.js";
import type { GoalDirection, PlanNode, StatusRules } from "./goals-shapes.js";
import { ServiceError } from "./service-error.js";

/** Rational decimal arithmetic keeps the landing exact until wire serialization. */
export class GoalDecimal {
  readonly numerator: bigint;
  readonly denominator: bigint;
  constructor(numerator: bigint, denominator = 1n) {
    if (denominator === 0n)
      throw new Error("A goal decimal cannot divide by zero");
    let left = numerator < 0n ? -numerator : numerator;
    let right = denominator < 0n ? -denominator : denominator;
    while (right !== 0n) [left, right] = [right, left % right];
    const divisor = denominator < 0n ? -left : left;
    this.numerator = numerator / divisor;
    this.denominator = denominator / divisor;
  }
  static of(text: string): GoalDecimal {
    const value = decimal(text);
    return new GoalDecimal(value.coefficient, 10n ** BigInt(value.places));
  }
  add(other: GoalDecimal) {
    return new GoalDecimal(
      this.numerator * other.denominator + other.numerator * this.denominator,
      this.denominator * other.denominator,
    );
  }
  subtract(other: GoalDecimal) {
    return this.add(new GoalDecimal(-other.numerator, other.denominator));
  }
  multiply(other: GoalDecimal) {
    return new GoalDecimal(
      this.numerator * other.numerator,
      this.denominator * other.denominator,
    );
  }
  divide(other: GoalDecimal) {
    return new GoalDecimal(
      this.numerator * other.denominator,
      this.denominator * other.numerator,
    );
  }
  compare(other: GoalDecimal) {
    const difference = this.subtract(other);
    return difference.numerator * difference.denominator;
  }
  get zero() {
    return this.numerator === 0n;
  }
  text(minimumPlaces = 0) {
    const negative = this.numerator * this.denominator < 0n;
    const numerator = this.numerator < 0n ? -this.numerator : this.numerator;
    const denominator =
      this.denominator < 0n ? -this.denominator : this.denominator;
    let remainder = numerator % denominator;
    let fraction = "";
    // Non-terminating divisions retain 36 places. Finite decimals retain every digit.
    let reduced = denominator;
    while (reduced % 2n === 0n) reduced /= 2n;
    while (reduced % 5n === 0n) reduced /= 5n;
    while (remainder !== 0n && (reduced === 1n || fraction.length < 36)) {
      remainder *= 10n;
      fraction += String(remainder / denominator);
      remainder %= denominator;
    }
    fraction = fraction.padEnd(minimumPlaces, "0");
    return `${negative ? "-" : ""}${String(numerator / denominator)}${fraction ? `.${fraction}` : ""}`;
  }
}
const ONE = GoalDecimal.of("1");
const TWO = GoalDecimal.of("2");
export function paceStatus(
  pace: GoalDecimal,
  direction: GoalDirection,
  rules: StatusRules,
): "on_track" | "at_risk" | "off_track" {
  if (direction === "in_band") {
    const delta = pace.subtract(ONE);
    const distance =
      delta.compare(GoalDecimal.of("0")) < 0n ? ONE.subtract(pace) : delta;
    return distance.compare(GoalDecimal.of(rules.band.on_track)) <= 0n
      ? "on_track"
      : distance.compare(GoalDecimal.of(rules.band.at_risk)) <= 0n
        ? "at_risk"
        : "off_track";
  }
  const value = direction === "lower_is_better" ? TWO.subtract(pace) : pace;
  return value.compare(GoalDecimal.of(rules.at_risk)) >= 0n
    ? "on_track"
    : value.compare(GoalDecimal.of(rules.off_track)) >= 0n
      ? "at_risk"
      : "off_track";
}
export function goalArithmetic(
  node: Pick<PlanNode, "target" | "direction">,
  rules: StatusRules,
  numbers: {
    so_far: string | null;
    target_to_date: string | null;
    full_target: string | null;
    last_year: string | null;
  },
) {
  const { target, direction } = node;
  const actual =
    numbers.so_far === null ? null : GoalDecimal.of(numbers.so_far);
  let toDate =
    numbers.target_to_date === null
      ? null
      : GoalDecimal.of(numbers.target_to_date);
  let full =
    numbers.full_target === null ? null : GoalDecimal.of(numbers.full_target);
  if (target.kind === "level") {
    toDate = target.value === null ? null : GoalDecimal.of(target.value);
    full = null;
  }
  if (target.kind === "vs_last_year") {
    if (target.value === null)
      throw new Error("A change goal needs its change");
    const factor = ONE.add(GoalDecimal.of(target.value));
    toDate = toDate?.multiply(factor) ?? null;
    full = full?.multiply(factor) ?? null;
  }
  const pace =
    actual === null || toDate === null || toDate.zero
      ? null
      : actual.divide(toDate);
  return {
    so_far: actual?.text() ?? null,
    target_to_date: toDate?.text() ?? null,
    full_target: full?.text() ?? null,
    last_year:
      numbers.last_year === null
        ? null
        : GoalDecimal.of(numbers.last_year).text(),
    pace: pace?.text(6) ?? null,
    gap:
      actual === null || toDate === null
        ? null
        : actual.subtract(toDate).text(),
    landing:
      target.kind === "level" ||
      actual === null ||
      full === null ||
      toDate === null ||
      pace === null
        ? null
        : actual.add(full.subtract(toDate).multiply(pace)).text(),
    status: pace === null ? null : paceStatus(pace, direction, rules),
  };
}
export function goalPeriod(input: string | undefined, year: number, now: Date) {
  const key =
    input ??
    `${String(year)}-Q${String(Math.floor(now.getUTCMonth() / 3) + 1)}`;
  if (
    !/^\d{4}(?:-Q[1-4]|-(?:0[1-9]|1[0-2]))?$/u.test(key) ||
    Number(key.slice(0, 4)) !== year
  )
    throw new ServiceError(
      400,
      "goals.invalid_period",
      "Choose a period in the plan's year.",
      undefined,
      {
        field: "period",
        value: key,
        rule: "YYYY, YYYY-Qn or YYYY-MM in the plan year",
        suggestion: `Use ${String(year)}-Q1.`,
      },
    );
  const month =
    key.length === 4
      ? 0
      : key.includes("Q")
        ? (Number(key.at(-1)) - 1) * 3
        : Number(key.slice(-2)) - 1;
  const months = key.length === 4 ? 12 : key.includes("Q") ? 3 : 1;
  return {
    key,
    start: new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10),
    end: new Date(Date.UTC(year, month + months, 0)).toISOString().slice(0, 10),
  };
}
export function lastYear(date: string) {
  const at = new Date(date);
  const year = at.getUTCFullYear() - 1;
  const last = new Date(Date.UTC(year, at.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(year, at.getUTCMonth(), Math.min(at.getUTCDate(), last)),
  )
    .toISOString()
    .slice(0, 10);
}
/** A hidden parent contributes only its visible descendants, preserving their order. */
export function visibleGoalTree<T extends { metric: string; children: T[] }>(
  nodes: readonly T[],
  visible: ReadonlySet<string>,
): T[] {
  return nodes.flatMap((node) => {
    const children = visibleGoalTree(node.children, visible);
    return visible.has(node.metric) ? [{ ...node, children }] : children;
  });
}
export function flattenGoals<T extends { children: T[] }>(
  nodes: readonly T[],
): T[] {
  return nodes.flatMap((node) => [node, ...flattenGoals(node.children)]);
}

export type GoalQueryRows = Map<string, Map<string, string | null>>;
export function goalRows(
  node: PlanNode,
  rules: StatusRules,
  windows: {
    actual: GoalQueryRows;
    before: GoalQueryRows;
    full: GoalQueryRows;
    prior_full: GoalQueryRows;
  },
  budgeted: boolean,
  isSplit: boolean,
  hasSoFar: boolean,
) {
  const { actual, before, full, prior_full } = windows;
  const value = (rows: GoalQueryRows, member: string, key: string) =>
    rows.get(member)?.get(key) ?? null;
  const budgetKey = planKey(node.metric);
  const members = isSplit
    ? [...new Set([...actual.keys(), ...before.keys(), ...full.keys()])].sort()
    : [""];
  return members
    .filter(
      (member) =>
        !isSplit ||
        [actual, before, full, prior_full].some(
          (rows) =>
            value(rows, member, node.metric) !== null ||
            (budgeted && value(rows, member, budgetKey) !== null),
        ),
    )
    .map((member) => {
      const actualValue = value(actual, member, node.metric);
      const hasBudget =
        budgeted &&
        (value(actual, member, budgetKey) !== null ||
          value(full, member, budgetKey) !== null);
      const result = goalArithmetic(node, rules, {
        so_far: actualValue ?? (isSplit && hasBudget && hasSoFar ? "0" : null),
        target_to_date:
          node.target.kind === "budget"
            ? value(actual, member, budgetKey)
            : value(before, member, node.metric),
        full_target:
          node.target.kind === "budget"
            ? value(full, member, budgetKey)
            : value(prior_full, member, node.metric),
        last_year: value(before, member, node.metric),
      });
      return {
        value: member,
        ...result,
        ...(!budgeted
          ? {
              target_to_date: null,
              full_target: null,
              pace: null,
              gap: null,
              landing: null,
              status: null,
            }
          : {}),
      };
    });
}

export const planKey = (key: string) => {
  const separator = key.indexOf(".");
  return `${key.slice(0, separator)}.plan_${key.slice(separator + 1)}`;
};

/**
 * Most goal metric lookups one goals read runs at once. Each lookup is a
 * catalog read that holds one database connection for its snapshot, and a
 * read that waits two seconds for a connection answers 503. Four stay well
 * inside the api's pool of ten, so a plan of any size never queues on its own
 * lookups and leaves connections for the reader's other requests.
 */
export const MAX_GOAL_LOOKUPS = 4;

/**
 * Every value, once all the work has settled; the first failure otherwise.
 * A started lookup writes its own audit row, so the read waits for all of
 * them before it answers, failed or not, and none runs on after the answer.
 */
export async function allSettledOrFirstFailure<T>(
  work: readonly Promise<T>[],
): Promise<T[]> {
  const settled = await Promise.allSettled(work);
  const values: T[] = [];
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
    values.push(outcome.value);
  }
  return values;
}

/**
 * Looks up each key once, at most `open` at a time; a later ask of the same
 * key waits on the first. Once a lookup fails the read has failed, so no
 * waiting lookup starts and each answers with that failure.
 */
export function goalLookups(
  lookUp: (key: string) => Promise<boolean>,
  open = MAX_GOAL_LOOKUPS,
): (key: string) => Promise<boolean> {
  const asked = new Map<string, Promise<boolean>>();
  const waiting: (() => void)[] = [];
  let running = 0;
  let failure: { error: unknown } | undefined;
  async function run(key: string): Promise<boolean> {
    if (running < open) running += 1;
    else
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    try {
      if (failure !== undefined) throw failure.error;
      return await lookUp(key);
    } catch (error) {
      failure ??= { error };
      throw error;
    } finally {
      // A finished lookup hands its slot to the next waiting one.
      const next = waiting.shift();
      if (next === undefined) running -= 1;
      else next();
    }
  }
  return (key) => {
    let found = asked.get(key);
    if (found === undefined) {
      found = run(key);
      asked.set(key, found);
    }
    return found;
  };
}
