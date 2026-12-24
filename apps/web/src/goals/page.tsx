import { KindLink, useOpens } from "../shell/ui";
import {
  changeText,
  differenceRoundsToZero,
  formatDifference,
  formatValue,
  percentFormat,
  pointsRoundToZero,
  pointsText,
  type NumberBrand,
} from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  createContext,
  Fragment,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiError } from "../api/client";
import { verdict } from "../charts/change";
import { brandQuery } from "../shell/brand";
import { EmptyState, ErrorState, Loading, RefusalState } from "../shell/states";
import { calendarDate } from "../shell/dates";
import { CatalogMetricName } from "../catalog/metric/metric-name";
import { readable, sentence } from "../shell/text";
import {
  goalsQuery,
  periods,
  type Goal,
  type Goals,
  type GoalsSearch,
} from "./data";
import { shellQuery } from "../pages/data";
import { Select } from "../shell/page";
import { useNameOf } from "../pages/value-names";
import {
  clicked,
  leavesALevel,
  orderGoals,
  orderSplit,
  orders,
  type Order,
  type Sort,
} from "./order";
import "./goals.css";

const route = getRouteApi("/shell/wide/goals");
const STATUS = {
  on_track: "On track",
  at_risk: "At risk",
  off_track: "Off track",
};
const desktop = () => window.matchMedia("(min-width: 1024px)").matches;
const subscribe = (listener: () => void) => {
  const media = window.matchMedia("(min-width: 1024px)");
  media.addEventListener("change", listener);
  return () => {
    media.removeEventListener("change", listener);
  };
};

type Gap = NonNullable<GoalsSearch["gap"]>;
/** How every row of the page reads its gap to target: the reader's choice. */
const GapMode = createContext<Gap>("percent");

/**
 * The gap to target as a line of words, in the shown mode. Absolute is the
 * metric's own difference, signed, in points for a rate; percent is the pace.
 * `tone` follows the metric's direction: ahead of a higher-is-better target is
 * better, and a gap that shows as zero or has no direction has none.
 */
export function gapLine(goal: Goal, mode: Gap, brand: NumberBrand) {
  const level = goal.target.kind === "level";
  const against = level
    ? "the level"
    : `${goal.target.kind === "budget" ? "budget" : "target"} to date`;
  if (mode === "percent") {
    if (goal.pace === null) return null;
    return {
      text: `${formatValue(goal.pace, "0%", brand)} of ${against}`,
      tone: undefined,
    };
  }
  if (goal.gap === null) return null;
  const format = goalFormat(goal);
  const gap = Number(goal.gap);
  const points = percentFormat(format);
  const zero = points
    ? pointsRoundToZero(gap, format)
    : differenceRoundsToZero(gap, format, brand);
  const direction = goal.metric.direction;
  return {
    text: `${
      points
        ? pointsText(zero ? 0 : gap, format, brand)
        : formatDifference(zero ? 0 : gap, format, {
            ...brand,
            signDisplay: "exceptZero",
          })
    } vs ${against}`,
    tone:
      zero || direction === "in_band"
        ? undefined
        : gap > 0 === (direction === "higher_is_better")
          ? ("better" as const)
          : ("worse" as const),
  };
}

function GapText({ goal, brand }: { goal: Goal; brand: NumberBrand }) {
  const line = gapLine(goal, useContext(GapMode), brand);
  return line === null ? null : (
    <span
      className={`goal-gap tabular-nums ${line.tone === "better" ? "text-better" : line.tone === "worse" ? "text-worse" : "text-meta text-ink-muted"}`}
    >
      {line.text}
    </span>
  );
}

function Segments({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { key: string; label: string }[];
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <div className="mb-segmented flex-wrap" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          type="button"
          key={option.key}
          aria-pressed={option.key === value}
          onClick={() => {
            onChange(option.key);
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Status({ status }: { status: Goal["status"] }) {
  return status === null ? null : (
    <span className={`badge goal-status goal-${status}`}>{STATUS[status]}</span>
  );
}

/** D2 adds the Budget tab; budget goals point at the metric page until then. */
function MetricLink({
  goal,
  className,
  children,
}: {
  goal: Goal;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <KindLink
      kind="metric"
      values={{ dataset: goal.metric.dataset, name: goal.metric.name }}
      className={className}
      render={(content) => (
        <Link
          to="/catalog/metrics/$dataset/$metric"
          params={{ dataset: goal.metric.dataset, metric: goal.metric.name }}
          className={className}
        >
          {content}
        </Link>
      )}
    >
      {children}
    </KindLink>
  );
}

function GoalName({ goal }: { goal: Goal }) {
  const { dataset, name } = goal.metric;
  return (
    <CatalogMetricName
      dataset={dataset}
      metric={name}
      alone={!useOpens("metric", { dataset, name })}
    >
      {goal.metric.label ?? readable(goal.metric.name)}
    </CatalogMetricName>
  );
}

// The metric page hands metric.format to formatValue as it is, null included.
const goalFormat = (goal: Goal) => goal.metric.format ?? null;

/** The growth as the plan file states it: 0.10 reads "+10%", 0.125 "+12.5%". */
const growth = (change: string | null, brand: NumberBrand) =>
  change === null
    ? "-"
    : `${Number(change) > 0 ? "+" : ""}${formatValue(change, "0.##%", brand)}`;

/** The target's second line. The footnote names the plan file, so a level goal says only what it is. */
function targetSource(goal: Goal, brand: NumberBrand) {
  if (goal.target.kind === "budget") return "Budget to date";
  if (goal.target.kind === "level") return "Level goal";
  return `Last year ${growth(goal.target.change, brand)} to date`;
}

function Bar({ goal, brand }: { goal: Goal; brand: NumberBrand }) {
  const level = goal.target.kind === "level";
  const full = Number(level ? goal.target.level : goal.full_target);
  const scale = level ? full * 1.25 : full;
  const ratio = (value: string | null) =>
    scale === 0 || value === null
      ? 0
      : Math.max(0, Math.min(1, Number(value) / scale));
  const fill = ratio(goal.so_far) * 100;
  const tick = ratio(level ? goal.target.level : goal.target_to_date) * 100;
  const label = level
    ? `${formatValue(goal.so_far, goalFormat(goal), brand)} against a target of ${formatValue(goal.target.level, goalFormat(goal), brand)}`
    : `${String(Math.round(scale === 0 ? 0 : (Number(goal.so_far) / scale) * 100))}% of the period's target, ${String(Math.round(tick))}% expected by now`;
  // Lengths in percent of the bar's own width, with no stretched viewBox, so
  // the fill keeps the track's height and round ends at every width.
  const percent = (value: number) => `${String(value)}%`;
  return (
    <svg
      className={`goal-bar goal-${goal.status ?? "no_status"}`}
      role="img"
      aria-label={label}
    >
      <rect
        className="goal-bar-ground"
        x="0"
        y="3"
        width="100%"
        height="8"
        rx="4"
      />
      <rect
        className="goal-bar-fill"
        x="0"
        y="3"
        width={percent(fill)}
        height="8"
        rx="4"
      />
      <line
        className="goal-bar-tick"
        x1={percent(tick)}
        x2={percent(tick)}
        y1="0"
        y2="14"
      />
    </svg>
  );
}

function Change({ goal, brand }: { goal: Goal; brand: NumberBrand }) {
  if (
    goal.so_far === null ||
    goal.last_year === null ||
    Number(goal.last_year) === 0
  )
    return <span className="text-ink-muted">No comparison value</span>;
  const change =
    (Number(goal.so_far) - Number(goal.last_year)) /
    Math.abs(Number(goal.last_year));
  const result = verdict(
    change,
    goal.metric.direction === "higher_is_better"
      ? "higher"
      : goal.metric.direction === "lower_is_better"
        ? "lower"
        : null,
    change,
  );
  return (
    <span
      className={`goal-change ${result === "better" ? "text-better" : result === "worse" ? "text-worse" : "text-ink-secondary"}`}
      title="Against the same days last year"
    >
      {changeText(change, brand)}
    </span>
  );
}

/** The answer names an owner by name and title, never by email. */
function owner(goal: Goal) {
  const { name, title } = goal.metric.owner ?? {};
  return [name, title].filter((part) => part != null && part !== "").join(", ");
}

const NOT_AVAILABLE = "Not available to you";

function Row({
  goal,
  depth,
  brand,
  open,
  toggle,
  value,
  share,
  budgeted = true,
}: {
  goal: Goal;
  depth: number;
  brand: NumberBrand;
  open?: boolean;
  toggle?: () => void;
  value?: string;
  share?: string;
  budgeted?: boolean;
}) {
  const fmt = (number: string | null) =>
    formatValue(number, goalFormat(goal), brand);
  const level = goal.target.kind === "level";
  return (
    <div
      role="row"
      className={`goal-row goal-depth-${String(depth)} ${value === undefined ? "" : "goal-split-row"}`}
      data-depth={depth}
    >
      <div className="goal-title" role="rowheader">
        {toggle ? (
          <button
            className="icon-button goal-disclosure"
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} ${goal.metric.label ?? readable(goal.metric.name)} breakdown`}
            onClick={toggle}
          >
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        ) : (
          <span className="goal-disclosure" />
        )}
        <div className="min-w-0">
          <div className="font-medium">
            {value === undefined ? (
              <MetricLink goal={goal} className="goal-name">
                <GoalName goal={goal} />
              </MetricLink>
            ) : (
              value
            )}
          </div>
          <p className="text-meta text-ink-muted">
            {share ?? (
              <>
                {owner(goal)}
                {goal.split?.entered_by && (
                  <>
                    {" "}
                    · budget by {readable(goal.split.entered_by).toLowerCase()}
                  </>
                )}
              </>
            )}
          </p>
        </div>
      </div>
      {goal.unavailable ? (
        <div
          className="goal-unavailable text-meta text-ink-muted"
          role="cell"
          aria-colspan={6}
        >
          {NOT_AVAILABLE}
        </div>
      ) : (
        <>
          <div className="goal-number goal-so" role="cell" data-label="So far">
            <strong>{fmt(goal.so_far)}</strong>
          </div>
          <div
            className={`goal-number goal-target ${budgeted ? "" : "goal-empty"}`}
            role="cell"
            data-label={targetSource(goal, brand)}
          >
            {budgeted && (
              <>
                <span>
                  {level
                    ? `${goal.metric.direction === "lower_is_better" ? "At most" : "At least"} ${fmt(goal.target.level)}`
                    : fmt(goal.target_to_date)}
                </span>
                <small className="goal-sub">{targetSource(goal, brand)}</small>
              </>
            )}
          </div>
          <div className="goal-progress" role="cell">
            {budgeted ? (
              <>
                <Bar goal={goal} brand={brand} />
                <GapText goal={goal} brand={brand} />
              </>
            ) : (
              <span className="text-meta text-ink-muted">
                No budget at this level
              </span>
            )}
          </div>
          <div
            className={`goal-number goal-landing ${budgeted ? "" : "goal-empty"}`}
            role="cell"
            data-label="Landing"
          >
            {budgeted &&
              (level ? (
                <span className="text-ink-muted">
                  <span aria-hidden="true">-</span>
                  <span className="sr-only">No landing for a level goal</span>
                </span>
              ) : (
                fmt(goal.landing)
              ))}
          </div>
          <div
            className="goal-number goal-last"
            role="cell"
            data-label="Last year"
          >
            <Change goal={goal} brand={brand} />
          </div>
          <div
            className={`goal-status-cell ${budgeted && goal.status !== null ? "" : "goal-empty"}`}
            role="cell"
          >
            {budgeted && <Status status={goal.status} />}
          </div>
        </>
      )}
    </div>
  );
}

function Split({
  goal,
  depth,
  dimension,
  select,
  split,
  brand,
  error,
  pending,
  order,
}: {
  goal: Goal;
  depth: number;
  dimension: string;
  select: (dimension: string) => void;
  split: Goals["splits"][number] | undefined;
  brand: NumberBrand;
  error: unknown;
  pending: boolean;
  /** How the rows of this split stand among themselves; the plan's order when null. */
  order: Order | null;
}) {
  const nameOf = useNameOf();
  // A row's name is what the reader sees, so a sort by name follows it.
  const shown = (row: { value: string }) =>
    split?.field === undefined ? row.value : nameOf(row.value, split.field);
  const budgeted = split?.budgeted ?? false;
  const rows =
    split === undefined ? [] : orderSplit(goal, split.rows, order, shown);
  return (
    <>
      <div role="row" className={`goal-split-head goal-depth-${String(depth)}`}>
        <div role="cell" className="flex flex-wrap items-center gap-2">
          <span className="text-meta text-ink-muted">By</span>
          <Segments
            label={`Split ${goal.metric.label ?? readable(goal.metric.name)} by`}
            value={dimension}
            options={(goal.split?.dimensions ?? []).map((key) => ({
              key,
              label: sentence(key),
            }))}
            onChange={select}
          />
        </div>
      </div>
      {error !== null ? (
        <div role="row">
          <div role="cell">
            {error instanceof ApiError &&
            error.kind === "goals.too_many_queries" ? (
              <TooManyQueries error={error} />
            ) : (
              <ErrorState error={error} />
            )}
          </div>
        </div>
      ) : pending ? (
        <div role="row">
          <div role="cell">
            <Loading what="the breakdown" />
          </div>
        </div>
      ) : split?.unavailable ? (
        <div role="row" className="goal-split-row">
          <div role="cell" className="text-meta text-ink-muted">
            {NOT_AVAILABLE}
          </div>
        </div>
      ) : (
        rows.map((row) => {
          const total = Number(budgeted ? goal.full_target : goal.so_far);
          const part = Number(budgeted ? row.full_target : row.so_far);
          const share =
            total === 0
              ? "No group value"
              : `${String(Math.round((part / total) * 100))}% of the group ${budgeted ? "budget" : "so far"}`;
          return (
            <Row
              key={row.value}
              goal={{ ...goal, ...row, split: null, children: [] }}
              depth={depth}
              brand={brand}
              value={shown(row)}
              share={share}
              budgeted={budgeted}
            />
          );
        })
      )}
      <div
        role="row"
        className={`goal-split-foot goal-depth-${String(depth)} text-meta text-ink-muted`}
      >
        <div role="cell">
          {split?.budgeted
            ? `The ${String(split.rows.length)} ${sentence(dimension).toLowerCase()} ${split.rows.length === 1 ? "budget adds" : "budgets add"} up to the group budget. ${split.rows.length === 1 ? "It is" : "Each is"} set by the metric's budget owner.`
            : `This budget was entered ${goal.split?.entered_by ? `by ${readable(goal.split.entered_by).toLowerCase()}` : "as a total"}, so this dimension shows so far and last year, with no target.`}
        </div>
      </div>
    </>
  );
}

function MapNode({ goal, brand }: { goal: Goal; brand: NumberBrand }) {
  return (
    <li>
      <MetricLink goal={goal} className="goal-map-card panel">
        <span className="font-medium">
          <GoalName goal={goal} />
        </span>
        <span className="flex flex-wrap items-center justify-between gap-1">
          {goal.unavailable ? (
            <span className="text-meta text-ink-muted">{NOT_AVAILABLE}</span>
          ) : (
            <>
              <strong className="tabular-nums">
                {formatValue(goal.so_far, goalFormat(goal), brand)}
              </strong>
              <Status status={goal.status} />
            </>
          )}
        </span>
        {!goal.unavailable && (
          <>
            <Bar goal={goal} brand={brand} />
            <span className="text-meta text-ink-muted">
              {goal.target.kind === "level"
                ? `${goal.metric.direction === "lower_is_better" ? "At most" : "At least"} ${formatValue(goal.target.level, goalFormat(goal), brand)}`
                : null}
            </span>
            <GapText goal={goal} brand={brand} />
          </>
        )}
      </MetricLink>
      {goal.children.length > 0 && (
        <ul>
          {goal.children.map((child) => (
            <MapNode key={child.metric.key} goal={child} brand={brand} />
          ))}
        </ul>
      )}
    </li>
  );
}

const COLUMNS: { label: string; sort?: Sort }[] = [
  { label: "Goal", sort: "name" },
  { label: "So far", sort: "so_far" },
  { label: "Target to date", sort: "target" },
  { label: "Progress", sort: "progress" },
  { label: "Landing", sort: "landing" },
  { label: "Last year" },
  { label: "Status" },
];
const SORT_LABEL: Record<Sort, string> = {
  name: "Goal",
  so_far: "So far",
  target: "Target to date",
  progress: "Progress",
  landing: "Landing",
};
/** What Progress orders by is what the gap switch shows, so its name says which. */
const progressBy = (gap: Gap) =>
  gap === "absolute" ? "absolute gap" : "percent of target to date";
/** A header's name for assistive technology: the label, and for Progress what it sorts by. */
const sortName = (sort: Sort, gap: Gap) =>
  sort === "progress"
    ? `Progress, sorted by ${progressBy(gap)}`
    : SORT_LABEL[sort];
const sortHint = (sort: Sort, gap: Gap) =>
  sort === "name"
    ? "Sort by name"
    : sort === "progress"
      ? `Sort by ${progressBy(gap)}, as the gap switch shows it`
      : `Sort ${SORT_LABEL[sort].toLowerCase()}: rows of one metric, and goals measured in the same unit`;

/** Below the table's width its headers are gone, so the sort is a control of its own. */
function SortBy({
  search,
  gap,
  change,
}: {
  search: GoalsSearch;
  gap: Gap;
  change: (patch: Partial<GoalsSearch>) => void;
}) {
  const desc = search.direction === "desc";
  return (
    <label className="goal-sort-by">
      Sort by
      <Select
        className="min-w-0 flex-1"
        aria-label="Sort rows"
        value={search.sort ?? ""}
        onChange={(event) => {
          const next = event.target.value;
          const sort = (Object.keys(SORT_LABEL) as Sort[]).find(
            (name) => name === next,
          );
          change({ sort, direction: undefined });
        }}
      >
        <option value="">Plan order</option>
        {(Object.keys(SORT_LABEL) as Sort[]).map((sort) => (
          <option key={sort} value={sort}>
            {sort === "progress"
              ? `Progress (${progressBy(gap)})`
              : SORT_LABEL[sort]}
          </option>
        ))}
      </Select>
      <button
        type="button"
        className="mb-button"
        disabled={search.sort === undefined}
        onClick={() => {
          change({ direction: desc ? undefined : "desc" });
        }}
      >
        {desc ? "Descending" : "Ascending"}
      </button>
    </label>
  );
}

export function GoalsContent({
  answer,
  search,
  change,
  brand,
}: {
  answer: Goals;
  search: GoalsSearch;
  change: (patch: Partial<GoalsSearch>) => void;
  brand: NumberBrand;
}) {
  const wide = useSyncExternalStore(subscribe, desktop, () => false);
  const [opened, setOpened] = useState<Record<string, string>>({});
  const splitQuery = useQuery({
    ...goalsQuery(
      search,
      Object.entries(opened).map(
        ([metric, dimension]) => `${metric}:${dimension}`,
      ),
    ),
    enabled: Object.keys(opened).length > 0,
  });
  const current =
    Object.keys(opened).length > 0 && splitQuery.data !== undefined
      ? splitQuery.data
      : answer;
  const selectedPlan = answer.plan.key;
  // The project's day; the clock's until the shell has answered.
  const today = useQuery({ ...shellQuery, enabled: false }).data?.days.today;
  const options = periods(today ?? new Date().toISOString().slice(0, 10));
  const selectedPeriod = search.period ?? answer.period.key;
  // The reader's choice is in the address; the plan file's opens the page.
  const gap: Gap = search.gap ?? answer.plan.target_gap;
  const order = orders(search, answer.plan.split_sort, gap);
  const renderTree = (goals: readonly Goal[], depth = 0): React.ReactNode =>
    orderGoals(goals, order.goals).map((goal) => {
      const dimension = opened[goal.metric.key];
      const defaultDimension =
        goal.split?.entered_by ?? goal.split?.dimensions[0];
      return (
        <Fragment key={goal.metric.key}>
          <Row
            goal={goal}
            depth={depth}
            brand={brand}
            open={dimension !== undefined}
            toggle={
              defaultDimension === undefined
                ? undefined
                : () => {
                    setOpened((before) => {
                      const next = { ...before };
                      if (next[goal.metric.key] !== undefined)
                        return Object.fromEntries(
                          Object.entries(next).filter(
                            ([key]) => key !== goal.metric.key,
                          ),
                        );
                      next[goal.metric.key] = defaultDimension;
                      return next;
                    });
                  }
            }
          />
          {dimension !== undefined && (
            <Split
              goal={goal}
              depth={depth + 1}
              dimension={dimension}
              select={(next) => {
                setOpened((before) => ({ ...before, [goal.metric.key]: next }));
              }}
              split={splitQuery.data?.splits.find(
                (split) =>
                  split.metric === goal.metric.key &&
                  split.dimension === dimension,
              )}
              brand={brand}
              error={splitQuery.error}
              pending={splitQuery.isPending}
              order={order.splits}
            />
          )}
          {renderTree(goal.children, depth + 1)}
        </Fragment>
      );
    });
  const direction = search.direction ?? "asc";
  const columns = (
    <div className="goal-columns" role="row">
      {COLUMNS.map(({ label, sort }) => {
        const active = sort !== undefined && search.sort === sort;
        return (
          <span
            key={label}
            role="columnheader"
            aria-sort={
              active
                ? direction === "desc"
                  ? "descending"
                  : "ascending"
                : undefined
            }
          >
            {sort === undefined ? (
              label
            ) : (
              <button
                type="button"
                className="goal-sort"
                aria-label={sortName(sort, gap)}
                title={sortHint(sort, gap)}
                onClick={() => {
                  change(clicked(sort, search));
                }}
              >
                {label}
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
  const sortNote = leavesALevel(
    [...current.tree, ...current.guardrails],
    order.goals,
  );
  const { summary } = current;
  return (
    <GapMode value={gap}>
      <div className="goals-page">
        <h1 className="page-title">Goals</h1>
        <p className="page-note">{answer.plan.objective}</p>
        <div className="goal-tools">
          {answer.plans.length > 1 && (
            <Segments
              label="Plan"
              options={[...answer.plans]
                .sort(
                  (a, b) =>
                    Number(b.key === "company") - Number(a.key === "company") ||
                    a.key.localeCompare(b.key),
                )
                .map((plan) => ({
                  key: plan.key,
                  label:
                    plan.key === "company" ? "Company" : sentence(plan.key),
                }))}
              value={selectedPlan}
              onChange={(plan) => {
                setOpened({});
                change({ plan });
              }}
            />
          )}
          <Segments
            label="Period"
            options={options}
            value={selectedPeriod}
            onChange={(period) => {
              change({ period });
            }}
          />
          <Segments
            label="Show the gap to target as"
            options={[
              { key: "percent", label: "Percent gap" },
              { key: "absolute", label: "Absolute gap" },
            ]}
            value={gap}
            onChange={(next) => {
              change({ gap: next === "absolute" ? "absolute" : "percent" });
            }}
          />
          {wide && (
            <Segments
              label="View"
              options={[
                { key: "list", label: "List" },
                { key: "map", label: "Map" },
              ]}
              value={search.view ?? "list"}
              onChange={(view) => {
                change({ view: view === "map" ? "map" : "list" });
              }}
            />
          )}
        </div>
        <div className="goal-summary">
          <p aria-live="polite">
            <strong>
              {summary.goals} {summary.goals === 1 ? "goal" : "goals"}
            </strong>{" "}
            · {summary.on_track} on track ·{" "}
            <span className="text-warning">{summary.at_risk} at risk</span> ·{" "}
            <span className="text-worse">{summary.off_track} off track</span>
          </p>
          <p className="text-meta text-ink-muted">
            Through{" "}
            {current.period.through === null
              ? "no completed day"
              : calendarDate(current.period.through)}
            . A budget is spread over its days, so budget to date is what the
            plan expected by now.
          </p>
        </div>
        <section className="panel goal-list">
          <header className="goal-list-head">
            <h2 className="section-title">The tree</h2>
            {!(search.view === "map" && wide) && (
              <SortBy search={search} gap={gap} change={change} />
            )}
          </header>
          {search.view === "map" && wide ? (
            <div className="goal-map">
              <ul>
                {current.tree.map((goal) => (
                  <MapNode key={goal.metric.key} goal={goal} brand={brand} />
                ))}
              </ul>
            </div>
          ) : (
            <div role="table" aria-label="The tree">
              {columns}
              <div className="goal-rows" role="rowgroup">
                {renderTree(current.tree)}
              </div>
            </div>
          )}
        </section>
        {sortNote && (
          <p className="text-meta text-ink-muted" role="status">
            Goals measured in different units keep the plan's order for this
            column. Progress as a percent and Goal sort every level.
          </p>
        )}
        {current.left_out > 0 && (
          <p className="text-meta text-ink-muted">
            {current.left_out === 1
              ? "1 goal is left out because you cannot read its metric. Numbers above are not affected."
              : `${String(current.left_out)} goals are left out because you cannot read their metrics. Numbers above are not affected.`}
          </p>
        )}
        {current.guardrails.length > 0 && (
          <section className="panel goal-list" aria-label="Guardrails">
            <header className="goal-list-head">
              <h2 className="section-title">
                Guardrails{" "}
                <span className="text-ink-muted">
                  {current.guardrails.length}
                </span>
              </h2>
              <span className="text-meta text-ink-muted">
                What must not break on the way
              </span>
            </header>
            <div role="table" aria-label="Guardrails list">
              {columns}
              <div className="goal-rows" role="rowgroup">
                {renderTree(current.guardrails)}
              </div>
            </div>
          </section>
        )}
      </div>
    </GapMode>
  );
}

/** The read was refused for its size: say what was measured and what would pass. */
function TooManyQueries({ error }: { error: ApiError }) {
  return (
    <section
      role="alert"
      className="flex max-w-(--measure) flex-col items-start gap-1 py-6"
    >
      <h2 className="section-title">Too much to read at once</h2>
      <p className="text-ink-secondary">{error.message}</p>
      {error.detail?.suggestion != null && (
        <p className="text-ink">{error.detail.suggestion}</p>
      )}
    </section>
  );
}

export default function GoalsPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const query = useQuery(goalsQuery(search));
  const brand = useQuery(brandQuery);
  const error = query.error ?? brand.error;
  if (
    query.error instanceof ApiError &&
    query.error.status === 404 &&
    query.error.kind === "goals.plan_unavailable" &&
    search.plan !== undefined
  )
    return (
      <>
        <h1 className="page-title">Goals</h1>
        <EmptyState title="Unknown plan">
          <p>
            There is no plan called <code>{search.plan}</code> this year.{" "}
            <Link to="/goals" search={{ view: search.view }}>
              Open the default plan
            </Link>
            .
          </p>
        </EmptyState>
      </>
    );
  if (query.error instanceof ApiError && query.error.status === 404)
    return (
      <>
        <h1 className="page-title">Goals</h1>
        <EmptyState title="No goal plan yet">
          <p>
            A plan for {new Date().getUTCFullYear()}, an objective with metric
            targets, is added to the project as a change in git. It shows here
            once that change is published.
          </p>
        </EmptyState>
      </>
    );
  if (error instanceof ApiError && error.status === 403)
    return (
      <>
        <h1 className="page-title">Goals</h1>
        <RefusalState error={error} />
      </>
    );
  if (error instanceof ApiError && error.kind === "goals.too_many_queries")
    return (
      <>
        <h1 className="page-title">Goals</h1>
        <TooManyQueries error={error} />
      </>
    );
  if (error !== null)
    return (
      <>
        <h1 className="page-title">Goals</h1>
        <ErrorState error={error} />
      </>
    );
  if (query.data === undefined || brand.data === undefined)
    return (
      <>
        <h1 className="page-title">Goals</h1>
        <Loading what="goals" />
      </>
    );
  return (
    <GoalsContent
      key={query.data.plan.file}
      answer={query.data}
      search={search}
      brand={brand.data}
      change={(patch) => {
        void navigate({ search: { ...search, ...patch } });
      }}
    />
  );
}
