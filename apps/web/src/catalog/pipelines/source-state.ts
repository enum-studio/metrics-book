import type { Sources } from "./queries";
import { clockIn, dateIn, momentWords, shiftDate, stampIn } from "./period";
import { failedSteps, listed } from "./status";

type Source = Sources["sources"][number];

const DAY = 86_400_000;

/** A moment as short as its distance allows: "11:02", "yesterday 23:02", "Thu 17 Dec, 23:02". */
export function whenWords(
  value: string | number,
  now: number,
  zone: string,
): string {
  const at = new Date(value).getTime();
  const date = dateIn(at, zone);
  const today = dateIn(now, zone);
  if (date === today) return clockIn(at, zone);
  if (date === shiftDate(today, -1)) return `yesterday ${clockIn(at, zone)}`;
  if (date === shiftDate(today, 1)) return `tomorrow ${clockIn(at, zone)}`;
  return Math.abs(now - at) < 300 * DAY
    ? stampIn(at, zone)
    : momentWords(new Date(at).toISOString(), zone);
}

export type SourceState = {
  /** Only `bad` asks the reader to act. */
  tone: "bad" | "good" | "idle";
  words: string;
  note: string | null;
  /** The moment `words` names, to say how long ago it was. */
  at: string | null;
};

/** Whether the newest load failed, on whichever revision it ran. */
export const latestFailed = (source: Source) =>
  source.freshness
    ? source.freshness.state === "failed"
    : source.execution?.latest_status === "failed";

/** Where a source stands now, whatever period the page looks at. */
export function sourceState(
  source: Source,
  now: number,
  zone: string,
): SourceState {
  const at = (value: string) => whenWords(value, now, zone);
  if (!source.history_visible)
    return {
      tone: "idle",
      words: "Not shown",
      note: "Your access leaves out load history",
      at: null,
    };
  const good =
    source.freshness?.last_success_at ??
    source.execution?.last_success_at ??
    null;
  const latest = source.recent_runs?.[0];
  const status = source.execution?.latest_status;
  if (latestFailed(source)) {
    const steps = latest?.status === "failed" ? failedSteps(latest) : [];
    const where = steps.length
      ? `In ${steps.length > 2 ? `${String(steps.length)} resources` : listed(steps)}. `
      : "";
    return {
      tone: "bad",
      words:
        latest?.status === "failed"
          ? `Failed ${at(latest.started_at)}`
          : "Failed",
      note: `${where}${good ? `Holds data from ${at(good)}` : "No load has succeeded"}`,
      at: latest?.status === "failed" ? latest.started_at : null,
    };
  }
  if (source.freshness?.state === "late")
    return {
      tone: "bad",
      words: good ? `No load since ${at(good)}` : "No load yet",
      note: source.freshness.expected_after
        ? `Planned for ${at(source.freshness.expected_after)}`
        : null,
      at: good,
    };
  if (!good)
    return {
      tone: status === "passed" ? "good" : "idle",
      words:
        status === "passed"
          ? "Loaded"
          : status === "running"
            ? "Loading now"
            : "No load yet",
      note: null,
      at: null,
    };
  return {
    tone: "good",
    words: at(good).replace(/^./u, (first) => first.toUpperCase()),
    note: status === "running" ? "Loading now" : null,
    at: good,
  };
}

/** Whether a source has ever loaded or tried to, so a planned time without a load means something. */
export const everRan = (source: Source) =>
  Boolean(
    source.activity?.run_count ||
    source.freshness?.last_success_at ||
    latestFailed(source) ||
    source.execution?.latest_status ||
    source.recent_runs?.[0],
  );
