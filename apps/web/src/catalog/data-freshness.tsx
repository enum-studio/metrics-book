import { Link } from "@tanstack/react-router";
import { Clock3 } from "lucide-react";
import { utcDateTime } from "../shell/dates";
import {
  allFrozen,
  FROZEN_NOTE,
  loading,
  oldest,
  throughOf,
} from "../pages/freshness";
import type { LineageNode } from "./lineage/graph";

type DataFreshness = NonNullable<LineageNode["data_freshness"]>;

const shortTime = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});

export function Timestamp({
  value,
  short,
}: {
  value: string;
  short?: boolean;
}) {
  const date = new Date(value);
  return (
    <time dateTime={value} title={utcDateTime(date)}>
      {short ? shortTime.format(date) : utcDateTime(date)}
    </time>
  );
}

/** The time the data is known to run through; the rule the page pill uses. */
export function dataThrough(freshness?: DataFreshness | null): string | null {
  return freshness ? throughOf(freshness.inputs) : null;
}

/**
 * The day a metric's rows are whole up to, given the first day of its latest
 * period with rows. A frozen copy counts only when no later period has any:
 * rows after its end show that the metric went on without it.
 */
export function wholeThrough(
  freshness: DataFreshness,
  latest: string,
): string | undefined {
  const through = throughOf(freshness.inputs)?.slice(0, 10);
  if (through === undefined) return undefined;
  const copies = freshness.inputs.flatMap(({ frozen, loaded_at }) =>
    frozen === true && loaded_at !== null ? [loaded_at.slice(0, 10)] : [],
  );
  return [through, ...copies.filter((day) => day >= latest)].sort()[0];
}

/** True when an input has no recorded load time. */
export function hasUnrecordedLoad(freshness: DataFreshness) {
  return freshness.inputs.some((input) => input.loaded_at === null);
}

/** True when the traced data is partial: untraced parts, or an input with no load time. */
export function isPartial(freshness: DataFreshness) {
  return !freshness.complete || hasUnrecordedLoad(freshness);
}

/** True when the oldest known input load is older than the target allows. */
export function isKnownLate(
  freshness: DataFreshness | null | undefined,
  targetHours: number | undefined,
  now: number = Date.now(),
) {
  if (!freshness || targetHours === undefined) return false;
  if (allFrozen(freshness.inputs)) return false;
  const loaded = oldest(freshness.inputs, "loaded_at");
  if (!loaded) return false;
  return now - Date.parse(loaded) > targetHours * 3_600_000;
}

export function FreshnessCardFacts({
  freshness,
}: {
  freshness?: DataFreshness | null;
}) {
  if (!freshness) return null;
  // The same rule as the page pill: source updates only when every input has one.
  const asOf = throughOf(freshness.inputs);
  const live = loading(freshness.inputs);
  const byUpdate = live.every((input) => input.source_updated_at !== null);
  const kind = live.length < freshness.inputs.length ? "live input" : "input";
  const whole =
    freshness.complete &&
    (byUpdate || freshness.inputs.every((input) => input.loaded_at !== null));
  return (
    <div className="lineage-freshness">
      {freshness.transformed_at && (
        <div>
          dbt rebuilt <Timestamp value={freshness.transformed_at} short />
        </div>
      )}
      {asOf ? (
        <div>
          {byUpdate
            ? whole
              ? "Oldest source update"
              : "Known source update"
            : whole
              ? `Oldest ${kind} load`
              : `Known ${kind} load`}{" "}
          <Timestamp value={asOf} short />
        </div>
      ) : (
        <div>Input freshness unavailable</div>
      )}
    </div>
  );
}

export function DataFreshnessDetails({
  freshness,
  showRebuild = true,
  currentNode,
  compact = false,
}: {
  freshness?: DataFreshness | null;
  showRebuild?: boolean;
  currentNode?: string;
  /** Drops the outer margin, for a card that sits inside a fold. */
  compact?: boolean;
}) {
  if (!freshness) return null;
  const updated = oldest(freshness.inputs, "source_updated_at");
  const loaded = oldest(freshness.inputs, "loaded_at");
  const upstream = freshness.inputs.filter(
    (input) => input.node_id !== currentNode,
  );
  const updatesComplete = freshness.inputs.every(
    (input) => input.source_updated_at !== null,
  );
  return (
    <section
      aria-label={compact ? undefined : "Data freshness"}
      className={`${compact ? "mt-2" : "my-4"} min-w-0 rounded-card bg-sunken px-4 py-3`}
    >
      {!compact && (
        <h2 className="flex items-center gap-2 text-meta font-semibold text-ink">
          <Clock3
            aria-hidden="true"
            size={14}
            strokeWidth={2}
            className="shrink-0 text-accent"
          />
          Data freshness
        </h2>
      )}
      <dl className="mt-2 flex flex-wrap gap-x-8 gap-y-2">
        {showRebuild && (
          <div>
            <dt className="text-meta text-ink-muted">
              {currentNode?.startsWith("dbt_model:")
                ? "Last dbt rebuild"
                : "Oldest contributing dbt rebuild"}
            </dt>
            <dd>
              {freshness.transformed_at ? (
                <Timestamp value={freshness.transformed_at} />
              ) : (
                "Unavailable"
              )}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-meta text-ink-muted">
            {freshness.complete &&
            freshness.inputs.every((input) => input.loaded_at !== null)
              ? "Oldest input load"
              : "Oldest known input load"}
          </dt>
          <dd>{loaded ? <Timestamp value={loaded} /> : "Unavailable"}</dd>
        </div>
        <div>
          <dt className="text-meta text-ink-muted">
            {freshness.complete && updatesComplete
              ? "Oldest source update"
              : "Oldest known source update"}
          </dt>
          <dd>{updated ? <Timestamp value={updated} /> : "Unavailable"}</dd>
        </div>
      </dl>
      {!freshness.complete && (
        <p className="mt-2 text-meta text-ink-muted">
          {freshness.inputs.length
            ? "Freshness could be traced for only part of the upstream data."
            : "Upstream freshness could not be traced."}
        </p>
      )}
      {freshness.inputs.some((input) => input.frozen) && (
        <p className="mt-2 text-meta text-ink-muted">{FROZEN_NOTE}</p>
      )}
      {!updatesComplete && (
        <p className="mt-2 text-meta text-ink-muted">
          Some inputs report when they were loaded. Their source update time is
          unavailable.
        </p>
      )}
      {upstream.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-meta text-ink-secondary">
            Upstream freshness ({upstream.length})
          </summary>
          <ul className="mt-2 divide-y divide-border rounded border border-border bg-surface">
            {upstream.map((input) => (
              <li
                key={input.node_id}
                className="flex flex-wrap items-baseline gap-x-6 gap-y-1 px-3 py-2"
              >
                <Link
                  to="/catalog/lineage/$node"
                  params={{ node: input.node_id }}
                  className="link min-w-0 wrap-anywhere"
                >
                  {input.label}
                </Link>
                <span className="text-meta text-ink-secondary">
                  {input.frozen && input.loaded_at
                    ? "Frozen, through"
                    : "Loaded"}{" "}
                  {input.loaded_at ? (
                    <Timestamp value={input.loaded_at} />
                  ) : (
                    "Unknown"
                  )}
                </span>
                <span className="text-meta text-ink-secondary">
                  Source updated{" "}
                  {input.source_updated_at ? (
                    <Timestamp value={input.source_updated_at} />
                  ) : (
                    "Unknown"
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
