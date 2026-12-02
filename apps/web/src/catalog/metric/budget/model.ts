import { sentence } from "../../../shell/text";
import { isClosed, type Grain, type Period } from "./periods";
import type { BudgetRecord, WriteItem } from "./queries";

/** The level of one budget entry: the total, or the values of one dimension. */
export type By = string | null;

export const keyOf = (value: string, from: string) => `${value}|${from}`;

export type Model = {
  /** The stored budget by value and period start; the total's value is "". */
  stored: Map<string, BudgetRecord>;
  /** The level each period is entered at; absent when nothing is entered. */
  levels: Map<string, By>;
  /** The level the year's records use, when they agree. */
  entered: By | undefined;
  /** Every value of the chosen dimension: the data's plus any a record names. */
  values: string[];
};

/** The first dimension a record narrows by: a split record has exactly one. */
const dimensionOf = (record: BudgetRecord): By =>
  Object.keys(record.narrow)[0] ?? null;
const valueOf = (record: BudgetRecord) => Object.values(record.narrow)[0] ?? "";

/** Reads the records of the chosen grain into the lookups the grid needs. */
export function buildModel(
  records: readonly BudgetRecord[],
  grain: Grain,
  by: By,
  members: readonly string[],
): Model {
  const stored = new Map<string, BudgetRecord>();
  const levels = new Map<string, By>();
  const seen = new Set<By>();
  const values = new Set(members);
  for (const record of records) {
    if (record.hidden || record.attach_grain !== grain || record.from === null)
      continue;
    const level = dimensionOf(record);
    stored.set(keyOf(valueOf(record), record.from), record);
    const before = levels.get(record.from);
    // A period holding more than one level keeps the split, which is the
    // level the database would refuse a total next to.
    if (before === undefined || before === null) levels.set(record.from, level);
    seen.add(level);
    if (level !== null && level === by) values.add(valueOf(record));
  }
  const only = seen.size === 1 ? [...seen][0] : undefined;
  return {
    stored,
    levels,
    entered: only,
    values: [...values].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * What a person who may not set the budget is told: the teams its `budget:`
 * tags name, as the API's budget owners do, or admins alone without a tag.
 * It names teams, never people (1 December 2026).
 */
export function notOwnerReason(tags: readonly string[]): string {
  const teams = tags
    // As the budget owner rule reads them: an empty `budget:` names no team.
    .filter((tag) => tag.startsWith("budget:") && tag.length > "budget:".length)
    .map((tag) => sentence(tag.slice("budget:".length)))
    .map((team) => (team.endsWith("s") ? `${team}'` : `${team}'s`));
  const last = teams.pop();
  if (last === undefined) return "Only admins can set this budget.";
  const named = teams.length === 0 ? last : `${teams.join(", ")} or ${last}`;
  return `Only ${named} budget owners and admins can set this budget.`;
}

/** Why a cell cannot be edited, or null when it can. */
export function lockReason(
  model: Model,
  period: Period,
  by: By,
  now: Date,
  /** Set when the person may not set this metric's budget at all. */
  notOwner: string | null = null,
): string | null {
  if (notOwner !== null) return notOwner;
  if (isClosed(period, now))
    return "Closed: this period starts before the current month. Change it in a pull request that names the metric in expected_changes.";
  const level = model.levels.get(period.from);
  if (level === undefined || level === by) return null;
  return level === null
    ? "Entered as a total. Hide the existing total before entering by values."
    : `Entered by ${level.replaceAll("_", " ")}. Use the existing split dimension, or hide its records before changing dimension.`;
}

/** The sum of a period's split values, as an exact decimal string. */
export function sumOf(values: readonly string[]): string | null {
  if (values.length === 0) return null;
  const scale = Math.max(
    ...values.map((value) => value.split(".")[1]?.length ?? 0),
  );
  let total = 0n;
  for (const value of values) {
    const [whole = "0", fraction = ""] = value.split(".");
    const negative = whole.startsWith("-");
    const units = BigInt(whole.replace("-", "") + fraction.padEnd(scale, "0"));
    total += negative ? -units : units;
  }
  const sign = total < 0n ? "-" : "";
  const digits = (total < 0n ? -total : total)
    .toString()
    .padStart(scale + 1, "0");
  return scale === 0
    ? `${sign}${digits}`
    : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

/** The items of one write: every changed cell, as strings. */
export function itemsOf(
  metric: string,
  periods: readonly Period[],
  by: By,
  drafts: ReadonlyMap<string, string>,
): { item: WriteItem; key: string }[] {
  const items: { item: WriteItem; key: string }[] = [];
  for (const [key, text] of drafts) {
    const at = key.lastIndexOf("|");
    const value = key.slice(0, at);
    const from = key.slice(at + 1);
    const period = periods.find((candidate) => candidate.from === from);
    if (period === undefined) continue;
    items.push({
      key,
      item: {
        attach_metric: metric,
        attach_from: period.from,
        attach_to: period.to,
        attach_grain: period.grain,
        ...(by === null ? {} : { narrow: { [by]: value } }),
        fields: { value: text },
      },
    });
  }
  return items;
}

/**
 * Better or worse for a variance, by the metric's direction tag as the metric
 * values page reads it; a metric with no direction has no verdict.
 */
export function varianceTone(
  amount: number,
  tags: readonly string[],
): "better" | "worse" | undefined {
  const direction = tags
    .find((tag) => tag.startsWith("direction:"))
    ?.slice("direction:".length);
  if (amount === 0) return undefined;
  if (direction !== "higher_is_better" && direction !== "lower_is_better")
    return undefined;
  return amount > 0 === (direction === "higher_is_better") ? "better" : "worse";
}
