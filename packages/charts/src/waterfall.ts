import { isDecimal } from "@metrics-book/charts";
import type { Range } from "@metrics-book/charts/page-filters";
import { figureOf, type FigureFilter } from "@metrics-book/charts/page-queries";

// A page's declared and resolved waterfall. The page read, Markdown and
// browser must use the same dates, part keys and rules for missing values.
export type WaterfallRef = {
  dataset: string;
  metric: string;
  where?: FigureFilter[];
};
type Better = "up" | "down" | "neither";
type Scale = "zoomed" | "zero";
type Step = {
  terms: WaterfallRef[];
  label: string | null;
  sign: 1 | -1;
  better: Better;
};
export type WaterfallSpec = {
  count: WaterfallRef;
  start: WaterfallRef | null;
  steps: Step[];
  label: string | null;
  rest: string;
  scale: Scale;
  compare: boolean;
  completedDays: boolean;
  emptyStartZero: boolean;
};
export type WaterfallRanges = {
  range: Range;
  comparison: Range | null;
  /** The complete days of `range` that the comparison is set against (`PageFilters.whole`). */
  whole?: Range | undefined;
};
export type WaterfallRequest = {
  ref: WaterfallRef;
  part: string;
  range: Range;
};
export type WaterfallRow = {
  kind: "opening" | "step" | "rest" | "closing";
  label: string;
  current: Amount | null;
  comparison: Amount | null;
  /** The value `comparison` is set against: `current`, or its complete days' (`WaterfallRanges.whole`). */
  base: Amount | null;
  better: Better;
  withheld: boolean;
  missingComparison?: boolean;
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const named = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function reference(value: unknown): WaterfallRef | null {
  if (!record(value) || !named(value.dataset)) return null;
  const figure = figureOf(value);
  if (!figure || !named(figure.metric)) return null;
  return { dataset: value.dataset, ...figure };
}

/** Reject the entire block if any term cannot be resolved. Dropping one
 * term could turn a filtered figure into an unrestricted one. */
export function waterfallOf(
  inputs: Readonly<Record<string, unknown>>,
): WaterfallSpec | null {
  const count = reference(inputs.count);
  const start = reference(inputs.start);
  const entries = inputs.steps;
  if (
    !count ||
    count.where ||
    (inputs.start !== undefined && (!start || start.where)) ||
    !Array.isArray(entries) ||
    !entries.length ||
    entries.length > 8
  )
    return null;
  const steps: Step[] = [];
  for (const entry of entries as unknown[]) {
    if (
      !record(entry) ||
      !Array.isArray(entry.terms) ||
      !entry.terms.length ||
      entry.terms.length > 4
    )
      return null;
    const terms: WaterfallRef[] = [];
    for (const item of entry.terms as unknown[]) {
      const term = reference(item);
      if (!term) return null;
      terms.push(term);
    }
    const label = named(entry.label) ? entry.label : null;
    if (!label && (terms.length > 1 || terms[0]?.where)) return null;
    const sign = entry.sign ?? 1;
    const better = entry.better ?? "up";
    if (
      (sign !== 1 && sign !== -1) ||
      (better !== "up" && better !== "down" && better !== "neither")
    )
      return null;
    steps.push({ terms, label, sign, better });
  }
  return {
    count,
    start,
    steps,
    label: named(inputs.label) ? inputs.label : null,
    rest: named(inputs.rest) ? inputs.rest : "Other",
    scale: inputs.scale === "zero" ? "zero" : "zoomed",
    compare: inputs.compare !== false,
    completedDays: inputs.completed_days === true,
    emptyStartZero: inputs.empty_start === "zero",
  };
}

export const waterfallRefs = (spec: WaterfallSpec): WaterfallRef[] => [
  spec.count,
  ...(spec.start ? [spec.start] : []),
  ...spec.steps.flatMap((step) => step.terms),
];

const DAY = 86_400_000;
const offset = (day: string, days: number) =>
  new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);

/**
 * The days a waterfall reads: the page's, with today so far. With
 * `completed_days` it draws the complete days alone, and nothing while the
 * period has none.
 */
export function waterfallRanges(
  spec: WaterfallSpec,
  {
    range,
    comparison,
    whole,
    soFar,
    through,
  }: WaterfallRanges & {
    soFar?: boolean | undefined;
    through?: string | undefined;
  },
): WaterfallRanges | null {
  const previous = spec.compare ? comparison : null;
  if (!spec.completedDays)
    return { range, comparison: previous, ...(previous && whole && { whole }) };
  if (soFar === true) return null;
  const end =
    through !== undefined && through < range.end ? through : range.end;
  return { range: { start: range.start, end }, comparison: previous };
}

type Period = "current" | "comparison" | "whole";
const key = (period: Period, name: string) =>
  "waterfall:" + period + ":" + name;
const movement = (index: number, term: number) =>
  String(index) + ":" + String(term);

export function waterfallRequests(
  spec: WaterfallSpec,
  ranges: WaterfallRanges,
): WaterfallRequest[] {
  const requests: WaterfallRequest[] = [];
  function append(period: Period, range: Range) {
    const opening = spec.start ? range.start : offset(range.start, -1);
    requests.push(
      {
        ref: spec.start ?? spec.count,
        part: key(period, "opening"),
        range: { start: opening, end: opening },
      },
      {
        ref: spec.count,
        part: key(period, "closing"),
        range: { start: range.end, end: range.end },
      },
    );
    spec.steps.forEach((step, index) => {
      step.terms.forEach((ref, term) => {
        requests.push({ ref, part: key(period, movement(index, term)), range });
      });
    });
  }
  append("current", ranges.range);
  if (ranges.comparison) append("comparison", ranges.comparison);
  if (ranges.whole) append("whole", ranges.whole);
  return requests;
}

type Amount = number | string;
type Value = Amount | null | undefined;

// Keep warehouse decimal text until formatting. Bound both the amount of
// input and the scale before doing integer arithmetic on a scalar.
export function waterfallValue(value: unknown): Value {
  if (value === null) return null;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.length > 1024 || !isDecimal(value))
    return undefined;
  const exponent = Number(value.split(/[eE]/)[1] ?? 0);
  if (Math.abs(exponent) > 1024 || !Number.isFinite(Number(value)))
    return undefined;
  return value;
}

const negate = (value: Amount): Amount =>
  typeof value === "number"
    ? -value
    : value.startsWith("-")
      ? value.slice(1)
      : "-" + value.replace(/^\+/, "");

// The integer units have a common decimal scale. In particular, adding a
// cent to a large opening balance must not round it out of the residual.
export function decimalSum(values: readonly Amount[]): Amount {
  const parts = values.map((value) => {
    const [mantissa = "0", exponent = "0"] = String(value).split(/[eE]/);
    const [whole = "0", fraction = ""] = mantissa.split(".");
    return {
      units: BigInt(whole + fraction),
      power: Number(exponent) - fraction.length,
    };
  });
  const power = Math.min(0, ...parts.map((part) => part.power));
  const units = parts.reduce(
    (sum, part) => sum + part.units * 10n ** BigInt(part.power - power),
    0n,
  );
  if (units === 0n) return 0;
  if (power === 0 && Number.isSafeInteger(Number(units))) return Number(units);
  return String(units) + "e" + String(power);
}

export const waterfallDifference = (left: Amount, right: Amount): Amount =>
  decimalSum([left, negate(right)]);

/** Undefined is withheld or unavailable. Only an authorized empty result
 * (null) can mean zero movements, or a zero opening when declared. */
export function waterfallRows(
  spec: WaterfallSpec,
  ranges: WaterfallRanges,
  read: (part: string) => Value,
  label: (ref: WaterfallRef) => string,
): WaterfallRow[] {
  function values(period: Period) {
    const get = (name: string) => waterfallValue(read(key(period, name)));
    const first = get("opening");
    const opening = first === null && spec.emptyStartZero ? 0 : first;
    const closing = get("closing");
    const steps = spec.steps.map((step, index) => {
      const terms: Amount[] = [];
      for (const term of step.terms.keys()) {
        const value = get(movement(index, term));
        if (value === undefined) return undefined;
        terms.push(value ?? 0);
      }
      const sum = decimalSum(terms);
      return waterfallValue(step.sign === -1 && sum !== 0 ? negate(sum) : sum);
    });
    const rest = () => {
      if (opening == null || closing == null) return null;
      const movements = [closing, negate(opening)];
      for (const step of steps) {
        if (step == null) return null;
        movements.push(negate(step));
      }
      return waterfallValue(decimalSum(movements));
    };
    return { opening, closing, steps, rest: rest() };
  }
  const now = values("current");
  const prior = ranges.comparison ? values("comparison") : null;
  const whole = ranges.whole ? values("whole") : now;
  const rows: WaterfallRow[] = [];
  function add(
    kind: WaterfallRow["kind"],
    name: string,
    current: Value,
    comparison: Value,
    base: Value,
    better: Better,
  ) {
    rows.push({
      kind,
      label: name,
      current: current ?? null,
      comparison: comparison ?? null,
      base: base ?? null,
      better,
      ...(prior && comparison === null ? { missingComparison: true } : {}),
      withheld:
        current === undefined || (prior !== null && comparison === undefined),
    });
  }
  add(
    "opening",
    "Opening balance",
    now.opening,
    prior?.opening,
    whole.opening,
    "up",
  );
  spec.steps.forEach((step, index) => {
    const first = step.terms[0];
    if (first)
      add(
        "step",
        step.label ?? label(first),
        now.steps[index],
        prior?.steps[index],
        whole.steps[index],
        step.better,
      );
  });
  if (
    now.rest != null &&
    (!prior || prior.rest != null) &&
    (now.rest !== 0 || (prior?.rest ?? 0) !== 0)
  ) {
    add("rest", spec.rest, now.rest, prior?.rest, whole.rest, "neither");
  }
  add(
    "closing",
    "Closing balance",
    now.closing,
    prior?.closing,
    whole.closing,
    "up",
  );
  return rows;
}

export function waterfallFormats(
  spec: WaterfallSpec,
  rows: readonly WaterfallRow[],
  format: (ref: WaterfallRef) => string | null,
): (string | null)[] {
  return rows.map((row, index) => {
    if (row.kind === "opening" && spec.start) return format(spec.start);
    const terms =
      row.kind === "step" ? spec.steps[index - 1]?.terms : undefined;
    return terms?.length === 1 && terms[0]
      ? format(terms[0])
      : format(spec.count);
  });
}

export function waterfallChange(
  current: Amount | null,
  comparison: Amount | null,
): number | null {
  if (current === null || comparison === null || Number(comparison) === 0)
    return null;
  const change =
    Number(waterfallDifference(current, comparison)) / Number(comparison);
  return Number.isFinite(change) ? change || 0 : null;
}

export type WaterfallPlot = {
  low: number;
  high: number;
  baseline: number;
  bars: { from: number; to: number }[];
};

/** Lay out bars in data units. The view maps all those values through one
 * linear scale and labels any nonzero baseline, even for small movements. */
export function waterfallPlot(
  rows: readonly WaterfallRow[],
  scale: Scale,
): WaterfallPlot | null {
  const opening = Number(rows[0]?.current);
  const closing = Number(rows.at(-1)?.current);
  if (
    rows.length < 2 ||
    rows.some(
      (row) =>
        row.withheld ||
        row.missingComparison ||
        row.current == null ||
        !Number.isFinite(Number(row.current)),
    )
  )
    return null;
  let balance = opening;
  const bars = [{ from: 0, to: opening }];
  for (const row of rows.slice(1, -1)) {
    const from = balance;
    const movement = Number(row.current);
    balance += movement;
    if (movement !== 0 && balance === from) return null;
    if (!Number.isFinite(balance)) return null;
    bars.push({ from, to: balance });
  }
  const tolerance =
    Number.EPSILON *
    (rows.length + 1) *
    rows.reduce((sum, row) => sum + Math.abs(Number(row.current)), 0);
  if (Math.abs(balance - closing) > tolerance) return null;
  const levels = [...bars.map((bar) => bar.to), closing];
  const floor = Math.min(...levels);
  const peak = Math.max(...levels);
  const span = peak - floor;
  if (!Number.isFinite(span)) return null;
  const unit = 10 ** Math.floor(Math.log10(span || 1));
  const zoom =
    scale === "zoomed" && span > 0 && unit > 0
      ? Math.floor((floor - span * 0.55) / unit) * unit
      : 0;
  const baseline = peak < 0 ? zoom : Math.max(0, zoom);
  if (!Number.isFinite(baseline)) return null;
  const low = Math.min(baseline, floor);
  const high = Math.max(baseline, peak);
  bars[0] = { from: baseline, to: opening };
  bars.push({ from: baseline, to: closing });
  return { low, high: high === low ? low + 1 : high, baseline, bars };
}
