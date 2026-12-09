import { formatDifference, formatValue } from "@metrics-book/charts";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { ApiError } from "../../../api/client";
import { treeQuery } from "../../../api/catalog";
import { LineView, type Line } from "../../../charts/line";
import { Select } from "../../../shell/page";
import { brandQuery } from "../../../shell/brand";
import { ErrorState, Loading } from "../../../shell/states";
import { sentence } from "../../../shell/text";
import { MetricFailure } from "../../values/page";
import { MetricHeader } from "../header";
import { qualifiedMetricName } from "../identity";
import { ownersQuery, type Owners } from "../ownership";
import { metricQuery, type Metric } from "../queries";
import { BudgetGrid, type Cell, type Row } from "./grid";
import {
  buildModel,
  itemsOf,
  keyOf,
  lockReason,
  notOwnerReason,
  sumOf,
  varianceTone,
  type By,
} from "./model";
import {
  decimal,
  GRAINS,
  offeredYears,
  parsePaste,
  periodsOf,
  variance,
  type Grain,
} from "./periods";
import {
  actualsQuery,
  budgetRecordsQuery,
  budgetValue,
  writeBudget,
  type WriteAnswer,
} from "./queries";
import type { BudgetState } from "./search";

const route = getRouteApi(
  "/shell/tree/catalog/metrics/$dataset/$metric/budget",
);

/** Below 1024 px the grid is one card per period (the app's phone-card rule). */
function useNarrow() {
  const query = "(max-width: 1023px)";
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => {
      setNarrow(list.matches);
    };
    list.addEventListener("change", update);
    return () => {
      list.removeEventListener("change", update);
    };
  }, []);
  return narrow;
}

/** The refusal's own words for a cell: code, rule and the suggestion. */
function refusalText(error: ApiError) {
  const { detail } = error;
  return [error.kind, detail?.rule ?? error.message, detail?.suggestion]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(". ");
}

const PLAN_NOTE = "From the plan data";

export type BudgetBlock = NonNullable<Owners["budget"]>;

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
  metric: Pick<Metric, "name" | "format" | "values" | "tags">;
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
  const narrow = useNarrow();
  const years = offeredYears(now);
  const year = Math.min(
    Math.max(search.year ?? now.getUTCFullYear(), years[0] ?? 0),
    years.at(-1) ?? 0,
  );
  const grains = GRAINS.filter((value) => budget.grains.includes(value));
  const grain: Grain =
    grains.find((value) => value === search.grain) ?? grains[0] ?? "month";
  const periods = useMemo(() => periodsOf(year, grain), [year, grain]);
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
  // The grid reads the chosen grain, so anfra computes each quarter and year.
  const grid = useQuery({
    ...actualsQuery({
      ...request,
      grain,
      member: by === null ? null : (breakdowns[by] ?? null),
      plan: hasPlan && (by === null || planBreakdowns.includes(by)),
    }),
    enabled: date !== null,
  });
  // In a split the grid reads the plan only when it breaks down by the split,
  // so the plan's total, which the Total row shows as in Total mode, is read
  // on its own. At the month grain it is the trend's own read.
  const planTotals = useQuery({
    ...actualsQuery({ ...request, grain, member: null, plan: hasPlan }),
    enabled: date !== null && by !== null && hasPlan,
  });
  // The chart is always by month; at the month grain it is the same read.
  const trend = useQuery({
    ...actualsQuery({
      ...request,
      grain: "month",
      member: null,
      plan: hasPlan,
    }),
    enabled: date !== null,
  });
  const model = useMemo(
    () =>
      buildModel(
        records.data ?? [],
        grain,
        by,
        by === null ? [] : [...(grid.data?.members.keys() ?? [])],
      ),
    [records.data, grain, by, grid.data],
  );
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [review, setReview] = useState<WriteAnswer | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const editing = drafts.size > 0;
  const ownerReason = budget.can_set ? null : notOwnerReason(metric.tags);

  const format = (value: string | number | null) =>
    value === null ? "" : formatValue(value, metric.format, brand);
  const storedText = (key: string) => {
    const record = model.stored.get(key);
    return record === undefined ? undefined : budgetValue(record);
  };
  const valueText = (key: string): string =>
    drafts.get(key) ?? storedText(key) ?? "";
  /**
   * The published plan for a cell: the total's, or the member's when the plan
   * breaks down by the split. A stored budget wins over it (budgets spec B4).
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
  /** What is in effect for a cell: its budget, or else the plan. */
  const effective = (value: string, from: string) => {
    const text = valueText(keyOf(value, from));
    return decimal(text) === null ? planText(value, from) : text;
  };
  /** Every stored budget of a period, whatever level it was entered at. */
  const storedSum = (from: string) =>
    sumOf(
      [...model.stored.entries()]
        .filter(([key]) => key.endsWith(`|${from}`))
        .map(([, record]) => budgetValue(record))
        .filter((value): value is string => typeof value === "string"),
    );

  const reset = () => {
    setProblems(new Map());
    setReview(null);
    setSaved(false);
    setFailure(null);
    setNotice(null);
  };
  const edit = (key: string, text: string) => {
    const next = new Map(drafts);
    if (text === (storedText(key) ?? "")) next.delete(key);
    else next.set(key, text);
    setDrafts(next);
    reset();
  };
  const discard = () => {
    setDrafts(new Map());
    reset();
  };
  const problemFor = (key: string) => {
    const text = drafts.get(key);
    if (problems.has(key)) return problems.get(key);
    if (text !== undefined && decimal(text) === null)
      return "Use digits and a point, such as 120000.25.";
    return undefined;
  };

  const inputCell = (value: string, period: (typeof periods)[number]): Cell => {
    const key = keyOf(value, period.from);
    const reason = lockReason(model, period, by, now, ownerReason);
    const text = valueText(key);
    if (reason !== null) {
      const level = model.levels.get(period.from);
      const shown =
        by === null && level !== undefined && level !== null
          ? storedSum(period.from)
          : text;
      if (shown !== null && shown !== "")
        return { kind: "locked", reason, text: format(shown) };
      const planned =
        level === undefined || level === by
          ? planFor(value, period.from)
          : undefined;
      return planned === undefined
        ? { kind: "locked", reason, text: "No budget" }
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
      saved: model.stored.has(key) && !drafts.has(key),
      // A stored value reads like the locked cells until it is focused.
      ...(model.stored.has(key) && !drafts.has(key) && text !== ""
        ? { formatted: format(text) }
        : {}),
      ...(planned === undefined
        ? {}
        : { placeholder: format(planned), note: PLAN_NOTE }),
      ...(problem === undefined ? {} : { problem }),
    };
  };
  /**
   * A period's budget in total: what the grid holds at the level shown, or
   * the stored records when the period is entered at another level, which
   * stay in place and are shown, locked.
   */
  const totalOf = (
    period: (typeof periods)[number],
  ): { text: string | null; locked: boolean; plan?: boolean } => {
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

  const rows: Row[] = [];
  if (by === null)
    rows.push({
      label: "Budget",
      cells: periods.map((period) => inputCell("", period)),
    });
  else {
    for (const value of model.values)
      rows.push({
        label: value,
        cells: periods.map((period) => inputCell(value, period)),
      });
    rows.push({
      label: "Total",
      cells: periods.map((period): Cell => {
        const { text, locked, plan } = totalOf(period);
        if (locked)
          return {
            kind: "locked",
            reason: plan
              ? `${PLAN_NOTE}. Enter values by ${by.replaceAll("_", " ")} to set a budget.`
              : (lockReason(model, period, by, now, ownerReason) ??
                "Entered at another level."),
            text: text === null ? "No budget" : format(text),
            ...(plan ? { note: PLAN_NOTE } : {}),
          };
        return {
          kind: "text",
          text: text === null ? "No budget" : format(text),
          ...(text === null ? { tone: "muted" as const } : {}),
        };
      }),
    });
  }
  // Periods after the latest actual have no actual yet, which is not a gap.
  const latestActual = [...(grid.data?.total.keys() ?? [])].sort().at(-1);
  const notYet = (): Cell => ({
    kind: "text",
    text: "Not yet",
    tone: "muted",
  });
  const isFuture = (period: (typeof periods)[number]) =>
    latestActual !== undefined && period.from > latestActual;
  const actualRow = (label: string, series: ReadonlyMap<string, number>) =>
    rows.push({
      label,
      cells: periods.map((period): Cell => {
        const value = series.get(period.from);
        if (value === undefined && isFuture(period)) return notYet();
        return {
          kind: "text",
          text: value === undefined ? "" : format(value),
        };
      }),
    });
  if (by !== null)
    for (const value of model.values)
      actualRow(`Actual ${value}`, grid.data?.members.get(value) ?? new Map());
  const actuals = periods.map((period) => grid.data?.total.get(period.from));
  actualRow("Actual", grid.data?.total ?? new Map());
  rows.push({
    label: "Variance",
    cells: periods.map((period, index): Cell => {
      const entry = variance(actuals[index] ?? null, totalOf(period).text);
      if (entry === null && isFuture(period)) return notYet();
      return entry === null
        ? { kind: "text", text: "" }
        : {
            kind: "text",
            text: `${formatDifference(entry.amount, metric.format, brand)}${
              entry.percent === null
                ? ""
                : ` (${formatValue(entry.percent, "0.0%", brand)})`
            }`,
            ...(varianceTone(entry.amount, metric.tags) === undefined
              ? {}
              : { tone: varianceTone(entry.amount, metric.tags) }),
          };
    }),
  });

  const paste = (text: string, row: number, column: number) => {
    const block = parsePaste(text);
    const next = new Map(drafts);
    let lost = 0;
    block.forEach((cells, rowOffset) => {
      const target = rows[row + rowOffset];
      cells.forEach((entry, columnOffset) => {
        const cell = target?.cells[column + columnOffset];
        if (cell?.kind !== "input") {
          lost += 1;
          return;
        }
        if (entry === (storedText(cell.key) ?? "")) next.delete(cell.key);
        else next.set(cell.key, entry);
      });
    });
    setDrafts(next);
    reset();
    if (lost > 0)
      setNotice(
        `${String(lost)} pasted ${lost === 1 ? "cell" : "cells"} had no editable target.`,
      );
  };

  const changed = itemsOf(metric.name, periods, by, drafts);
  const invalid = changed.some(({ key }) => problemFor(key) !== undefined);
  const send = async (dryRun: boolean) => {
    setBusy(true);
    setFailure(null);
    setProblems(new Map());
    try {
      const answer = await writeBudget(
        changed.map(({ item }) => ({
          ...item,
          fields: { value: decimal(item.fields.value) ?? item.fields.value },
        })),
        dryRun,
      );
      if (dryRun) setReview(answer);
      else {
        setReview(null);
        setDrafts(new Map());
        setSaved(true);
        await client.invalidateQueries({ queryKey: ["budget", "records"] });
      }
    } catch (error) {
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

  const labels = periods.map((period) => period.label);
  const months = useMemo(() => periodsOf(year, "month"), [year]);
  const trendLines = useMemo(() => {
    const lines: Line[] = [
      {
        name: "Actual",
        values: months.map((m) => trend.data?.total.get(m.from) ?? null),
      },
    ];
    if (hasPlan)
      lines.push({
        name: "Plan",
        values: months.map((m) => trend.data?.plan.get(m.from) ?? null),
        plan: true,
      });
    return lines;
  }, [months, trend.data, hasPlan]);
  const categories = useMemo(() => months.map((m) => m.label), [months]);
  const drawn = trendLines.some((line) =>
    line.values.some((value) => value !== null),
  );

  // A failed refresh keeps the grid the person is editing.
  if (records.data === undefined)
    return records.isError ? (
      <ErrorState error={records.error} />
    ) : (
      <Loading what="the budget" />
    );
  const changing = (review?.counts.new ?? 0) + (review?.counts.changed ?? 0);
  return (
    <div className="mt-4 space-y-5">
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
        {/* Below 768 the level is a select like Year and Grain: the
            segments would run past a phone's edge. */}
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
        {editing && (
          <button type="button" className="mb-button" onClick={discard}>
            Discard changes
          </button>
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
      {budget.can_set && (
        <p className="text-ink-secondary">
          {records.data.length === 0 &&
            `${
              months.some(
                (m) => (trend.data?.plan.get(m.from) ?? null) !== null,
              )
                ? by !== null && !planBreakdowns.includes(by)
                  ? "No budget is set here yet; only the total comes from the plan data."
                  : "No budget is set here yet, so the months show the plan data."
                : "No budget yet."
            } `}
          Open months take a number: type it or paste a block from a
          spreadsheet. Closed months change through a pull request that names
          the metric in expected_changes.
        </p>
      )}
      {drawn && (
        <LineView
          categories={categories}
          lines={trendLines}
          format={metric.format}
          brand={brand}
          label="Actual and plan by month. The plan is the dashed line."
        />
      )}
      <BudgetGrid
        corner={narrow ? "Period" : ""}
        periods={labels}
        rows={rows}
        narrow={narrow}
        onEdit={edit}
        onPaste={paste}
      />
      {model.stored.size > 0 && (
        <p className="text-ui text-ink-muted">
          A saved budget is in the plan after the next run.
        </p>
      )}
      {(grid.isError || trend.isError) && (
        <p role="alert" className="text-worse">
          The actual values could not be read.
        </p>
      )}
      {by !== null && grid.isPending && date !== null && (
        <Loading what={`${by.replaceAll("_", " ")} values`} />
      )}
      {failure !== null && (
        <p role="alert" className="text-worse">
          {failure}
        </p>
      )}
      {notice !== null && <p role="status">{notice}</p>}
      {saved && (
        <p role="status">Saved. The plan updates after the next run.</p>
      )}
      {review !== null && (
        <p role="status" data-review>
          {changing} {changing === 1 ? "budget changes" : "budgets change"}
          {review.counts.unchanged > 0 &&
            `, ${String(review.counts.unchanged)} unchanged`}
        </p>
      )}
      {budget.can_set && (
        <div className="flex flex-wrap gap-2">
          {review === null ? (
            <button
              type="button"
              className="mb-button"
              disabled={changed.length === 0 || invalid || busy}
              onClick={() => {
                void send(true);
              }}
            >
              Review changes
            </button>
          ) : (
            <>
              <button
                type="button"
                className="mb-button"
                disabled={busy || changing === 0}
                onClick={() => {
                  void send(false);
                }}
              >
                Save {changing} {changing === 1 ? "budget" : "budgets"}
              </button>
              <button
                type="button"
                className="mb-button"
                onClick={() => {
                  setReview(null);
                }}
              >
                Keep editing
              </button>
            </>
          )}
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
      {owners.isError ? (
        <ErrorState error={owners.error} />
      ) : owners.isPending ? (
        <Loading what="the budget" />
      ) : budget === null || budget === undefined ? (
        <p className="mt-4 text-ink-secondary">
          No budget is set for this metric.
        </p>
      ) : (
        <BudgetView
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
