import { rangeFilter, type Range } from "@metrics-book/charts/page-filters";

// A profit and loss statement: governed metrics as lines, top to bottom, each
// added or taken off, with subtotals and nested lines. The browser, the api's
// page read and its Markdown all read a block's lines through this module, so
// the three name its parts and build its queries alike
// (docs/decisions/pages.md, "Profit and loss").

export type LineRef = { metric: string; dataset: string };

export type StatementGrain = "month" | "week";

/**
 * What a line is: an amount that adds up (`line`), a governed rate shown
 * beside the amounts and added to nothing (`ratio`), or a band that starts a
 * part of the statement and holds no number (`section`).
 */
export type StatementKind = "line" | "ratio" | "section";

/** One line of a statement, in the order it reads, top to bottom. */
export type StatementLine = {
  /** The line's place in the whole statement, nested lines included. */
  index: number;
  kind: StatementKind;
  /** The metric the line shows; null for a group that only names its lines. */
  ref: LineRef | null;
  /** The declared label; the metric's own label otherwise. */
  label: string | null;
  /** How the line counts toward its parent: 1 adds, -1 takes off. */
  sign: 1 | -1;
  /** How the line counts toward the statement's bottom line: its sign times each parent's. */
  effective: 1 | -1;
  /** A subtotal of the lines above it, drawn with a rule. */
  total: boolean;
  /** The line every line's share is a share of, such as net sales. */
  base: boolean;
  depth: number;
  parent: number | null;
  children: number[];
};

/** A statement shows at most this many lines and nests at most this deep. */
export const STATEMENT_MAX_LINES = 40;
export const STATEMENT_MAX_DEPTH = 3;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const refOf = (value: unknown): LineRef | null =>
  isRecord(value) &&
  typeof value.metric === "string" &&
  typeof value.dataset === "string"
    ? { metric: value.metric, dataset: value.dataset }
    : null;

/**
 * A block's lines as the page catalog resolves them, flattened in reading
 * order; empty when a line is neither a resolved metric nor a labelled group,
 * which `mb check` refuses before deploy.
 */
export function statementLines(
  inputs: Readonly<Record<string, unknown>>,
): StatementLine[] {
  const lines: StatementLine[] = [];
  const walk = (
    value: unknown,
    depth: number,
    parent: StatementLine | null,
  ): boolean => {
    if (!Array.isArray(value) || value.length === 0) return false;
    for (const entry of value) {
      if (!isRecord(entry) || lines.length >= STATEMENT_MAX_LINES) return false;
      if (typeof entry.section === "string") {
        // A band between parts of the statement, only at its top level.
        if (parent !== null) return false;
        lines.push({
          index: lines.length,
          kind: "section",
          ref: null,
          label: entry.section,
          sign: 1,
          effective: 1,
          total: false,
          base: false,
          depth,
          parent: null,
          children: [],
        });
        continue;
      }
      const ref = refOf(entry.metric);
      const ratio = entry.ratio === true;
      const label =
        typeof entry.label === "string" && entry.label !== ""
          ? entry.label
          : null;
      const nested = entry.lines !== undefined;
      if (ref === null && (label === null || !nested)) return false;
      // A rate adds to nothing, so it stands alone at the top level.
      if (ratio && (ref === null || nested || parent !== null)) return false;
      const sign = entry.sign === -1 ? -1 : 1;
      const line: StatementLine = {
        index: lines.length,
        kind: ratio ? "ratio" : "line",
        ref,
        label,
        sign: ratio ? 1 : sign,
        effective: ratio
          ? 1
          : parent === null
            ? sign
            : sign === 1
              ? parent.effective
              : (-parent.effective as 1 | -1),
        total: !ratio && entry.total === true,
        base: !ratio && entry.base === true,
        depth,
        parent: parent?.index ?? null,
        children: [],
      };
      lines.push(line);
      parent?.children.push(line.index);
      if (nested) {
        if (depth + 1 >= STATEMENT_MAX_DEPTH) return false;
        if (!walk(entry.lines, depth + 1, line)) return false;
      }
    }
    return true;
  };
  return walk(inputs.lines, 0, null) ? lines : [];
}

export const statementGrain = (
  inputs: Readonly<Record<string, unknown>>,
): StatementGrain => (inputs.grain === "week" ? "week" : "month");

/** The statement compares with the page's comparison period unless it says not to. */
export const statementCompares = (inputs: Readonly<Record<string, unknown>>) =>
  inputs.compare !== false;

/** The lines a query answers: the lines of one dataset whose metrics share a date field. */
export type StatementGroup = {
  /** The group's place, by its first line: the same on every side given the same dates. */
  index: number;
  dataset: string;
  date: string;
  lines: number[];
};

/**
 * The statement's lines that read a metric, grouped into one query per
 * dataset and date field, in the order their first line reads. A metric with
 * no date field is in no group: the period cannot hold it.
 */
export function statementGroups(
  lines: readonly StatementLine[],
  dateOf: (index: number) => string | null,
): StatementGroup[] {
  const groups = new Map<string, StatementGroup>();
  for (const line of lines) {
    if (line.ref === null) continue;
    const date = dateOf(line.index);
    if (date === null) continue;
    const key = JSON.stringify([line.ref.dataset, date]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        index: groups.size,
        dataset: line.ref.dataset,
        date,
        lines: [],
      };
      groups.set(key, group);
    }
    group.lines.push(line.index);
  }
  return [...groups.values()];
}

/** Several metrics of one dataset, one row per grain step, `value_0` onwards in request order. */
export const statementColumnsAql = (
  metrics: readonly string[],
  date: string,
  range: Range,
  grain: StatementGrain,
) =>
  `explore { dimensions { bucket: ${date} | ${grain}() } measures { ${metrics.map((metric, index) => `value_${String(index)}: ${metric}`).join(", ")} } filters { ${rangeFilter(date, range)} } sorts { bucket asc } }`;

/**
 * The names a page read gives a statement's parts: each line's total over the
 * period and its comparison (scalars the planner merges with every other of
 * their dataset), and one query per group for the period's columns.
 */
export const statementParts = {
  total: (index: number, period: "current" | "comparison" | "whole") =>
    `profit_and_loss:${String(index)}:${period}`,
  columns: (group: number) => `profit_and_loss:columns:${String(group)}`,
} as const;

/**
 * A line's raw values, and the values a reader sees: a line taken off shows
 * as a negative amount, so every column adds down to the bottom line. A
 * group with no metric of its own is the sum of its lines, and has no value
 * when one of them is `withheld` from the reader: the rest is not its sum.
 */
export function statementValues(
  lines: readonly StatementLine[],
  raw: (index: number) => number | null,
  withheld: ReadonlySet<number> = new Set(),
): (number | null)[] {
  const own: (number | null)[] = lines.map(() => null);
  const resolve = (line: StatementLine): number | null => {
    if (withheld.has(line.index)) return null;
    if (line.ref !== null) return raw(line.index);
    let sum: number | null = null;
    for (const child of line.children) {
      const each = lines[child];
      if (each === undefined) continue;
      const value = resolve(each);
      if (value === null) continue;
      sum = (sum ?? 0) + each.sign * value;
    }
    return sum;
  };
  for (const line of lines) own[line.index] = resolve(line);
  return lines.map((line) => {
    const value = own[line.index];
    return value === null || value === undefined
      ? null
      : line.effective * value;
  });
}

/**
 * The withheld lines, and each group that would sum one: a group with no
 * metric of its own holding a withheld line at any depth.
 */
export function statementWithheld(
  lines: readonly StatementLine[],
  refused: ReadonlySet<number>,
): ReadonlySet<number> {
  const holds = (index: number): boolean => {
    const line = lines[index];
    if (line === undefined) return false;
    return line.ref === null
      ? line.children.some(holds)
      : refused.has(line.index);
  };
  return new Set(lines.flatMap(({ index }) => (holds(index) ? [index] : [])));
}

/** A line's share of the base line, both as a reader sees them; null without a base or a value. */
export function statementShare(
  value: number | null,
  base: number | null,
): number | null {
  if (value === null || base === null || base === 0) return null;
  return value / Math.abs(base);
}

/**
 * A line's change on the comparison, both as a reader sees them, said on the
 * line's own amount (costs up 8%), and whether that is good for the bottom
 * line: a shown value rising always is, because a cost shows negative.
 */
export function statementChange(
  current: number | null,
  comparison: number | null,
  effective: 1 | -1,
): { change: number | null; better: boolean | null } {
  return amountChange(current, comparison, effective);
}

/**
 * A rate's change on the comparison, in points of the rate (0.012 is 1.2
 * points), and whether that is good: by the metric's declared direction,
 * and higher when it declares none.
 */
export function ratioChange(
  current: number | null,
  comparison: number | null,
  lowerIsBetter: boolean,
): { change: number | null; better: boolean | null } {
  if (current === null || comparison === null)
    return { change: null, better: null };
  const delta = current - comparison;
  return {
    change: delta,
    better: delta === 0 ? null : lowerIsBetter ? delta < 0 : delta > 0,
  };
}

function amountChange(
  current: number | null,
  comparison: number | null,
  effective: 1 | -1,
): { change: number | null; better: boolean | null } {
  if (current === null || comparison === null)
    return { change: null, better: null };
  const delta = current - comparison;
  return {
    change:
      comparison === 0 ? null : (effective * delta) / Math.abs(comparison),
    better: delta === 0 ? null : delta > 0,
  };
}

/**
 * The bottom line: the last amount at the top level, when it is a total;
 * the rates and bands after it do not move it.
 */
export function bottomLine(lines: readonly StatementLine[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined || line.depth !== 0 || line.kind !== "line")
      continue;
    return line.total ? line.index : null;
  }
  return null;
}

/** The grain steps a period holds, as the query's buckets name them: each month's or week's first day. */
export function statementSteps(range: Range, grain: StatementGrain): string[] {
  const steps: string[] = [];
  const start = new Date(`${range.start}T00:00:00Z`);
  const end = new Date(`${range.end}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return [];
  const at =
    grain === "month"
      ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1))
      : new Date(start.getTime() - ((start.getUTCDay() + 6) % 7) * 86_400_000);
  while (at <= end && steps.length < 120) {
    steps.push(at.toISOString().slice(0, 10));
    if (grain === "month") at.setUTCMonth(at.getUTCMonth() + 1);
    else at.setUTCDate(at.getUTCDate() + 7);
  }
  return steps;
}

/** Whether the period ends before the step does, so the step's column holds part of it. */
export function stepToDate(
  step: string,
  range: Range,
  grain: StatementGrain,
): boolean {
  const last = new Date(`${step}T00:00:00Z`);
  if (grain === "month") {
    last.setUTCMonth(last.getUTCMonth() + 1);
    last.setUTCDate(0);
  } else last.setUTCDate(last.getUTCDate() + 6);
  return range.end < last.toISOString().slice(0, 10);
}
