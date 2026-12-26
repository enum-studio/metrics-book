import { dataThrough, liveThrough } from "../../data-freshness";
import {
  differenceRoundsToZero,
  formatDifference,
  formatValue,
  percentDecimals,
} from "@metrics-book/charts";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { expectPublish } from "../../../api/answer-cache";
import { ApiError } from "../../../api/client";
import { treeQuery } from "../../../api/catalog";
import { LineView, type Line } from "../../../charts/line";
import { Select } from "../../../shell/page";
import { brandQuery } from "../../../shell/brand";
import { Hint } from "../../../shell/hint";
import { ErrorState, Loading } from "../../../shell/states";
import { calendarDate } from "../../../shell/dates";
import { pointsText, sentence } from "../../../shell/text";
import { MetricFailure } from "../../values/page";
import { MetricHeader } from "../header";
import { qualifiedMetricName } from "../identity";
import { ownersQuery, type Owners } from "../ownership";
import { metricQuery, type Metric } from "../queries";
import { FillDays } from "./fill";
import {
  BudgetGrid,
  type Cell,
  type Figures,
  type TargetGroup,
  type TargetRow,
} from "./grid";
import {
  buildModel,
  dimensionOf,
  heldBy,
  itemsOf,
  keyOf,
  lockReason,
  longerTargets,
  notOwnerReason,
  sumOf,
  targetOf,
  valueOf,
  varianceTone,
  writtenOut,
  type By,
  type Held,
} from "./model";
import {
  daysOf,
  entryOf,
  foldsOf,
  type Grain,
  GRAINS,
  isClosed,
  labelOf,
  linesOf,
  offeredYears,
  type Period,
  periodsOf,
  type Reading,
  readingsOf,
  type RecordGrain,
  runsOf,
  typedValue,
  variance,
} from "./periods";
import { PasteSheet, type Pasted } from "./paste";
import {
  actualsQuery,
  budgetRecordsQuery,
  budgetValue,
  latestQuery,
  valuesQuery,
  writeBudget,
  type WriteAnswer,
} from "./queries";
import type { BudgetState } from "./search";
import { useNameOf } from "../../../pages/value-names";

const route = getRouteApi(
  "/shell/tree/catalog/metrics/$dataset/$metric/budget",
);

/**
 * What to tell a person whom the metric's own value, and so its targets, are
 * withheld from; null for every other error. It is a rule, not a fault.
 */
const withheldText = (error: unknown) =>
  error instanceof ApiError &&
  (error.kind === "masked_field_use" || error.kind === "masked_field_denied")
    ? error.message
    : null;

/** The refusal's own words for a cell: code, rule and the suggestion. */
function refusalText(error: ApiError) {
  const { detail } = error;
  return [error.kind, detail?.rule ?? error.message, detail?.suggestion]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(". ");
}

const daysFrom = (from: string, to: string) =>
  (Date.parse(to) - Date.parse(from)) / 86_400_000;

const PLAN_NOTE = "From the plan data";

/** A source can run this many days behind the load that reads it. */
const SOURCE_LAG = 3;

/** Sales that name no value can have no target of their own. */
const isNamed = (value: string) => value !== "" && value !== "null";

export type BudgetBlock = NonNullable<Owners["budget"]>;

/** The most targets the API takes in one write. */
const MAX_TARGETS = 400;

/** What is typed in one view, and the targets at another grain it takes the place of, by id. */
type Draft = {
  view: string;
  texts: ReadonlyMap<string, string>;
  replacing: ReadonlySet<string>;
};
const NO_TEXTS: ReadonlyMap<string, string> = new Map();
const NO_IDS: ReadonlySet<string> = new Set();

/** Where a save waits, as the api's waits_for_run says. */
const WAITS =
  "A run since the last good one failed, only loaded data or was rolled back, so a saved target is in the plan after the next good run.";

/** How targets are entered here, behind the question mark by the controls. */
const howTo = (budget: BudgetBlock, hasPlan: boolean, percent: boolean) =>
  [
    "Open periods take a number: type it or paste a block from a spreadsheet.",
    ...(percent ? ["This one is in percent: 62 is 62%."] : []),
    ...(budget.grains.includes("day")
      ? [
          budget.kind === "amount"
            ? "A month has one target or a target for every day, and its days add up to the month."
            : "A month has one target or a target for every day. A level holds on each day and is never added up.",
        ]
      : []),
    "A target for a closed period changes through a pull request that says the number will change.",
    ...(hasPlan
      ? [
          budget.waits_for_run
            ? WAITS
            : "A saved target is in the plan about two minutes after saving.",
        ]
      : []),
  ].join(" ");

/** The most reasons listed at once, so a long list never covers the grid. */
const MAX_REASONS = 3;

/** The replaced targets in a review: "in place of Jun 2027 and Jul 2027". */
function replacedText(replaced: WriteAnswer["replaced"]) {
  const periods = [
    ...new Set(
      replaced
        .filter((held) => held.attach_grain !== "day")
        .map((held) =>
          labelOf(held.attach_grain as RecordGrain, held.attach_from),
        ),
    ),
  ];
  const days =
    replaced.length -
    replaced.filter((held) => held.attach_grain !== "day").length;
  return `in place of ${[
    ...(periods.length === 0 ? [] : [`the target for ${periods.join(", ")}`]),
    ...(days === 0
      ? []
      : [`${String(days)} daily ${days === 1 ? "target" : "targets"}`]),
  ].join(" and ")}`;
}

/** A longer period's target over the periods shown, and the way to write it out over them. */
function LongerTarget({
  target,
  grain,
  total,
  format,
  closed,
  free,
  onWriteOut,
}: {
  target: Held;
  grain: Grain;
  total: string | null;
  format: (value: string) => string;
  closed: boolean;
  /** False while there are changes at another level. */
  free: boolean;
  onWriteOut: () => void;
}) {
  const count = target.records.length * (target.parts?.length ?? 0);
  const tooMany = count > MAX_TARGETS;
  return (
    <div
      data-longer-target
      className="flex flex-wrap items-center gap-x-3 gap-y-2 text-ink-secondary"
    >
      <span>
        {target.label} has one target
        {target.by === null
          ? total !== null && `: ${format(total)}`
          : ` per ${target.by.replaceAll("_", " ")}`}
        {closed && ". It started before this month, so it is closed"}
        {!closed &&
          target.parts === null &&
          ". Set it by month first, then by day"}
        {!closed &&
          tooMany &&
          `. By ${grain} it needs ${String(count)} targets, and one save takes ${String(MAX_TARGETS)}`}
        .
      </span>
      {!closed && !tooMany && target.parts !== null && (
        <button
          type="button"
          className="mb-button"
          disabled={!free}
          onClick={onWriteOut}
        >
          Set {target.label} by {grain}
        </button>
      )}
    </div>
  );
}

export function BudgetView({
  dataset,
  metric,
  budget,
  search,
  onSearch,
  hasPlan = false,
  planBreakdowns = [],
  now = new Date(),
}: {
  dataset: string;
  metric: Pick<
    Metric,
    "name" | "format" | "values" | "tags" | "data_freshness"
  >;
  budget: BudgetBlock;
  search: BudgetState;
  onSearch: (patch: BudgetState) => void;
  /** The catalog holds `plan_<metric>`, so its plan can be read for the chart. */
  hasPlan?: boolean;
  /** The dimensions `plan_<metric>` breaks down by: a split reads the plan only for these. */
  planBreakdowns?: readonly string[];
  now?: Date;
}) {
  const { data: brand } = useSuspenseQuery(brandQuery);
  const client = useQueryClient();
  const years = offeredYears(now);
  const year = Math.min(
    Math.max(search.year ?? now.getUTCFullYear(), years[0] ?? 0),
    years.at(-1) ?? 0,
  );
  const grains = GRAINS.filter((value) => budget.grains.includes(value));
  // A month is what most targets are set for, so the tab opens on it.
  const grain: Grain =
    grains.find((value) => value === search.grain) ??
    grains.find((value) => value === "month") ??
    grains[0] ??
    "month";
  const month =
    search.month ?? (year === now.getUTCFullYear() ? now.getUTCMonth() + 1 : 1);
  const periods = useMemo(
    () => (grain === "day" ? daysOf(year, month) : periodsOf(year, grain)),
    [year, month, grain],
  );
  const byDay = grain === "day";
  const amount = budget.kind === "amount";
  const places = percentDecimals(metric.format);
  const percent = places !== null;
  /** The percentage alone, without the words a format may add around it. */
  const percentFormat = `0${places ? `.${"0".repeat(places)}` : ""}%`;
  /** The decimals a target takes as it is typed. */
  const decimals = Math.max(0, budget.scale - (percent ? 2 : 0));
  const toValue = (entry: string) => typedValue(entry, percent);
  const records = useQuery(
    budgetRecordsQuery(
      metric.name,
      `${String(year)}-01-01`,
      `${String(year)}-12-31`,
    ),
  );
  // A split is offered only where the type allows it and the metric can be
  // broken down by it: anything else is refused as budgets.split_unlisted.
  const breakdowns = metric.values?.breakdowns ?? {};
  const dimensions = budget.split_by.filter((name) => name in breakdowns);
  const entered = useMemo(
    () => buildModel(records.data ?? [], grain, null, []).entered,
    [records.data, grain],
  );
  // The grid opens on the level the records use.
  const by: By =
    search.by === undefined
      ? (entered ?? null)
      : search.by === "total" || !dimensions.includes(search.by)
        ? null
        : search.by;
  const date = metric.values?.date ?? null;
  const request = {
    dataset,
    metric: metric.name,
    date: date ?? "",
    year,
  };
  const shown = { grain, ...(byDay ? { month } : {}) };
  // The grid reads the chosen grain, so anfra computes each quarter and year.
  const grid = useQuery({
    ...actualsQuery({
      ...request,
      ...shown,
      member: by === null ? null : (breakdowns[by] ?? null),
      plan: hasPlan && (by === null || planBreakdowns.includes(by)),
    }),
    enabled: date !== null,
  });
  // In a split the grid reads the plan only when it breaks down by the split,
  // so the plan's total, which the Total row shows as in Total mode, is read
  // on its own. At the month grain it is the trend's own read.
  const planTotals = useQuery({
    ...actualsQuery({ ...request, ...shown, member: null, plan: hasPlan }),
    enabled: date !== null && by !== null && hasPlan,
  });
  // The chart is by day for a month's days and else by month, whatever the
  // grain; at those two grains it is the grid's own read.
  const trend = useQuery({
    ...actualsQuery({
      ...request,
      ...(byDay ? shown : { grain: "month" as const }),
      member: null,
      plan: hasPlan,
    }),
    enabled: date !== null,
  });
  // Ahead of time a period has no values of its own, so one that is still open
  // offers those the metric has had since the start of last year.
  const today = now.toISOString().slice(0, 10);
  const member = by === null ? null : (breakdowns[by] ?? null);
  const nameOf = useNameOf();
  /** A split's value as a person reads it; the target keeps the stored one. */
  const named = (value: string) =>
    member === null ? value : nameOf(value, member);
  const open = periods.some((period) => !isClosed(period, now));
  const held = useMemo(
    () => heldBy(records.data ?? [], periods),
    [records.data, periods],
  );
  // The split that targets seen in total were entered by.
  const splitBy = useMemo(() => {
    if (by !== null) return null;
    const { levels } = buildModel(records.data ?? [], grain, null, []);
    return (
      [...levels.values(), ...[...held.values()].flat().map(dimensionOf)].find(
        (level) => level !== null && level in breakdowns,
      ) ?? null
    );
  }, [by, records.data, grain, held, breakdowns]);
  const offered = by ?? splitBy;
  const known = useQuery({
    ...valuesQuery({
      dataset,
      metric: metric.name,
      date: date ?? "",
      member: offered === null ? "" : (breakdowns[offered] ?? ""),
      from: `${String(now.getUTCFullYear() - 1)}-01-01`,
      to: today,
    }),
    enabled: date !== null && offered !== null && offered in breakdowns && open,
  });
  const live = liveThrough(metric.data_freshness);
  /** Over, while a live load stopped before its end: its actual may be a part. */
  const isShort = (period: Period) =>
    period.to < today &&
    live !== undefined &&
    (live === null || live <= period.to);
  // A date moves only when new rows arrive or the source answers that it has
  // none, so an old one can also be a load that asks nobody while nothing
  // changes. The metric's own later actuals tell them apart, each value of a
  // split for itself, and none dated after today.
  const latest = useQuery({
    ...latestQuery({
      dataset,
      metric: metric.name,
      date: date ?? "",
      member: offered === null ? null : (breakdowns[offered] ?? null),
      from: `${String(year)}-01-01`,
      to: today,
    }),
    // Read just past a load too, where a source may run behind it.
    enabled:
      date !== null &&
      live !== undefined &&
      periods.some(
        ({ to }) =>
          to < today && (live === null || daysFrom(to, live) <= SOURCE_LAG),
      ),
  });
  // A split's lines are known once both reads are in. Until then a pasted
  // block has no lines to go to.
  const listing =
    by !== null &&
    date !== null &&
    (grid.isPending || (open && member !== null && known.isPending));
  const model = useMemo(
    () =>
      buildModel(
        records.data ?? [],
        grain,
        by,
        by === null
          ? []
          : [
              ...[...(grid.data?.members.keys() ?? [])].filter(isNamed),
              // Kept from an open year, the answer is not a closed year's.
              ...(open ? (known.data ?? []) : []),
            ],
      ),
    [records.data, grain, by, grid.data, known.data, open],
  );
  const longer = useMemo(() => longerTargets(held, periods), [held, periods]);
  // Targets entered by a split, seen in total: what each value sold says
  // whether their sum can stand for the whole metric.
  const sold = useQuery({
    ...actualsQuery({
      ...request,
      ...shown,
      member: splitBy === null ? "" : (breakdowns[splitBy] ?? ""),
      plan: false,
    }),
    enabled: date !== null && splitBy !== null,
  });
  // What is typed belongs to the view it was typed in: a draft holds a value
  // and a day, and the same day starts a month, a quarter and a year. So the
  // browser's Back never turns a day's draft into a month's target.
  const viewAt = (level: By) =>
    [year, grain, byDay ? month : "", level ?? ""].join("|");
  const view = viewAt(by);
  const [draft, setDraft] = useState<Draft | null>(null);
  const { texts: drafts, replacing } =
    draft?.view === view ? draft : { texts: NO_TEXTS, replacing: NO_IDS };
  const setDrafts = (texts: ReadonlyMap<string, string>) => {
    setDraft({ view, texts, replacing });
  };
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [review, setReview] = useState<WriteAnswer | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // A pasted block waits here until the person has seen where it would go.
  const [asking, setAsking] = useState<Pasted | null>(null);
  // Groups a person has folded or unfolded; the rest stand as they begin.
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState(view);
  const editing = drafts.size > 0 || replacing.size > 0;
  const ownerReason = budget.can_set
    ? null
    : budget.owner_closed
      ? "Your role may set this target, but this project has not opened target setting to it. That changes in actions/set_budget.yml."
      : notOwnerReason(metric.tags, budget.owners_from);
  /** The targets at another grain that hold a period and are not being replaced. */
  const holding = (period: Period) =>
    (held.get(period.from) ?? []).filter(({ id }) => !replacing.has(id));

  const format = (value: string | number | null) =>
    value === null ? "" : formatValue(value, metric.format, brand);
  /** The stored target as it is typed, so a draft equal to it is no change. */
  const storedText = (key: string) => {
    const record = model.stored.get(key);
    const text = record === undefined ? undefined : budgetValue(record);
    return text === undefined ? undefined : entryOf(text, percent);
  };
  const valueText = (key: string): string =>
    drafts.get(key) ?? storedText(key) ?? "";
  /**
   * The published plan for a cell: the total's, or the member's when the plan
   * breaks down by the split. A stored target wins over it (budgets spec B4).
   */
  const planFor = (value: string, from: string): number | undefined =>
    by === null
      ? grid.data?.plan.get(from)
      : grid.data?.planMembers.get(value)?.get(from);
  /** A plan value as a decimal string for the variance and totals; display only. */
  const planText = (value: string, from: string) => {
    const planned = planFor(value, from);
    return planned === undefined ? null : planned.toFixed(6);
  };
  /** What is in effect for a cell: its target, or else the plan. */
  const effective = (value: string, from: string) => {
    return toValue(valueText(keyOf(value, from))) ?? planText(value, from);
  };
  /** A split value's target as its cell shows it, whatever grain holds it. */
  const targetShown = (value: string, period: Period) => {
    const parts = holding(period);
    if (parts.length > 0) return targetOf(parts, period, budget.kind, value);
    const level = model.levels.get(period.from);
    return level !== undefined && level !== by
      ? null
      : effective(value, period.from);
  };
  /** Every stored target of a period, whatever level it was entered at. A level has no sum. */
  const storedSum = (from: string) => {
    const entries = [...model.stored.entries()].filter(([key]) =>
      key.endsWith(`|${from}`),
    );
    return amount || entries.length === 1
      ? sumOf(
          entries
            .map(([, record]) => budgetValue(record))
            .filter((value): value is string => typeof value === "string"),
        )
      : null;
  };

  const reset = () => {
    setProblems(new Map());
    setReview(null);
    setSaved(false);
    setFailure(null);
    setNotice(null);
    setAsking(null);
  };
  // A review, a refusal or a notice is about the view it was asked in.
  if (answered !== view) {
    setAnswered(view);
    reset();
  }
  /** A percentage without its sign, which the field shows itself. */
  const unsigned = (text: string) =>
    percent ? text.replace(/\s*%\s*$/u, "") : text;
  const edit = (key: string, entry: string) => {
    const text = unsigned(entry);
    const next = new Map(drafts);
    if (text === (storedText(key) ?? "")) next.delete(key);
    else next.set(key, text);
    setDrafts(next);
    reset();
  };
  const discard = () => {
    setDraft(null);
    reset();
  };
  /** Whether targets at a level can be taken over here: never under drafts at another. */
  const canTake = (level: By) =>
    level === by ||
    (!editing && (level === null || dimensions.includes(level)));
  /** Takes the place of targets at another grain, starting from what they say. */
  const replace = (
    level: By,
    ids: readonly string[],
    started: ReadonlyMap<string, string>,
  ) => {
    setDraft({
      view: viewAt(level),
      texts: new Map([
        ...drafts,
        ...[...started].map(
          ([key, text]) => [key, entryOf(text, percent)] as const,
        ),
      ]),
      replacing: new Set([...replacing, ...ids]),
    });
    reset();
    if (level !== by) onSearch({ by: level ?? "total" });
  };
  const writeOut = (target: Held) => {
    replace(
      target.by,
      target.records.map(({ id }) => id),
      // To the cent: a day's share is read and changed by a person.
      writtenOut(
        target,
        budget.kind,
        percent ? budget.scale : Math.min(budget.scale, 2),
      ),
    );
  };
  /** One target for a period in place of those of its days or months. */
  const putTogether = (period: Period) => {
    const parts = holding(period);
    const started = new Map<string, string>();
    for (const value of new Set(parts.map(valueOf))) {
      const text = targetOf(parts, period, budget.kind, value);
      if (text !== null) started.set(keyOf(value, period.from), text);
    }
    replace(
      parts[0] === undefined ? null : dimensionOf(parts[0]),
      parts.map(({ id }) => id),
      started,
    );
  };
  const problemFor = (key: string) => {
    const text = drafts.get(key);
    if (problems.has(key)) return problems.get(key);
    if (text === undefined) return undefined;
    const value = toValue(text);
    if (value === null)
      return `Use digits${decimals > 0 ? " and a point" : ""}, such as ${percent ? "62" : "120000"}${decimals > 1 ? ".25" : decimals > 0 ? ".5" : ""}.`;
    const kept = value.split(".")[1]?.replace(/0+$/u, "").length ?? 0;
    if (kept > budget.scale)
      return decimals === 0
        ? `Use a whole ${percent ? "percentage" : "number"}.`
        : `Use at most ${String(decimals)} ${decimals === 1 ? "decimal" : "decimals"}.`;
    return undefined;
  };

  const inputCell = (value: string, period: Period): Cell => {
    const key = keyOf(value, period.from);
    const parts = holding(period);
    const reason = lockReason(model, period, by, now, ownerReason, parts);
    const text = valueText(key);
    const exact = toValue(text);
    const [other] = parts;
    if (reason !== null && other !== undefined) {
      const inside = parts.every(
        (part) => part.from >= period.from && part.to <= period.to,
      );
      const tooMany = parts.length > MAX_TARGETS;
      // One target takes one level's place: it cannot stand for a mix of them.
      const oneLevel = parts.every(
        (part) => dimensionOf(part) === dimensionOf(other),
      );
      const total = targetOf(
        parts,
        period,
        budget.kind,
        by === null ? undefined : value,
      );
      const around = `In ${labelOf(other.attach_grain as RecordGrain, other.from)}`;
      return {
        kind: "locked",
        reason: !inside
          ? reason
          : !oneLevel
            ? `${reason} They are set at more than one level, so one target cannot take their place.`
            : tooMany
              ? `${reason} It has ${String(parts.length)}, and one save takes ${String(MAX_TARGETS)}${other.attach_grain === "day" && grain !== "month" && grains.includes("month") ? ": use one target for each month first." : ", so one target cannot take their place here."}`
              : reason,
        ...(inside
          ? {
              text: total === null ? "No single target" : format(total),
              note: `Set by ${other.attach_grain ?? "day"}`,
            }
          : total === null
            ? { text: around }
            : { text: format(total), note: around }),
        ...(inside &&
        oneLevel &&
        !tooMany &&
        budget.can_set &&
        canTake(dimensionOf(other)) &&
        !isClosed(period, now) &&
        (by === null || value === model.values[0])
          ? {
              unlock: {
                label: "Use one target",
                run: () => {
                  putTogether(period);
                },
              },
            }
          : {}),
      };
    }
    if (reason !== null) {
      const level = model.levels.get(period.from);
      const split = by === null && level !== undefined && level !== null;
      const stored = split ? storedSum(period.from) : exact;
      if (stored !== null)
        return { kind: "locked", reason, text: format(stored) };
      if (split)
        return {
          kind: "locked",
          reason,
          text: `By ${level.replaceAll("_", " ")}`,
        };
      const planned =
        level === undefined || level === by
          ? planFor(value, period.from)
          : undefined;
      return planned === undefined
        ? { kind: "locked", reason, text: "No target" }
        : { kind: "locked", reason, text: format(planned), note: PLAN_NOTE };
    }
    const planned = model.stored.has(key)
      ? undefined
      : planFor(value, period.from);
    const problem = problemFor(key);
    return {
      kind: "input",
      key,
      text,
      changed: drafts.has(key),
      ...(hasPlan && model.stored.has(key) && !drafts.has(key)
        ? {
            hint: budget.waits_for_run
              ? "In the plan after the next good run"
              : "In the plan about two minutes after saving",
          }
        : {}),
      // A stored value reads like the locked cells until it is focused.
      // A percentage keeps its number, beside the field's own percent sign.
      ...(percent
        ? { unit: "%" }
        : model.stored.has(key) && !drafts.has(key) && exact !== null
          ? { formatted: format(exact) }
          : {}),
      ...(planned === undefined
        ? {}
        : {
            placeholder: percent
              ? formatValue(planned, percentFormat, brand).replace(
                  /[\s%]/gu,
                  "",
                )
              : format(planned),
            note: PLAN_NOTE,
          }),
      ...(problem === undefined ? {} : { problem }),
    };
  };
  /**
   * A period's target in total: what the grid holds at the level shown, or
   * the stored records when the period is entered at another level, which
   * stay in place and are shown, locked.
   */
  const totalOf = (
    period: Period,
  ): { text: string | null; locked: boolean; plan?: boolean } => {
    const parts = holding(period);
    if (parts.length > 0)
      return { text: targetOf(parts, period, budget.kind), locked: true };
    const level = model.levels.get(period.from);
    if (level !== undefined && level !== by)
      return { text: storedSum(period.from), locked: true };
    if (by === null) return { text: effective("", period.from), locked: false };
    // Nothing entered or typed for the period: the plan's total, locked, as
    // Total mode shows it; the members' own plans sum only without one.
    const planned = planTotals.data?.plan.get(period.from);
    const typed = [...drafts.keys()].some((key) =>
      key.endsWith(`|${period.from}`),
    );
    if (level === undefined && !typed && planned !== undefined)
      return { text: planned.toFixed(6), locked: true, plan: true };
    return {
      text: sumOf(
        model.values.flatMap((value) => {
          const text = effective(value, period.from);
          return text === null ? [] : [text];
        }),
      ),
      locked: false,
    };
  };

  // Periods after the latest actual have no actual yet, which is not a gap.
  const latestActual =
    [...(grid.data?.total.keys() ?? [])].sort().at(-1) ?? today;
  const notYet: Cell = { kind: "text", text: "Not yet", tone: "muted" };
  // With frozen copies alone, the copy says how far the numbers go.
  const loaded =
    live === undefined
      ? dataThrough(metric.data_freshness)?.slice(0, 10)
      : (live ?? undefined);
  // A day without rows is one without sales only once the load is well past it,
  // or the metric went on after it.
  const isFuture = (period: Period, value?: string) =>
    period.from > latestActual &&
    (loaded === undefined || daysFrom(period.to, loaded) <= SOURCE_LAG) &&
    !(period.to < today && wentOn(period, value));
  /** The split a period's target stands on, or null for one total. */
  const levelOf = (period: Period, parts = holding(period)): By => {
    const [part] = parts;
    if (part !== undefined) return dimensionOf(part);
    const { levels } = model;
    return levels.has(period.from) ? (levels.get(period.from) ?? null) : by;
  };
  /** The actuals shown of one value of a split, or of the whole under "". */
  const shownOf = (value: string) =>
    value === ""
      ? grid.data?.total
      : (by === null ? sold : grid).data?.members.get(value);
  /** Whether a value has an actual between a period's end and today. */
  const hasLater = (period: Period, value: string) =>
    (latest.data?.get(value) ?? "") > period.to ||
    // The months read do not tell a month's own days apart.
    (byDay &&
      [...(shownOf(value) ?? [])].some(
        ([from, actual]) => from > period.to && from <= today && actual !== 0,
      ));
  /**
   * Whether the metric went on after a period, for the same part of it as the
   * target: one value, or in total every value that has a target of its own.
   */
  const wentOn = (period: Period, value?: string) => {
    if (value !== undefined) return hasLater(period, value);
    const level = totalOf(period).plan === true ? null : levelOf(period);
    // A value with a target counts also when it sold nothing in the period:
    // that is how a market whose load stopped before it looks.
    const names = (
      level === null
        ? []
        : [
            ...(records.data ?? [])
              .filter(
                (record) =>
                  dimensionOf(record) === level &&
                  (record.from ?? "") <= period.to &&
                  (record.to ?? "") >= period.from,
              )
              .map(valueOf),
            ...(level === by
              ? model.values.filter(
                  (name) => targetShown(name, period) !== null,
                )
              : []),
          ]
    ).filter(isNamed);
    // One total, or no target at all: any later actual is the metric's own.
    return names.length > 0
      ? names.every((name) => hasLater(period, name))
      : ["", ...(latest.data?.keys() ?? [])].some((name) =>
          hasLater(period, name),
        );
  };
  const isCut = (period: Period, value?: string) =>
    isShort(period) && !wentOn(period, value);
  const cut: Cell = {
    kind: "text",
    text: live
      ? `Through ${calendarDate(live).replace(` ${String(year)}`, "")}`
      : "Load time unknown",
    tone: "muted",
  };
  // Ahead of time there is nothing to compare with, so the targets stand alone.
  const begun = periods.some(
    (period) => period.from <= today || grid.data?.total.has(period.from),
  );
  /** In place of a number the data may not hold in full; blank until known. */
  const partial: Cell = latest.isPending ? { kind: "text", text: "" } : cut;
  const actualCell = (
    value: number | undefined,
    period: Period,
    short: boolean,
    member?: string,
  ): Cell =>
    value !== undefined
      ? { kind: "text", text: format(value) }
      : short
        ? partial
        : isFuture(period, member)
          ? notYet
          : { kind: "text", text: "" };
  const varianceCell = (
    actual: number | undefined,
    target: string | null,
    period: Period,
    short: boolean,
    member?: string,
  ): Cell => {
    if (
      short &&
      (target !== null ||
        actual === undefined ||
        // A sum has no target to compare when its last period has no numbers.
        (period.to < today && isFuture(period, member)))
    )
      return partial;
    const entry = variance(actual ?? null, target);
    if (entry === null)
      return isFuture(period, member) ? notYet : { kind: "text", text: "" };
    // What shows as zero is neither better nor worse, and has no sign.
    const gap = differenceRoundsToZero(
      entry.amount,
      percent ? percentFormat : metric.format,
      brand,
    )
      ? 0
      : entry.amount;
    const tone = varianceTone(gap, metric.tags);
    return {
      kind: "text",
      // A percentage differs in points: a percent of a percent misleads.
      text: percent
        ? pointsText(gap, brand, places)
        : `${formatDifference(gap, metric.format, brand)}${
            entry.percent === null
              ? ""
              : ` (${formatValue(gap === 0 ? 0 : entry.percent, "0.0%", brand)})`
          }`,
      ...(tone === undefined ? {} : { tone }),
    };
  };
  const totalCell = (period: Period): Cell => {
    const { text, locked, plan } = totalOf(period);
    const around = holding(period).find(
      (part) => part.from < period.from || part.to > period.to,
    );
    if (locked)
      return {
        kind: "locked",
        reason: plan
          ? `${PLAN_NOTE}. Enter values by ${(by ?? "").replaceAll("_", " ")} to set a target.`
          : (lockReason(model, period, by, now, ownerReason, holding(period)) ??
            "Entered at another level."),
        text:
          text !== null
            ? format(text)
            : around !== undefined
              ? `In ${labelOf(around.attach_grain as RecordGrain, around.from)}`
              : holding(period).length > 0
                ? "No single target"
                : "No target",
        ...(plan ? { note: PLAN_NOTE } : {}),
      };
    return {
      kind: "text",
      text: text === null ? "No target" : format(text),
      ...(text === null ? { tone: "muted" as const } : {}),
    };
  };
  /**
   * Whether a period's target is entered by a split and leaves out a value
   * that sold, or before there are sales one the split is known to have: its
   * sum is then no target for the whole metric. Undefined while it is not
   * known what each value sold. `saved` looks past what is typed.
   */
  const isPartial = (period: Period, saved = false): boolean | undefined => {
    const { from } = period;
    const parts = saved ? (held.get(from) ?? []) : holding(period);
    const level = levelOf(period, parts);
    if (level === null || totalOf(period).plan === true) return false;
    const members =
      level === by
        ? grid.data?.members
        : level === splitBy
          ? sold.data?.members
          : undefined;
    if (members === undefined || (isFuture(period) && !known.data))
      return undefined;
    const names = isFuture(period)
      ? [
          ...members.keys(),
          ...(known.data ?? []),
          ...(records.data ?? [])
            .filter((record) => dimensionOf(record) === level)
            .map(valueOf),
        ]
      : [...members.keys()].filter((name) => members.get(name)?.get(from));
    return names
      .filter(isNamed)
      .some(
        (name) =>
          !(parts.length > 0
            ? heldFor(period, name, parts)
            : level === by && !saved
              ? targetShown(name, period) !== null
              : model.stored.has(keyOf(name, from))),
      );
  };
  /** A target beside what came of it, once a period has begun. */
  const figuresOf = (
    period: Period,
    target: Cell,
    actual: number | undefined,
    against: string | null,
    short = isCut(period),
    member?: string,
  ): Figures => ({
    target,
    ...(begun
      ? {
          actual: actualCell(actual, period, short, member),
          variance: varianceCell(actual, against, period, short, member),
        }
      : {}),
  });
  /** Whether the targets at another grain leave no day of a period without one. */
  const heldFor = (period: Period, value?: string, parts = holding(period)) => {
    return (
      parts.some(
        (part) =>
          part.from <= period.from &&
          part.to >= period.to &&
          (value === undefined || valueOf(part) === value),
      ) ||
      // As amounts, parts that cover the period whole have a sum.
      targetOf(parts, period, "amount", value) !== null
    );
  };
  const rowOf = (value: string, line: number, column: number): TargetRow[] => {
    const period = periods[column];
    if (period === undefined) return [];
    const { from, label } = period;
    const cell = inputCell(value, period);
    const shown =
      by === null ? totalOf(period).text : targetShown(value, period);
    return [
      {
        label: by === null ? label : named(value),
        ...(by === null ? {} : { within: label }),
        set:
          cell.kind === "input"
            ? cell.text !== ""
            : holding(period).length > 0
              ? heldFor(period, by === null ? undefined : value)
              : shown !== null &&
                !(cell.kind === "locked" && cell.note === PLAN_NOTE),
        name: `${by === null ? "Target" : named(value)} ${label}`,
        onPaste: (block) => {
          paste(block, line, column);
        },
        ...figuresOf(
          period,
          cell,
          by === null
            ? grid.data?.total.get(from)
            : grid.data?.members.get(value)?.get(from),
          by === null && isPartial(period) !== false ? null : shown,
          isCut(period, by === null ? undefined : value),
          by === null ? undefined : value,
        ),
      },
    ];
  };
  /**
   * What a run of periods adds up to, each target once: a longer one is not
   * repeated in every period it holds, and one that reaches outside the run
   * has no known part in it.
   */
  const targetOver = (some: readonly Period[]) => {
    const [first] = some;
    const last = some.at(-1);
    const texts: string[] = [];
    const counted = new Set<string>();
    let whole = true;
    let around: string | null = null;
    for (const period of some) {
      if (by === null && isPartial(period) === true) whole = false;
      const parts = holding(period);
      if (parts.length === 0) {
        const { text, plan } = totalOf(period);
        if (text !== null) texts.push(text);
        const level = model.levels.get(period.from);
        if (
          text === null ||
          (by !== null &&
            plan !== true &&
            (level === undefined || level === by) &&
            model.values.some((value) => targetShown(value, period) === null))
        )
          whole = false;
        continue;
      }
      if (
        !heldFor(period) ||
        (by !== null &&
          parts.some((part) => dimensionOf(part) === by) &&
          model.values.some((value) => !heldFor(period, value)))
      )
        whole = false;
      for (const part of parts) {
        if (counted.has(part.id)) continue;
        counted.add(part.id);
        const text = budgetValue(part);
        if (part.from < (first?.from ?? "") || part.to > (last?.to ?? ""))
          around = labelOf(part.attach_grain as RecordGrain, part.from);
        else if (text !== undefined) texts.push(text);
      }
    }
    return around === null
      ? { text: sumOf(texts), around, whole }
      : { text: null, around, whole: false };
  };
  const sumOfPeriods = (some: readonly Period[], last: Period): Figures => {
    const { text, around, whole } = targetOver(some);
    // Once the data has passed it, a day without rows is a day without sales.
    const actuals = some.flatMap(
      (period) => grid.data?.total.get(period.from) ?? [],
    );
    return figuresOf(
      last,
      text === null
        ? {
            kind: "text",
            text: around === null ? "No target" : `In ${around}`,
            tone: "muted",
          }
        : { kind: "text", text: format(text) },
      actuals.length === 0
        ? undefined
        : actuals.reduce((sum, value) => sum + value, 0),
      // Part of a target, or part of the actuals, is no comparison.
      whole &&
        !isFuture(last) &&
        some.every((period) => isPartial(period) === false)
        ? text
        : null,
      some.some((period) => isCut(period)),
    );
  };
  const at = periods.map((period, column) => ({ period, column }));
  const isOpen = ({ period }: { period: Period }) => !isClosed(period, now);
  const folded: (Omit<TargetGroup, "open" | "stuck"> & { begins: boolean })[] =
    by !== null
      ? at.map(({ period, column }) => ({
          key: `${grain}|${by}|${period.from}`,
          label: period.label,
          // One period at a time: the first a person can still set.
          begins: at.find(isOpen)?.column === column,
          // Levels do not add up, so a level's split has no total.
          ...(amount
            ? {
                figures: figuresOf(
                  period,
                  totalCell(period),
                  grid.data?.total.get(period.from),
                  isPartial(period) === false ? totalOf(period).text : null,
                ),
              }
            : {}),
          rows: model.values.flatMap((value, line) =>
            rowOf(value, line, column),
          ),
        }))
      : amount && (byDay || grain === "month")
        ? foldsOf(periods).flatMap(({ from, label, columns }) => {
            const some = at.filter(({ column }) => columns.includes(column));
            const last = some.at(-1);
            return last === undefined
              ? []
              : [
                  {
                    key: `${grain}||${from}`,
                    label,
                    // A month starts on this week, or its first. What is
                    // closed of a year reads as its sum, unless all of it is.
                    begins: byDay
                      ? some.some(
                          ({ period }) =>
                            period.from ===
                            (at.find(({ period }) => period.from === today)
                              ?.period.from ?? at[0]?.period.from),
                        )
                      : some.some(isOpen) || !at.some(isOpen),
                    figures: sumOfPeriods(
                      some.map(({ period }) => period),
                      last.period,
                    ),
                    rows: columns.flatMap((column) => rowOf("", 0, column)),
                  },
                ];
          })
        : [];
  const groups: TargetGroup[] = folded.map(({ begins, ...group }) => {
    // A wrong or refused number is never folded away.
    const stuck = group.rows.some(
      ({ target }) => target.kind === "input" && target.problem !== undefined,
    );
    return { ...group, stuck, open: stuck || (folds.get(group.key) ?? begins) };
  });
  const unfolded = groups.every((group) => group.open);
  const yearSum = amount && !byDay ? targetOver(periods) : null;

  const place = (pasted: Pasted, reading: Reading) => {
    const next = new Map(drafts);
    const lost: string[] = [];
    linesOf(pasted.block, reading).forEach((cells, line) => {
      const value = pasted.values[line];
      cells.forEach((text, column) => {
        const entry = unsigned(text);
        const period = pasted.periods[column];
        const cell =
          value === undefined || period === undefined
            ? undefined
            : inputCell(value, period);
        if (cell?.kind !== "input") {
          if (text !== "")
            lost.push(
              [value && named(value), period?.label]
                .filter(Boolean)
                .join(" ") || "One more",
            );
          return;
        }
        if (entry === (storedText(cell.key) ?? "")) next.delete(cell.key);
        else next.set(cell.key, entry);
      });
    });
    setDrafts(next);
    reset();
    if (lost.length > 0)
      setNotice(
        `Not filled in, because ${lost.length === 1 ? "it takes" : "they take"} no target here: ${lost.slice(0, 3).join(", ")}${lost.length > 3 ? ` and ${String(lost.length - 3)} more` : ""}.`,
      );
  };

  const paste = (copied: string[][], line: number, column: number) => {
    reset();
    const what = (by ?? "").replaceAll("_", " ");
    const width = Math.max(0, ...copied.map((row) => row.length));
    // A short row ends in blanks, so every reading fills in the same cells.
    const block = copied.map((row) =>
      Array.from({ length: width }, (_, at) => row[at] ?? ""),
    );
    // One cell has one place, whatever is still to load.
    if (listing && (width > 1 || block.length > 1)) {
      setNotice(
        `Nothing was pasted, because the ${what} values are still loading. Paste again once they show.`,
      );
      return;
    }
    const columns = begun ? 3 : 1;
    const readings = readingsOf(block, {
      values: by === null ? 1 : model.values.length - line,
      periods: periods.length - column,
      // A sheet may hold the total over or under the values, and from a later
      // value on only under them.
      totals:
        by === null || !amount ? [] : line === 0 ? ["first", "last"] : ["last"],
      split: by !== null,
      columns,
    });
    const pasted: Pasted = {
      block,
      values: (by === null ? [""] : model.values).slice(line),
      periods: periods.slice(column),
      readings,
      field:
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null,
    };
    if (readings.length === 0)
      setNotice(
        by === null
          ? `Nothing was pasted. Paste one column of targets, with a row for each ${grain}.`
          : `Nothing was pasted, because the numbers do not fit from here. Paste one ${grain} as a column, or one ${what} as a row.`,
      );
    // Sums, headings and blank rows fit a table as well as targets do, so more
    // than one number is always shown with its names before it is filled in.
    else if (width === 1 && block.length === 1)
      place(pasted, { rows: "line", total: null });
    else setAsking(pasted);
  };
  const fill = (
    from: string,
    to: string,
    text: string,
    only: string | null,
  ) => {
    if (only !== null && !model.values.includes(only)) return;
    const entry = unsigned(text);
    const next = new Map(drafts);
    for (const value of only !== null
      ? [only]
      : by === null
        ? [""]
        : model.values)
      for (const period of periods) {
        if (period.from < from || period.from > to) continue;
        const cell = inputCell(value, period);
        if (cell.kind !== "input") continue;
        if (entry === (storedText(cell.key) ?? "")) next.delete(cell.key);
        else next.set(cell.key, entry);
      }
    setDrafts(next);
    reset();
  };

  /**
   * The periods that must all hold a target, and do not: a month by day has
   * every day, and what takes a longer target's place covers it whole.
   */
  const wholes: { label: string; parts: readonly Period[] }[] = [
    ...(byDay && editing
      ? [{ label: labelOf("month", periods[0]?.from ?? ""), parts: periods }]
      : []),
    ...longer.flatMap(({ label, parts, records: [first] }) =>
      !byDay && parts !== null && first !== undefined && replacing.has(first.id)
        ? [{ label, parts }]
        : [],
    ),
  ];
  // One target in place of its parts: each value that had parts needs it.
  const unset = periods.flatMap((period) => {
    const parts = (held.get(period.from) ?? []).filter(
      (part) =>
        replacing.has(part.id) &&
        part.from >= period.from &&
        part.to <= period.to,
    );
    return [...new Set(parts.map(valueOf))]
      .filter((value) => valueText(keyOf(value, period.from)) === "")
      .map(
        (value) =>
          `${value === "" ? period.label : `${named(value)}, ${period.label}`} has no target.`,
      );
  });
  const missing = wholes.flatMap(({ label, parts }) => {
    const replaced = new Set(
      longer.flatMap((target) =>
        target.records
          .filter((record) => replacing.has(record.id))
          .map(valueOf),
      ),
    );
    return (by === null ? [""] : model.values).flatMap((value) => {
      const empty = parts.filter(
        (part) => valueText(keyOf(value, part.from)) === "",
      );
      if (
        empty.length === 0 ||
        (empty.length === parts.length && !replaced.has(value))
      )
        return [];
      const runs = runsOf(parts, new Set(empty.map((part) => part.from)));
      return [
        `${value === "" ? label : `${named(value)}, ${label}`}: ${runs} ${empty.length === 1 ? "has" : "have"} no target.`,
      ];
    });
  });
  /** A month's days added up, beside the month's target they take the place of. */
  const daysTotal =
    byDay && amount
      ? sumOf(
          periods.flatMap((period) => {
            const { text } = totalOf(period);
            return text === null ? [] : [text];
          }),
        )
      : null;
  const before = sumOf(
    longer.flatMap((target) =>
      target.records.flatMap((record) => {
        const text = budgetValue(record);
        return replacing.has(record.id) && text !== undefined ? [text] : [];
      }),
    ),
  );

  const changed = itemsOf(metric.name, periods, by, drafts);
  const blocking = [
    ...unset,
    ...missing,
    ...(changed.length > MAX_TARGETS
      ? [
          `One save takes at most ${String(MAX_TARGETS)} targets, and this has ${String(changed.length)}. Set fewer values at a time.`,
        ]
      : []),
  ];
  const invalid = changed.some(({ key }) => problemFor(key) !== undefined);
  // A review that arrives after the person moved on belongs to no view here. A
  // save did or did not happen, so on this metric's page they hear of it.
  const viewNow = useRef(view);
  useEffect(() => {
    viewNow.current = view;
  }, [view]);
  const send = async (dryRun: boolean) => {
    setBusy(true);
    setFailure(null);
    setProblems(new Map());
    try {
      const answer = await writeBudget(
        changed.map(({ item }) => ({
          ...item,
          fields: { value: toValue(item.fields.value) ?? item.fields.value },
        })),
        dryRun,
        replacing.size > 0,
      );
      if (dryRun) {
        if (viewNow.current === view) setReview(answer);
      } else {
        setDraft((now) => (now?.view === view ? null : now));
        if (viewNow.current === view) setReview(null);
        // The plan is served again minutes after the save: watch for it.
        if (hasPlan) void expectPublish(client);
        const records = client.invalidateQueries({
          queryKey: ["budget", "records"],
        });
        // A run may have failed since the page opened, and the save then waits:
        // read that first, so the message is right when it shows.
        await client.invalidateQueries({
          queryKey: ownersQuery(qualifiedMetricName(dataset, metric.name))
            .queryKey,
        });
        setSaved(true);
        await records;
      }
    } catch (error) {
      if (viewNow.current !== view) {
        // Only a refusal, or a 503 `unavailable`, says nothing was written.
        const unwritten =
          error instanceof ApiError &&
          ((error.status >= 400 && error.status < 500) ||
            (error.status === 503 && error.kind === "unavailable"));
        if (!dryRun)
          setFailure(
            `The targets you were saving when you left their view ${unwritten ? "are not saved" : "may have been saved"}. ${error instanceof ApiError ? refusalText(error) : error instanceof Error ? error.message : String(error)}`,
          );
        return;
      }
      setReview(null);
      if (!(error instanceof ApiError)) {
        setFailure(error instanceof Error ? error.message : String(error));
        return;
      }
      const at = /^items\[(\d+)\]/u.exec(error.detail?.field ?? "")?.[1];
      const target = at === undefined ? undefined : changed[Number(at)];
      if (target === undefined) setFailure(refusalText(error));
      else setProblems(new Map([[target.key, refusalText(error)]]));
    } finally {
      setBusy(false);
    }
  };

  // A refused target may be far down the days, so the page goes to it.
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (problems.size > 0)
      frame.current
        ?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')
        ?.focus();
  }, [problems]);

  const drawnPeriods = useMemo(
    () => (byDay ? periods : periodsOf(year, "month")),
    [byDay, periods, year],
  );
  // Half a split's target is no line to hold the whole metric against.
  const undrawn = drawnPeriods
    .filter((period) =>
      byDay || grain === "month"
        ? isPartial(period, true) !== false
        : (records.data ?? []).some(
            (record) =>
              dimensionOf(record) !== null &&
              (record.from ?? "") <= period.to &&
              (record.to ?? "") >= period.from,
          ),
    )
    .map(({ from }) => from)
    .join();
  const trendLines = useMemo(() => {
    const lines: Line[] = [
      {
        name: "Actual",
        // The period that holds today is not whole. A line down to it reads
        // as a fall, so the chart leaves it to the table.
        values: drawnPeriods.map((p) =>
          p.from <= today && today <= p.to
            ? null
            : (trend.data?.total.get(p.from) ?? null),
        ),
      },
    ];
    // The published plan where the metric has one, else the targets themselves.
    const planned = drawnPeriods.map((period) => {
      if (hasPlan) return trend.data?.plan.get(period.from) ?? null;
      const text = targetOf(records.data ?? [], period, budget.kind);
      return text === null || undrawn.split(",").includes(period.from)
        ? null
        : Number(text);
    });
    if (hasPlan || planned.some((value) => value !== null))
      lines.push({
        name: hasPlan ? "Plan" : "Target",
        values: planned,
        plan: true,
      });
    return lines;
  }, [
    drawnPeriods,
    trend.data,
    hasPlan,
    records.data,
    budget.kind,
    undrawn,
    today,
  ]);
  const categories = useMemo(
    () => drawnPeriods.map((period) => period.label),
    [drawnPeriods],
  );
  const drawn = trendLines.some((line) =>
    line.values.some((value) => value !== null),
  );

  // A failed refresh keeps the grid the person is editing.
  if (records.data === undefined)
    return records.isError ? (
      withheldText(records.error) !== null ? (
        <p data-withheld className="mt-4 max-w-(--measure) text-ink-secondary">
          {withheldText(records.error)}
        </p>
      ) : (
        <ErrorState error={records.error} />
      )
    ) : (
      <Loading what="the targets" />
    );
  const total = daysTotal !== null && (
    <p data-days-total className="font-medium text-ink tabular-nums">
      {labelOf("month", periods[0]?.from ?? "")}: {format(daysTotal)}
      {before !== null && (
        <span className="font-normal text-ink-secondary">
          , was {format(before)}
        </span>
      )}
    </p>
  );
  const changing = (review?.counts.new ?? 0) + (review?.counts.changed ?? 0);
  return (
    <div ref={frame} className="mt-4 space-y-5">
      <div className="inline-fields">
        <label>
          Year
          <Select
            aria-label="Year"
            value={String(year)}
            disabled={editing}
            onChange={(event) => {
              onSearch({ year: Number(event.target.value) });
            }}
          >
            {years.map((value) => (
              <option key={value} value={String(value)}>
                {value}
              </option>
            ))}
          </Select>
        </label>
        <label>
          Grain
          <Select
            aria-label="Grain"
            value={grain}
            disabled={editing}
            onChange={(event) => {
              onSearch({ grain: event.target.value });
            }}
          >
            {grains.map((value) => (
              <option key={value} value={value}>
                {sentence(value)}
              </option>
            ))}
          </Select>
        </label>
        {byDay && (
          <label>
            Month
            <Select
              aria-label="Month"
              value={String(month)}
              disabled={editing}
              onChange={(event) => {
                onSearch({ month: Number(event.target.value) });
              }}
            >
              {periodsOf(year, "month").map((each, index) => (
                <option key={each.from} value={String(index + 1)}>
                  {each.label}
                </option>
              ))}
            </Select>
          </label>
        )}
        {/* Below 768 the level is a select like Year and Grain: the
            segments would run past a phone's edge. A metric without a split
            has one level, so there is nothing to choose. */}
        {dimensions.length > 0 && (
          <>
            <label className="md:hidden">
              By
              <Select
                aria-label="By"
                value={by ?? "total"}
                disabled={editing}
                onChange={(event) => {
                  onSearch({ by: event.target.value });
                }}
              >
                {[null, ...dimensions].map((value) => (
                  <option key={value ?? "total"} value={value ?? "total"}>
                    {value === null ? "Total" : sentence(value)}
                  </option>
                ))}
              </Select>
            </label>
            <div className="hidden items-center gap-2 md:flex">
              <span id="budget-by">By</span>
              <div
                className="mb-segmented"
                role="group"
                aria-labelledby="budget-by"
              >
                {[null, ...dimensions].map((value) => (
                  <button
                    key={value ?? "total"}
                    type="button"
                    aria-pressed={by === value}
                    disabled={editing}
                    onClick={() => {
                      onSearch({ by: value ?? "total" });
                    }}
                  >
                    {value === null ? "Total" : sentence(value)}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
        {budget.can_set && (
          <Hint about="setting targets">{howTo(budget, hasPlan, percent)}</Hint>
        )}
      </div>
      {editing && (
        <p className="text-ui text-ink-muted">
          Save or discard your changes before changing the year, grain or level.
        </p>
      )}
      {entered !== undefined && entered !== null && (
        <p data-entered className="text-ink-secondary">
          Entered by {entered.replaceAll("_", " ")}
          {by !== entered &&
            `. A total next to values, or two dimensions, is refused: hide the existing records before changing the level.`}
        </p>
      )}
      {entered === null && by !== null && (
        <p data-entered className="text-ink-secondary">
          Entered as a total. Entering by {by.replaceAll("_", " ")} next to a
          total is refused: hide the existing total first.
        </p>
      )}
      {ownerReason !== null && (
        <p data-owner-only className="text-ink-secondary">
          {ownerReason}
        </p>
      )}
      {budget.can_set && !editing && records.data.length === 0 && (
        <p className="text-ink-secondary">
          {drawnPeriods.some(
            (period) => (trend.data?.plan.get(period.from) ?? null) !== null,
          )
            ? by !== null && !planBreakdowns.includes(by)
              ? "No target is set here yet; only the total comes from the plan data."
              : `No target is set here yet, so the ${byDay ? "days" : "months"} show the plan data.`
            : "No target yet."}
        </p>
      )}
      {/* What was reviewed or is being saved is what was typed, so nothing
          changes until the answer is in. Not a disabled fieldset: Chrome can
          give the table's container no size inside one. */}
      <div data-entry inert={busy} aria-busy={busy} className="space-y-5">
        {budget.can_set &&
          longer
            .filter(({ records: [first] }) => !replacing.has(first?.id ?? ""))
            .map((target) => (
              <LongerTarget
                key={`${target.grain}|${target.from}`}
                target={target}
                grain={grain}
                total={targetOf(target.records, target, budget.kind)}
                format={format}
                closed={isClosed(target, now)}
                free={canTake(target.by)}
                onWriteOut={() => {
                  writeOut(target);
                }}
              />
            ))}
        {drawn && (
          <LineView
            categories={categories}
            lines={trendLines}
            dotLonePoints
            // A level, such as a rate, is read around its own values.
            fromZero={amount}
            format={metric.format}
            brand={brand}
            label={`Actual and ${hasPlan ? "plan" : "target"} by ${byDay ? "day" : "month"}. The ${hasPlan ? "plan" : "target"} is dotted from start to end.`}
          />
        )}
        {byDay && budget.can_set && periods.some((p) => !isClosed(p, now)) && (
          <FillDays
            key={view}
            days={periods}
            values={by === null ? [] : model.values}
            percent={percent}
            onFill={fill}
          />
        )}
        <div className="space-y-2">
          {groups.length > 0 && (
            <div
              className={`flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 ${begun ? "" : "max-w-xl"}`}
            >
              {/* A month by day says its sum in the bar, beside what it was. */}
              <p data-year-total className="text-ink-secondary">
                {yearSum !== null && yearSum.text !== null && (
                  <>
                    {year} target{" "}
                    <span className="font-medium text-ink tabular-nums">
                      {format(yearSum.text)}
                    </span>
                    {!yearSum.whole && ", partly set"}
                  </>
                )}
              </p>
              <button
                type="button"
                className="link text-ui"
                onClick={() => {
                  setFolds(
                    new Map([
                      ...folds,
                      ...groups
                        .filter(({ stuck }) => !stuck)
                        .map(({ key }) => [key, !unfolded] as const),
                    ]),
                  );
                }}
              >
                {unfolded ? "Collapse all" : "Expand all"}
              </button>
            </div>
          )}
          <BudgetGrid
            corner={
              by === null
                ? sentence(grain)
                : `${sentence(grain)} and ${by.replaceAll("_", " ")}`
            }
            compared={begun}
            groups={groups}
            rows={
              groups.length > 0
                ? []
                : at.flatMap(({ column }) => rowOf("", 0, column))
            }
            onToggle={(key) => {
              const open = groups.find((group) => group.key === key)?.open;
              setFolds(new Map(folds).set(key, open !== true));
            }}
            onUse={(key) => {
              setFolds((now) => new Map(now).set(key, true));
            }}
            onEdit={edit}
          />
        </div>
      </div>
      {asking !== null && (
        <PasteSheet
          pasted={asking}
          by={by?.replaceAll("_", " ") ?? null}
          named={named}
          grain={grain}
          onPlace={(reading) => {
            place(asking, reading);
          }}
          onClose={reset}
        />
      )}
      {(grid.isError || trend.isError) && (
        <p role="alert" className="text-worse">
          The actual values could not be read.
        </p>
      )}
      {sold.isError && splitBy !== null && (
        <p role="alert" className="text-worse">
          Targets set by {splitBy.replaceAll("_", " ")} show no variance here,
          because the actual values by {splitBy.replaceAll("_", " ")} could not
          be read.
        </p>
      )}
      {latest.isError && (
        <p role="alert" className="text-worse">
          Whether the metric has actuals from after its last load could not be
          read, so a period may show no variance although it is complete.
        </p>
      )}
      {splitBy !== null && open && known.isError && (
        <p role="alert" className="text-worse">
          Whether every {splitBy.replaceAll("_", " ")} has a target is not
          known, because the list of them could not be read.
        </p>
      )}
      {by !== null && open && known.isError && (
        <p role="alert" className="text-worse">
          Some values may be missing here, because the list of them could not be
          read.
        </p>
      )}
      {by !== null && listing && (
        <Loading what={`${by.replaceAll("_", " ")} values`} />
      )}
      {!budget.can_set && total}
      {budget.can_set && (
        <div
          data-save-bar
          // While there are changes the bar stays in view: the days run past
          // the screen, and what they add up to is what is being decided.
          className={`flex flex-wrap items-center gap-x-4 gap-y-2 ${begun ? "" : "max-w-xl"} ${editing || notice !== null ? "sticky bottom-0 z-10 border-t border-border bg-surface pt-3 pb-[calc(var(--space-3)+var(--safe-bottom,0px))]" : ""}`}
        >
          <div className="min-w-0 flex-1 basis-64 space-y-1">
            {total}
            {blocking.length > 0 && (
              <ul data-missing className="text-ink-secondary">
                {blocking.slice(0, MAX_REASONS).map((text) => (
                  <li key={text}>{text}</li>
                ))}
                {blocking.length > MAX_REASONS && (
                  <li>And {blocking.length - MAX_REASONS} more.</li>
                )}
              </ul>
            )}
            {failure !== null && (
              <p role="alert" className="text-worse">
                {failure}
              </p>
            )}
            {notice !== null && <p role="status">{notice}</p>}
            {saved && (
              <p role="status">
                Saved.
                {hasPlan &&
                  (budget.waits_for_run
                    ? ` ${WAITS}`
                    : " The plan updates in about two minutes.")}
              </p>
            )}
            {review !== null && (
              <p role="status" data-review>
                {changing}{" "}
                {changing === 1 ? "target changes" : "targets change"}
                {review.counts.unchanged > 0 &&
                  `, ${String(review.counts.unchanged)} unchanged`}
                {review.replaced.length > 0 &&
                  `, ${replacedText(review.replaced)}`}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {editing && (
              <button
                type="button"
                className="mb-button"
                disabled={busy}
                onClick={discard}
              >
                Discard changes
              </button>
            )}
            {review === null ? (
              <button
                type="button"
                className="mb-button primary"
                disabled={
                  changed.length === 0 ||
                  invalid ||
                  blocking.length > 0 ||
                  asking !== null ||
                  busy
                }
                onClick={() => {
                  void send(true);
                }}
              >
                {busy ? "Checking…" : "Review changes"}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="mb-button"
                  disabled={busy}
                  onClick={() => {
                    setReview(null);
                  }}
                >
                  Keep editing
                </button>
                <button
                  type="button"
                  className="mb-button primary"
                  disabled={busy || changing === 0}
                  onClick={() => {
                    void send(false);
                  }}
                >
                  {busy
                    ? "Saving…"
                    : `Save ${String(changing)} ${changing === 1 ? "target" : "targets"}`}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function MetricBudget() {
  const { dataset, metric } = route.useParams();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const result = useQuery(metricQuery(dataset, metric));
  const catalog = useQuery(treeQuery);
  const catalogHasPlan =
    catalog.data?.domains.some((domain) =>
      domain.metrics.some(
        (entry) => entry.dataset === dataset && entry.name === `plan_${metric}`,
      ),
    ) ?? false;
  const plan = useQuery({
    ...metricQuery(dataset, `plan_${metric}`),
    enabled: catalogHasPlan,
  });
  const owners = useQuery({
    ...ownersQuery(qualifiedMetricName(dataset, metric)),
    enabled: result.isSuccess,
  });
  if (result.isPending) return <Loading what="the metric" />;
  if (result.isError) return <MetricFailure error={result.error} />;
  const budget = owners.data?.budget;
  return (
    <div>
      <MetricHeader
        metric={result.data}
        dataset={dataset}
        datasetLabel={
          catalog.data?.datasets.find((entry) => entry.name === dataset)?.label
        }
        active="budget"
      />
      {owners.isError && owners.data === undefined ? (
        <ErrorState error={owners.error} />
      ) : owners.isPending ? (
        <Loading what="the targets" />
      ) : budget === null || budget === undefined ? (
        <p className="mt-4 text-ink-secondary">This metric takes no target.</p>
      ) : (
        <BudgetView
          // A draft belongs to its metric: jumping to another starts afresh.
          key={qualifiedMetricName(dataset, result.data.name)}
          dataset={dataset}
          metric={result.data}
          budget={budget}
          hasPlan={catalogHasPlan}
          planBreakdowns={Object.keys(plan.data?.values?.breakdowns ?? {})}
          search={search}
          onSearch={(patch) => {
            void navigate({
              search: { ...search, ...patch },
              resetScroll: false,
            });
          }}
        />
      )}
    </div>
  );
}
