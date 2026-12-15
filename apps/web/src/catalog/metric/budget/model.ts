import { sentence } from "../../../shell/text";
import {
  isClosed,
  labelOf,
  shareOf,
  spanOf,
  type Grain,
  type Period,
  type RecordGrain,
} from "./periods";
import { budgetValue, type BudgetRecord, type WriteItem } from "./queries";

/**
 * How a target reads: an amount is reached over a period, so its parts add up
 * to it; a level, such as a rate, holds in every part and is never added up.
 */
export type Kind = "amount" | "level";

/** The level of one target entry: the total, or the values of one dimension. */
export type By = string | null;

export const keyOf = (value: string, from: string) => `${value}|${from}`;

export type Model = {
  /** The stored target by value and period start; the total's value is "". */
  stored: Map<string, BudgetRecord>;
  /** The level each period is entered at; absent when nothing is entered. */
  levels: Map<string, By>;
  /** The level the records use, when they agree: those at the grain shown, or else all. */
  entered: By | undefined;
  /** Every value of the chosen dimension: the data's plus any a record names. */
  values: string[];
};

/** The first dimension a record narrows by: a split record has exactly one. */
export const dimensionOf = (record: BudgetRecord): By =>
  Object.keys(record.narrow)[0] ?? null;
export const valueOf = (record: BudgetRecord) =>
  Object.values(record.narrow)[0] ?? "";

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
  const elsewhere = new Set<By>();
  const values = new Set(members);
  for (const record of records) {
    if (record.hidden || record.from === null) continue;
    const level = dimensionOf(record);
    if (level !== null && level === by) values.add(valueOf(record));
    if (record.attach_grain !== grain) {
      elsewhere.add(level);
      continue;
    }
    stored.set(keyOf(valueOf(record), record.from), record);
    const before = levels.get(record.from);
    // A period holding more than one level keeps the split, which is the
    // level the database would refuse a total next to.
    if (before === undefined || before === null) levels.set(record.from, level);
    seen.add(level);
  }
  const used = seen.size > 0 ? seen : elsewhere;
  const only = used.size === 1 ? [...used][0] : undefined;
  return {
    stored,
    levels,
    entered: only,
    values: [...values].sort((a, b) => a.localeCompare(b)),
  };
}

/** A record with its period, which every live target has. */
type Placed = BudgetRecord & { from: string; to: string };
const placed = (record: BudgetRecord): record is Placed =>
  !record.hidden && record.from !== null && record.to !== null;

/**
 * The live targets at another grain that share days with each period, by the
 * period's first day: one period has one grain, so they hold it.
 */
export function heldBy(
  records: readonly BudgetRecord[],
  periods: readonly Period[],
): Map<string, Placed[]> {
  const others = records
    .filter(placed)
    .filter((record) => record.attach_grain !== periods[0]?.grain);
  const held = new Map<string, Placed[]>();
  for (const period of periods) {
    const meeting = others.filter(
      (record) => record.from <= period.to && record.to >= period.from,
    );
    if (meeting.length > 0) held.set(period.from, meeting);
  }
  return held;
}

/**
 * A period's target as the records of any grain give it, or null when they
 * give none: the sum of parts that cover it whole for an amount, the one value
 * every part shares for a level. A longer period's level holds in its parts;
 * its amount has no part until someone enters it.
 */
export function targetOf(
  records: readonly BudgetRecord[],
  period: Pick<Period, "from" | "to">,
  kind: Kind,
  /** One value of the split, or the whole metric. */
  value?: string,
): string | null {
  const live = records
    .filter(placed)
    .filter((record) => value === undefined || valueOf(record) === value);
  const parts = live.filter(
    (record) => record.from >= period.from && record.to <= period.to,
  );
  if (parts.length === 0) {
    const around = live.find(
      (record) => record.from <= period.from && record.to >= period.to,
    );
    return kind === "level" &&
      around !== undefined &&
      (value !== undefined || dimensionOf(around) === null)
      ? (budgetValue(around) ?? null)
      : null;
  }
  const days = new Map<string, number>();
  const texts: string[] = [];
  for (const part of parts) {
    const text = budgetValue(part);
    if (text === undefined) return null;
    texts.push(text);
    const name = valueOf(part);
    days.set(name, (days.get(name) ?? 0) + spanOf(part.from, part.to));
  }
  const whole = spanOf(period.from, period.to);
  if ([...days.values()].some((covered) => covered !== whole)) return null;
  if (kind === "amount") return sumOf(texts);
  if (value === undefined && dimensionOf(parts[0] as Placed) !== null)
    return null;
  return texts.every((text) => Number(text) === Number(texts[0]))
    ? (texts[0] ?? null)
    : null;
}

/** One target of a longer period: a record for the total, or one per split value. */
export type Held = {
  grain: RecordGrain;
  from: string;
  to: string;
  label: string;
  by: By;
  records: Placed[];
  /** The periods shown that make it up, or null when the view holds only some. */
  parts: Period[] | null;
};

/** The targets of longer periods that hold the periods shown, each once. */
export function longerTargets(
  held: ReadonlyMap<string, readonly Placed[]>,
  periods: readonly Period[],
): Held[] {
  const found = new Map<string, Held>();
  for (const period of periods)
    for (const record of held.get(period.from) ?? []) {
      const span = spanOf(record.from, record.to);
      if (span <= spanOf(period.from, period.to)) continue;
      const grain = record.attach_grain as RecordGrain;
      const key = `${grain}|${record.from}`;
      const entry = found.get(key);
      if (entry !== undefined) {
        if (!entry.records.includes(record)) entry.records.push(record);
        continue;
      }
      const parts = periods.filter(
        (each) => each.from >= record.from && each.to <= record.to,
      );
      const covered = parts.reduce(
        (total, each) => total + spanOf(each.from, each.to),
        0,
      );
      found.set(key, {
        grain,
        from: record.from,
        to: record.to,
        label: labelOf(grain, record.from),
        by: dimensionOf(record),
        records: [record],
        parts: covered === span ? parts : null,
      });
    }
  return [...found.values()];
}

/**
 * A longer target written out over the periods that make it up, as entries to
 * check and change: an amount is shared, a level repeats.
 */
export function writtenOut(
  held: Held,
  kind: Kind,
  scale: number,
): Map<string, string> {
  const drafts = new Map<string, string>();
  const parts = held.parts ?? [];
  for (const record of held.records) {
    const text = budgetValue(record);
    if (text === undefined || parts.length === 0) continue;
    const shares =
      kind === "amount"
        ? shareOf(text, parts.length, scale)
        : parts.map(() => text);
    parts.forEach((part, index) => {
      drafts.set(keyOf(valueOf(record), part.from), shares[index] ?? "");
    });
  }
  return drafts;
}

const possessive = (team: string) =>
  team.endsWith("s") ? `${team}'` : `${team}'s`;

/**
 * What a person who may not set the target is told: the teams the metric's
 * owner tags name, as the API's owners do, or admins alone without a tag. A
 * team in a folder is set by the owners of that folder and of those above it.
 * It names teams, never people (1 December 2026).
 */
export function notOwnerReason(
  tags: readonly string[],
  keys: readonly string[],
): string {
  // As the owner rule reads them: an empty `budget:` names no team.
  const paths = keys.flatMap((key) =>
    tags
      .filter((tag) => tag.startsWith(`${key}:`) && tag.length > key.length + 1)
      .map((tag) =>
        tag
          .slice(key.length + 1)
          .split(".")
          .map(sentence),
      ),
  );
  const folder = paths.find((path) => path.length > 1);
  if (folder !== undefined)
    return `Only the target owners of ${folder.join(" / ")}, or of a folder above it, and admins can set this target.`;
  const teams = paths.map(([team = ""]) => possessive(team));
  const last = teams.pop();
  if (last === undefined) return "Only admins can set this target.";
  const named = teams.length === 0 ? last : `${teams.join(", ")} or ${last}`;
  return `Only ${named} target owners and admins can set this target.`;
}

/** Why a cell cannot be edited, or null when it can. */
export function lockReason(
  model: Model,
  period: Period,
  by: By,
  now: Date,
  /** Set when the person may not set this metric's target at all. */
  notOwner: string | null = null,
  /** The targets at another grain that hold the period and stay. */
  held: readonly Placed[] = [],
): string | null {
  if (notOwner !== null) return notOwner;
  if (isClosed(period, now))
    return "Closed: this period starts before the current month. Its target changes through a pull request that says the number will change.";
  const [other] = held;
  if (other !== undefined) {
    const grain = other.attach_grain as RecordGrain;
    return other.from >= period.from && other.to <= period.to
      ? `Set by ${grain}. ${period.label} has one target or a target for each ${grain}, never both.`
      : `Part of the target for ${labelOf(grain, other.from)}.`;
  }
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
