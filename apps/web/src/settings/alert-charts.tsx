import { Bell } from "lucide-react";
import type {
  AlertCondition,
  AlertPreview,
  PreviewGroup,
} from "./alert-preview-data";
import { periodShort, type Grain } from "./alert-words";

type Condition = AlertCondition | { outside: "expected" };

/** The limit on the scale a rule is checked on: a value, or a change fraction. */
export function limitOf(when: Condition): number | null {
  if ("change" in when) {
    const number = Number(when.change.replace(/[^0-9.]/gu, "")) / 100;
    if (!Number.isFinite(number)) return null;
    return when.change.startsWith("-") ? -number : number;
  }
  if ("above" in when) return when.above;
  if ("below" in when) return when.below;
  return null;
}

/** Each period's point on that scale, oldest first: its value, or its change on the one it compares with. */
export function trendPoints(preview: AlertPreview, when: Condition) {
  return preview.periods.map((period) => {
    if (period.value === null) return null;
    const value = Number(period.value);
    if (!("change" in when)) return Number.isFinite(value) ? value : null;
    if (period.compared === null) return null;
    const compared = Number(period.compared);
    if (!Number.isFinite(compared) || compared === 0) return null;
    // As the API counts a change: against the size of the earlier value.
    return (value - compared) / Math.abs(compared);
  });
}

/** Whether the zone past the limit is above it. */
const overIsUp = (when: Condition) =>
  "above" in when || ("change" in when && !when.change.startsWith("-"));

function scale(values: readonly number[], limit: number | null) {
  const all = limit === null ? values : [...values, limit];
  const low = Math.min(...all);
  const high = Math.max(...all);
  const pad = (high - low || Math.abs(high) || 1) * 0.12;
  return { low: low - pad, high: high + pad };
}

/**
 * A row's trend: the rule's own number over its periods with its limit as a
 * dashed line, or, for a rule that checks each value of a breakdown, a bar a
 * period as tall as how many were over.
 */
export function RuleSpark({
  preview,
  when,
  label,
  quiet = false,
}: {
  preview: AlertPreview;
  when: Condition;
  label: string;
  quiet?: boolean;
}) {
  const width = 200;
  const height = 44;
  if (preview.masked) return null;
  if (preview.rule.by !== null) {
    const counts = preview.periods.map((period) => period.over ?? 0);
    const top = Math.max(1, ...counts);
    const slot = width / counts.length;
    return (
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${String(width)} ${String(height)}`}
        className={`h-11 w-full ${quiet ? "opacity-50" : ""}`}
        preserveAspectRatio="none"
      >
        {counts.map((count, index) => {
          const tall =
            count === 0 ? 2 : Math.max(4, (count / top) * (height - 4));
          const last = index === counts.length - 1;
          return (
            <rect
              key={index}
              x={index * slot + slot * 0.2}
              y={height - tall}
              width={slot * 0.6}
              height={tall}
              rx={1}
              className={
                count === 0
                  ? "fill-border"
                  : last
                    ? "fill-worse"
                    : "fill-worse opacity-45"
              }
            />
          );
        })}
      </svg>
    );
  }
  const points = trendPoints(preview, when);
  const known = points.filter((point): point is number => point !== null);
  if (known.length < 2) return null;
  const limit = limitOf(when);
  const { low, high } = scale(known, limit);
  const x = (index: number) => (index / (points.length - 1)) * (width - 6) + 3;
  const y = (value: number) =>
    height - 3 - ((value - low) / (high - low)) * (height - 6);
  const path = points
    .map((point, index) =>
      point === null ? null : `${x(index).toFixed(1)},${y(point).toFixed(1)}`,
    )
    .filter(Boolean)
    .join(" ");
  const last = points.at(-1);
  const fired = preview.periods.at(-1)?.fired === true;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${String(width)} ${String(height)}`}
      className={`h-11 w-full overflow-visible ${quiet ? "opacity-50" : ""}`}
      preserveAspectRatio="none"
    >
      {limit !== null && (
        <line
          x1={0}
          x2={width}
          y1={y(limit)}
          y2={y(limit)}
          className="stroke-ink-muted"
          strokeDasharray="3 3"
          vectorEffect="non-scaling-stroke"
        />
      )}
      <polyline
        points={path}
        fill="none"
        className="stroke-accent"
        strokeWidth={1.6}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      {last !== null && last !== undefined && (
        <circle
          cx={x(points.length - 1)}
          cy={y(last)}
          r={2.6}
          className={fired ? "fill-worse" : "fill-accent"}
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}

/**
 * The rule's number over its periods, with the zone past the limit shaded,
 * as the preview and an open alert draw it for a total.
 */
export function LimitLine({
  preview,
  when,
  grain,
  limitText,
  label,
}: {
  preview: AlertPreview;
  when: Condition;
  grain: Grain;
  limitText: string;
  label: string;
}) {
  const points = trendPoints(preview, when);
  const known = points.filter((point): point is number => point !== null);
  if (known.length < 2) return null;
  const width = 600;
  const height = 180;
  const limit = limitOf(when);
  const { low, high } = scale(known, limit);
  const x = (index: number) => (index / (points.length - 1)) * (width - 16) + 8;
  const y = (value: number) =>
    height - 8 - ((value - low) / (high - low)) * (height - 16);
  const path = points
    .map((point, index) =>
      point === null ? null : `${x(index).toFixed(1)},${y(point).toFixed(1)}`,
    )
    .filter(Boolean)
    .join(" ");
  const last = points.at(-1);
  const fired = preview.periods.at(-1)?.fired === true;
  const up = overIsUp(when);
  const ticks = [0, Math.floor((points.length - 1) / 2), points.length - 1];
  return (
    <figure className="grid gap-1" data-mb-chart>
      <div className="relative">
        <svg
          role="img"
          aria-label={label}
          viewBox={`0 0 ${String(width)} ${String(height)}`}
          className="h-44 w-full"
          preserveAspectRatio="none"
        >
          {limit !== null && (
            <>
              <rect
                x={0}
                width={width}
                y={up ? 0 : y(limit)}
                height={up ? y(limit) : height - y(limit)}
                className="fill-worse-soft"
              />
              <line
                x1={0}
                x2={width}
                y1={y(limit)}
                y2={y(limit)}
                className="stroke-ink-secondary"
                strokeDasharray="4 4"
                vectorEffect="non-scaling-stroke"
              />
            </>
          )}
          <polyline
            points={path}
            fill="none"
            className="stroke-accent"
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
          {last !== null && last !== undefined && (
            <circle
              cx={x(points.length - 1)}
              cy={y(last)}
              r={4}
              className={fired ? "fill-worse" : "fill-accent"}
            />
          )}
        </svg>
        {limit !== null && (
          <span
            className="absolute left-1 text-meta text-ink-secondary"
            style={{
              top: `calc(${String((y(limit) / height) * 100)}% ${up ? "- 1.4rem" : "+ 0.2rem"})`,
            }}
          >
            Limit {limitText}
          </span>
        )}
      </div>
      <figcaption className="flex justify-between text-meta text-ink-muted">
        {ticks.map((tick, index) => {
          const period = preview.periods[tick];
          return (
            <span key={`${String(tick)}:${String(index)}`}>
              {period ? periodShort(grain, period.start) : ""}
            </span>
          );
        })}
      </figcaption>
    </figure>
  );
}

/** A group's value on the rule's scale: its value, or its change. */
export const groupPoint = (group: PreviewGroup, when: Condition) => {
  if ("change" in when) return group.change;
  const value = group.value === null ? null : Number(group.value);
  return value !== null && Number.isFinite(value) ? value : null;
};

/**
 * One bar a value of the breakdown, over the limit in the alarm colour,
 * with the limit drawn across all of them.
 */
export function LimitBars({
  groups,
  when,
  name,
  text,
  limitText,
  label,
}: {
  groups: readonly PreviewGroup[];
  when: Condition;
  /** A group's name, from its breakdown value. */
  name: (group: PreviewGroup) => string;
  /** A group's value, as the metric writes it. */
  text: (group: PreviewGroup) => string;
  limitText: string;
  label: string;
}) {
  const limit = limitOf(when);
  const values = groups.map((group) => groupPoint(group, when));
  const widest = Math.max(
    ...values.map((value) => Math.abs(value ?? 0)),
    Math.abs(limit ?? 0),
    Number.EPSILON,
  );
  const percent = (value: number) =>
    Math.min(100, (Math.abs(value) / (widest * 1.05)) * 100);
  const share = (value: number) => `${String(percent(value))}%`;
  // The label is centred under the line, and near either end of the track it
  // slides to start at the line (near 0) or end at it (near the widest bar),
  // so it never leaves the track.
  const along = limit === null ? 0 : percent(limit);
  const EDGE = 20;
  const shift =
    along < EDGE
      ? (along / EDGE) * 50
      : along > 100 - EDGE
        ? 50 + ((along - (100 - EDGE)) / EDGE) * 50
        : 50;
  return (
    // One set of columns for the bars and the caption, so the caption's track
    // is the bars' track whatever width the values take.
    <figure
      className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)_auto] gap-x-3 gap-y-2"
      data-mb-chart
      aria-label={label}
    >
      <ul className="col-span-3 grid grid-cols-subgrid items-center gap-y-2">
        {groups.map((group, index) => {
          const value = values[index] ?? null;
          return (
            <li key={index} className="contents">
              <span className="truncate" title={name(group)}>
                {name(group)}
              </span>
              <span className="relative h-5">
                {value !== null && (
                  <span
                    className={`absolute inset-y-0 left-0 rounded-sm ${group.triggered ? "bg-worse" : "bg-accent"}`}
                    style={{ width: share(value) }}
                  />
                )}
                {limit !== null && (
                  <span
                    aria-hidden="true"
                    className="absolute -inset-y-1 w-px bg-ink"
                    style={{ left: share(limit) }}
                  />
                )}
              </span>
              <span
                className={`text-right tabular-nums ${group.triggered ? "font-semibold text-worse" : "text-ink-secondary"}`}
              >
                {text(group)}
              </span>
            </li>
          );
        })}
      </ul>
      {limit !== null && (
        <figcaption className="col-span-3 grid grid-cols-subgrid text-meta text-ink-secondary">
          <span />
          <span className="relative h-4">
            <span
              className="absolute whitespace-nowrap"
              style={{
                left: `${String(along)}%`,
                transform: `translateX(-${String(shift)}%)`,
              }}
            >
              Limit {limitText}
            </span>
          </span>
          <span />
        </figcaption>
      )}
    </figure>
  );
}

/** What the rule would have done in each of its last periods. */
export function Backtest({
  preview,
  grain,
}: {
  preview: AlertPreview;
  grain: Grain;
}) {
  const periods = preview.periods.slice(-6);
  const split = preview.rule.by !== null;
  return (
    <ol className="grid grid-cols-6 gap-1.5">
      {periods.map((period) => {
        const fired = period.fired === true;
        const name = periodShort(grain, period.start);
        return (
          <li key={period.start} className="grid gap-1 text-center">
            <span
              className={`grid h-9 place-items-center rounded font-semibold ${fired ? "bg-worse-soft text-worse" : "bg-sunken text-ink-muted"}`}
            >
              {fired ? (
                split ? (
                  String(period.over ?? 0)
                ) : (
                  <Bell size={14} aria-hidden="true" />
                )
              ) : (
                "-"
              )}
              <span className="sr-only">
                {fired
                  ? split
                    ? `${String(period.over ?? 0)} over in ${name}`
                    : `Would have alerted in ${name}`
                  : `Nothing in ${name}`}
              </span>
            </span>
            <span aria-hidden="true" className="text-meta text-ink-secondary">
              {name}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
