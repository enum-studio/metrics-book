import { CircleCheck, CircleX, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { readable } from "../../shell/text";
import { executionStatus } from "./execution";
import { momentWords, readerZone } from "./period";
import type { Sources, Syncs } from "./queries";

type Source = Sources["sources"][number];
type Run = NonNullable<Source["recent_runs"]>[number];
type Sync = Syncs["syncs"][number];

const words = new Intl.ListFormat("en-GB", {
  style: "long",
  type: "conjunction",
});

const readerMoment = (value: string) => momentWords(value, readerZone());

/** A run's state as a word with its icon, so colour never carries it alone. */
export function StatusPill({
  status,
  empty = "No loads recorded",
}: {
  status: string | null | undefined;
  empty?: string;
}) {
  if (status === "failed")
    return (
      <span className="pipeline-pill pipeline-pill-worse text-meta">
        <CircleX size={12} strokeWidth={2.25} aria-hidden="true" />
        Failed
      </span>
    );
  if (status === "passed")
    return (
      <span className="pipeline-pill pipeline-pill-better text-meta">
        <CircleCheck size={12} strokeWidth={2.25} aria-hidden="true" />
        Succeeded
      </span>
    );
  if (status === "skipped")
    return (
      <span className="pipeline-pill pipeline-pill-neutral text-meta">
        <TriangleAlert
          size={12}
          strokeWidth={2.25}
          aria-hidden="true"
          className="load-status-warning"
        />
        Skipped
      </span>
    );
  return (
    <span className="pipeline-pill pipeline-pill-neutral text-meta">
      {status ? executionStatus(status) : empty}
    </span>
  );
}

/** The pill a pipeline in Needs attention carries. */
export function FailedPill({ children }: { children: string }) {
  return (
    <span className="pipeline-pill pipeline-pill-worse text-meta">
      <CircleX size={12} strokeWidth={2.25} aria-hidden="true" />
      {children}
    </span>
  );
}

export const loadFailed = (source: Source) =>
  source.execution?.latest_status === "failed";

export const deliveryFailed = (sync: Sync) =>
  sync.execution?.latest_status === "failed";

/** The resource steps of a run that failed, as words. */
export function failedSteps(run: Run): string[] {
  return run.steps
    .filter((step) => step.status === "failed")
    .map((step) => readable(step.resource));
}

/** Why a pipeline needs attention, in one sentence or two. */
export function loadFailure(source: Source): string {
  const run = source.recent_runs?.[0];
  const steps = run?.status === "failed" ? failedSteps(run) : [];
  const failed =
    run?.status === "failed"
      ? `The load at ${readerMoment(run.started_at)} failed${
          steps.length ? ` in ${words.format(steps)}` : ""
        }.`
      : "The latest load failed.";
  const lastGood = source.execution?.last_success_at;
  return `${failed} ${
    lastGood
      ? `The raw tables hold what the load at ${readerMoment(lastGood)} brought.`
      : "No load has succeeded yet."
  }`;
}

/** Why a sync needs attention, and who can fix it. */
export function deliveryFailure(sync: Sync): string {
  const lastGood = sync.execution?.last_success_at;
  return `The latest request failed, so ${
    sync.destination ? readable(sync.destination) : "the destination"
  } did not get this run's rows. ${
    lastGood
      ? `It holds what the delivery at ${readerMoment(lastGood)} sent.`
      : "No delivery has succeeded yet."
  }`;
}

/** One of a page's four numbers: its label, then the value and a note. */
export function Stat({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 content-start gap-1">
      <dt className="text-meta text-ink-muted">{label}</dt>
      <dd className="grid min-w-0 justify-items-start gap-1 wrap-anywhere">
        {children}
      </dd>
    </div>
  );
}

export const count = (value: number, one: string, many = `${one}s`) =>
  `${value.toLocaleString("en-GB")} ${value === 1 ? one : many}`;

/** Whether the newest good load is older than the schedule implies. */
export const behindSchedule = (source: Source) =>
  source.freshness?.state === "late";

/** Why a pipeline is behind, in a sentence. */
export function behindWords(source: Source): string {
  const fresh = source.freshness;
  const expected = fresh?.expected_after;
  const lastGood = fresh?.last_success_at;
  return `${
    expected
      ? `A load was planned for ${readerMoment(expected)}.`
      : "A load was planned."
  } ${
    lastGood
      ? `The raw tables hold what the load at ${readerMoment(lastGood)} brought.`
      : "No load has succeeded yet."
  }`;
}
