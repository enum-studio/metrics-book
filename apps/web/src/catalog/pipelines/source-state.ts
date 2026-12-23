import type { Sources } from "./queries";
import {
  clockIn,
  dateIn,
  dayWords,
  momentWords,
  shiftDate,
  stampIn,
} from "./period";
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

type Kind =
  | "hidden"
  | "failed"
  | "late"
  | "loading"
  | "never"
  | "unscheduled"
  | "fresh"
  | "copy"
  | "quiet";
export type SourceState = {
  kind: Kind;
  /** Only `bad` asks the reader to act. */
  tone: "bad" | "good" | "idle";
  words: string;
  note: string | null;
  /** The moment `words` names, to say how long ago it was. */
  at: string | null;
};

/** The api judges; an answer without its judgement says only what loaded. */
const kindOf = (source: Source): Kind =>
  !source.history_visible
    ? source.one_time_copy
      ? "copy"
      : "hidden"
    : (source.freshness?.state ??
      (source.execution?.latest_status === "failed"
        ? "failed"
        : source.execution?.last_success_at
          ? "unscheduled"
          : "never"));

/** The newest good load, null when none or not for this reader. A load that
 * passes without a row, and one of a copy, is no news of the data. */
export const lastGood = (source: Source) =>
  source.history_visible && !["never", "copy"].includes(kindOf(source))
    ? (source.freshness?.last_success_at ??
      source.execution?.last_success_at ??
      null)
    : null;

/** Where a source stands now, whatever period the page looks at. */
export function sourceState(
  source: Source,
  now: number,
  zone: string,
): SourceState {
  const at = (value: string) => whenWords(value, now, zone);
  const capital = (text: string) =>
    text.replace(/^./u, (first) => first.toUpperCase());
  const kind = kindOf(source);
  const good = lastGood(source);
  const holds = good ? `Holds data from ${at(good)}` : "No load has succeeded";
  const loading = source.freshness?.loading_since;
  const latest = source.recent_runs?.[0];
  switch (kind) {
    case "hidden":
      return {
        kind,
        tone: "idle",
        words: "Not shown",
        note: "Your access leaves out load history",
        at: null,
      };
    case "failed": {
      const failedRun = source.freshness?.failed_run_id;
      const run =
        latest?.status === "failed" &&
        (!failedRun || failedRun === latest.run_id)
          ? latest
          : null;
      const failedAt = source.freshness?.failed_at ?? run?.started_at ?? null;
      const steps = run ? failedSteps(run) : [];
      const where = steps.length
        ? `In ${steps.length > 2 ? `${String(steps.length)} resources` : listed(steps)}. `
        : "";
      return {
        kind,
        tone: "bad",
        words: failedAt ? `Failed ${at(failedAt)}` : "Failed",
        note: loading ? `Loading again. ${holds}` : `${where}${holds}`,
        at: failedAt,
      };
    }
    case "late":
      return {
        kind,
        tone: "bad",
        words: good ? `No load since ${at(good)}` : "Not loaded yet",
        note: source.freshness?.expected_after
          ? `Planned for ${at(source.freshness.expected_after)}`
          : null,
        at: good,
      };
    case "loading":
      return {
        kind,
        tone: "idle",
        words: "Loading now",
        note: good ? holds : null,
        at: loading ?? null,
      };
    case "never":
      return {
        kind,
        tone: "idle",
        words: "Not loaded yet",
        note: null,
        at: null,
      };
    case "copy": {
      const day = source.one_time_copy?.copied_on;
      return {
        kind,
        tone: "idle",
        words: `One-time copy${day ? `, ${dayWords(day, "UTC")}` : ""}`,
        note: null,
        at: null,
      };
    }
    case "quiet": {
      const since = source.freshness?.no_new_rows_since ?? null;
      return {
        kind,
        tone: "idle",
        words: since
          ? `No new rows since ${dayWords(since, zone)}`
          : "No new rows",
        note: loading ? "Loading now" : null,
        at: since,
      };
    }
    default:
      return {
        kind,
        // Nothing says when an unscheduled source should load, so it is not judged.
        tone: kind === "fresh" ? "good" : "idle",
        words: good ? capital(at(good)) : "Loaded",
        note: loading ? "Loading now" : null,
        at: good,
      };
  }
}

export type Verdict = {
  tone: SourceState["tone"];
  words: string | null;
  /** What the words are about, for the line below to add when it was. */
  names?: "run" | "load";
};

const BROKE = {
  transform: "The latest run failed before the models were built",
  publish: "The latest run failed before the reports were published",
};

/**
 * Whether the data can be trusted now, worst first. It says all is well only
 * when every source on the page is known to be on time and the reports show
 * what was loaded. A source the reader may not follow is left out of it, and
 * one that never loaded, or is a copy, is neither late nor on time.
 */
export function verdict(
  data: Sources,
  now: number,
  zone: string,
  name: (source: Source) => string,
): Verdict {
  const stands = data.sources
    .map((source) => ({ source, kind: sourceState(source, now, zone).kind }))
    .filter(({ kind }) => kind !== "hidden");
  const of = (...kinds: Kind[]) =>
    stands.filter(({ kind }) => kinds.includes(kind));
  const sources = (number: number) =>
    `${String(number)} ${number === 1 ? "source" : "sources"}`;
  /** "Orders needs attention", "2 of 3 sources need attention". */
  const say = (found: typeof stands, one: string, more: string) => {
    const [first] = found;
    return first && found.length === 1
      ? `${name(first.source)} ${one}`
      : `${String(found.length)} of ${sources(stands.length)} ${more}`;
  };
  if (!stands.length) return { tone: "idle", words: null };
  const bad = of("failed", "late");
  if (bad.length)
    return {
      tone: "bad",
      words: say(bad, "needs attention", "need attention"),
    };
  const { models } = data;
  if (models?.state === "failed")
    return {
      tone: "bad",
      words: BROKE[models.broke_at ?? "transform"],
      names: "run",
    };
  const loading = of("loading");
  if (loading.length)
    return {
      tone: "idle",
      words: say(loading, "is loading now", "are loading now"),
    };
  const never = of("never");
  if (never.length === stands.length)
    return { tone: "idle", words: "Nothing has loaded yet" };
  if (models?.state === "waiting")
    return { tone: "idle", words: "Some reports still show an earlier build" };
  const fresh = of("fresh");
  // Unless the models are known to be built and published, only the loads are fine.
  const told = models?.state === "current";
  if (fresh.length === data.sources.length && !data.truncated)
    return {
      tone: "good",
      words: told ? "All sources are up to date" : "All sources loaded on time",
    };
  if (fresh.length)
    return {
      tone: "good",
      words: `${sources(fresh.length)} ${told ? `${fresh.length === 1 ? "is" : "are"} up to date` : "loaded on time"}`,
    };
  const newest = newestLoad(data.sources);
  return {
    tone: "idle",
    words: newest ? `Last load ${whenWords(newest, now, zone)}` : null,
    names: "load",
  };
}

export const newestLoad = (sources: readonly Source[]) =>
  sources
    .flatMap((source) => lastGood(source) ?? [])
    .sort((left, right) => Date.parse(left) - Date.parse(right))
    .at(-1);
