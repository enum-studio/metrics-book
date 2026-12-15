import {
  Check,
  ChevronRight,
  CircleDashed,
  Hourglass,
  TriangleAlert,
} from "lucide-react";
import type { ReactNode } from "react";
import type { api, MethodResponse } from "../../api/client";
import { sentence } from "../../shell/text";
import { dateTime, measured, readableRule } from "./format";
import { settingUp, type Setup } from "./setup";

type Checks = MethodResponse<typeof api, "get", "/api/v1/ops/doctor">["checks"];
type Check = Checks[number];

/** Names that read better than the field's own words. */
const NAMES: Record<string, string> = {
  anfra: "Query engine",
  postgres: "App database",
  crash_dumps: "Crash dumps",
  host_inventory: "Host collector",
  "monitoring.external_check_url": "Outside check",
  "monitoring.images": "Server details",
  "monitoring.job_deadlines": "Job deadlines",
  secret_manifest: "Required secrets",
};
const name = (check: Check) =>
  NAMES[check.field] ?? sentence(check.field.replaceAll(".", " "));
/** "containers, crash dumps and job deadlines" */
const list = (checks: Checks) =>
  new Intl.ListFormat("en-GB").format(
    checks.map(
      (check) =>
        // A schedule's last run shows how old it is, though not if it is late.
        name(check).toLowerCase() +
        (check.field.startsWith("schedule.")
          ? ` (last run ended ${current(check)})`
          : ""),
    ),
  );

const DAY_MS = 86_400_000;
const SHA = /^[0-9a-f]{40}$/;
/** A Git SHA as people read it; the JSON keeps all 40 characters. */
const short = (sha: string) => sha.slice(0, 7);

function current(check: Check) {
  if (check.evidence === "no_evidence") return "Nothing to measure";
  const value = measured(check);
  return SHA.test(value) ? short(value) : value;
}

/** Checks whose evidence is the Git SHA a run used, and what that run is. */
const SHA_RUNS: Record<string, string> = {
  catalog: "catalog sync",
  deployment: "deploy",
  first_job: "first job",
};

/** Nothing measured at all, as opposed to a check that has no evidence to give. */
const nothing = (check: Check) =>
  check.evidence !== "no_evidence" &&
  (!("value" in check) || check.value === null);

/**
 * Why a failing check fails, in words. Transform freshness counts only runs
 * of the current Git SHA, so a recent age can still fail: that run failed,
 * has not finished or recorded no build, and its evidence says which.
 */
function failure(check: Check, gitSha: string | undefined) {
  const run = SHA_RUNS[check.field];
  if (run !== undefined) {
    const here = gitSha === undefined ? "" : ` (${short(gitSha)})`;
    const value = "value" in check ? check.value : null;
    if (typeof value !== "string" || !SHA.test(value))
      return `no ${run} for this Git SHA${here} yet`;
    if (gitSha !== undefined && value !== gitSha)
      return `the last ${run} ran an older Git SHA (${short(value)}), not this one${here}`;
    return `the ${run} for this Git SHA (${short(value)}) did not pass`;
  }
  if (check.field === "transform_freshness")
    switch (check.evidence) {
      case "failed":
        return "the last transform of this Git SHA failed";
      case "missing":
        return nothing(check)
          ? "no transform of this Git SHA yet"
          : "the last transform of this Git SHA recorded no build";
      case "stale":
        // Past its limit a passed run reads as stale too, only older.
        return "value" in check && Number(check.value) > DAY_MS
          ? `the last load was ${current(check)} ago`
          : `the last transform of this Git SHA has not finished (${current(check)} ago)`;
    }
  return current(check);
}

/**
 * What a failing check means for the people who run the server, where the
 * check's own rule says too little. A check not listed here says its rule.
 */
const MEANING: Record<string, (check: Check) => string> = {
  restore_test: (check) =>
    check.evidence === "missing"
      ? "No backup has been restored as a test yet, so nothing proves that the backups work. The stack tries one by itself on the 1st of each month."
      : check.evidence === "stale"
        ? `The last restore test was on ${current(check)}. Newer backups are not proven to work.`
        : `The last restore test, on ${current(check)}, failed. The backups may not work.`,
  backup: (check) =>
    check.evidence === "missing"
      ? "No backup has been made yet. If this server is lost, people, access and settings are lost with it. The stack makes one every night."
      : check.evidence === "stale"
        ? `The last backup was on ${current(check)}. Changes since then are not in any backup.`
        : `The last backup, on ${current(check)}, failed.`,
  crash_dumps: () =>
    "When a program crashes here, the server hands its memory to another program. That memory can hold passwords.",
  containers: (check) => `Not running or not healthy: ${current(check)}.`,
  queue: (check) =>
    `Requested jobs that have waited more than 10 minutes: ${current(check)}. The jobs worker may be busy or stopped.`,
  anfra: () =>
    "The query engine does not answer, so pages cannot load numbers.",
  postgres: () =>
    "The app database does not answer, so sign-in and most pages fail.",
};

const lastScheduled = (check: Check) =>
  nothing(check)
    ? "It has never run on its schedule."
    : `Its last scheduled run ended on ${current(check)}. Either that run failed, or the next one is late.`;

/** How many secrets a check counted, in words; nothing where it counted none. */
function secretCount(check: Check) {
  const count = "value" in check ? Number(check.value ?? 0) : 0;
  if (count === 0) return "";
  const one = count === 1;
  return check.field === "secret_manifest"
    ? `${String(count)} required ${one ? "secret is" : "secrets are"} not set.`
    : `${String(count)} ${one ? "secret is" : "secrets are"} due for rotation within 14 days, or past the date.`;
}

/** Without a value these found no fault, so their meaning would claim one. */
const UNREAD_SAYS_NOTHING = new Set(["crash_dumps", "containers"]);

type Row = {
  field: string;
  title: string;
  text: ReactNode;
  fix: ReactNode;
};

const JOBS: Record<string, string> = {
  catalog: "catalog job",
  noop: "first deploy job",
};
/** The other waiting checks are time budgets of the same jobs. */
function waitingNames(waiting: Checks) {
  const named = waiting.filter(
    (check) => check.field in SHA_RUNS || check.field === "transform_freshness",
  );
  const budgets = waiting.length - named.length;
  return new Intl.ListFormat("en-GB").format([
    ...named.map((check) => name(check).toLowerCase()),
    ...(budgets > 0
      ? [budgets === 1 ? "1 time budget" : `${String(budgets)} time budgets`]
      : []),
  ]);
}
/**
 * One row for every check that only waits for a new version's first jobs:
 * calm while they are on their way, and a warning once one fails or none
 * starts.
 */
function versionRow(setup: Setup, waiting: Checks): Row {
  const job = setup.job === null ? "first job" : (JOBS[setup.job] ?? setup.job);
  const since = dateTime(setup.since);
  const also = ` Waiting for it: ${waitingNames(waiting)}.`;
  const lost = setup.error === "runner_stopped";
  const row = { field: "version", title: "A new version is being set up" };
  const calm = `Nothing to do.${also}`;
  switch (setup.status) {
    case "running":
      return {
        ...row,
        text: `The ${job} has been under way since ${since}.`,
        fix: calm,
      };
    case "overdue":
      return {
        field: "version",
        title: "The new version is taking long to set up",
        text: `The ${job} has been under way since ${since} and has not ended.${also}`,
        fix: withCode(
          "On the server, the jobs container's `docker logs` say what it is doing",
        ),
      };
    case "queued":
      return {
        ...row,
        text: `The ${job} has been queued since ${since}.`,
        fix: calm,
      };
    case "starting":
      return {
        ...row,
        text: `Its next job should start within 5 minutes of ${since}.`,
        fix: calm,
      };
    case "not_started":
      return {
        field: "version",
        title: "The new version is not set up",
        text: `${
          setup.job === null
            ? `No catalog job or chain has started for it since ${since}.`
            : `The ${job} has been queued since ${since} and has not started.`
        }${also}`,
        fix: withCode(
          setup.job === null
            ? "Start a chain, or wait for the next scheduled one. If none starts, the jobs container's `docker logs` say why"
            : "Another job may be running. On the server, the jobs container's `docker logs` say why",
        ),
      };
    case "failed":
      return {
        field: "version",
        title: "Setting up the new version failed",
        text: (
          <>
            {lost
              ? `The ${job} that started on ${since} stopped before it ended: its runner is gone`
              : `The ${job} failed on ${since}`}
            {setup.step !== null && (
              <>
                , in <code className="break-words">{setup.step}</code>
              </>
            )}
            {setup.error !== null && !lost && (
              <>
                , with <code className="break-words">{setup.error}</code>
              </>
            )}
            .{also}
          </>
        ),
        fix: withCode(
          "On the server, the jobs container's `docker logs` hold the full error",
        ),
      };
  }
}

/** A check whose evidence never arrived, because what it reads is not there. */
const unread = (check: Check) => check.evidence !== "failed" || nothing(check);

/**
 * The checks as a person reads them: one row per cause. Monitoring carries
 * the host collector's report, and the collector carries the containers and
 * crash dumps, so when one is missing its row names what went unchecked
 * instead of each check warning on its own. Only a check with no answer of
 * its own is folded; one that found a fault keeps its row.
 */
function read(
  checks: Checks,
  gitSha: string | undefined,
  setup: Setup | undefined,
) {
  const left = new Map(
    checks
      .filter((check) => !check.passed)
      .map((check) => [check.field, check]),
  );
  const problems: Row[] = [];
  const off: Row[] = [];
  const busy: Row[] = [];
  const take = (wanted: (check: Check) => boolean) => {
    const taken = [...left.values()].filter(wanted);
    for (const check of taken) left.delete(check.field);
    return taken;
  };
  const guide = (
    <a className="underline" href="/docs/deploy/vm/#monitoring-on-the-host">
      How to turn it on
    </a>
  );
  if (setup) {
    const waiting = take((check) => setup.checks.has(check.field));
    if (waiting.length > 0)
      (settingUp(setup) ? busy : problems).push(versionRow(setup, waiting));
  }
  const monitoring = left.get("monitoring.images");
  const collector = left.get("host_inventory");
  if (monitoring) {
    const unchecked = take(
      (check) =>
        ["monitoring.images", "monitoring.job_deadlines"].includes(
          check.field,
        ) ||
        (["host_inventory", "containers", "crash_dumps"].includes(
          check.field,
        ) &&
          unread(check)) ||
        (check.field.startsWith("schedule.") && check.evidence === "missing"),
    );
    const also = list(
      unchecked.filter((check) => check.field !== "monitoring.images"),
    );
    if (monitoring.evidence === "missing")
      off.push({
        field: "monitoring",
        title: "Monitoring",
        text: `Nobody is told when the server fills up or a job stops. Not checked without it: ${also}.`,
        fix: guide,
      });
    else
      problems.push({
        field: "monitoring",
        title: "Monitoring",
        text: `Monitoring does not answer, so no alert is sent. Not checked until it does: ${also}.`,
        fix: withCode(monitoring.suggestion),
      });
  } else if (collector) {
    const unchecked = take(
      (check) =>
        check.field === "host_inventory" ||
        (["containers", "crash_dumps"].includes(check.field) && unread(check)),
    );
    const also = list(
      unchecked.filter((check) => check.field !== "host_inventory"),
    );
    const without = also === "" ? "" : ` Not checked without it: ${also}.`;
    // Monitoring answers, so a silent collector may have stopped: never grey.
    problems.push({
      field: "host_inventory",
      title: "Host collector",
      text: `${
        collector.evidence === "missing"
          ? "The small program that reports on the server itself sends nothing. It was never installed, or it stopped."
          : collector.evidence === "stale"
            ? "The small program that reports on the server itself has stopped reporting."
            : "The small program that reports on the server itself could not read everything."
      }${without}`,
      fix: withCode(collector.suggestion),
    });
  }
  const secrets = take((check) =>
    ["secret_rotation", "secret_manifest"].includes(check.field),
  );
  const [report] = secrets;
  if (report)
    off.push({
      field: "secret_rotation",
      title: "Secrets",
      text: [
        ...secrets.map(secretCount),
        report.evidence === "missing"
          ? "A container has not reported on its secrets yet, so nothing says which are missing or due."
          : report.evidence === "stale"
            ? "A container's last report is over 3 hours old or from another version, so the counts may have changed."
            : "",
      ]
        .filter(Boolean)
        .join(" "),
      fix:
        report.evidence === "measured"
          ? "Whoever runs the server sets and replaces them in the secrets provider."
          : withCode(report.suggestion),
    });
  const outside = checks.find(
    (check) =>
      check.code === "external_check" && check.evidence === "no_evidence",
  );
  if (outside)
    off.push({
      field: outside.field,
      title: name(outside),
      text: "If the whole server goes down, nothing on it can say so.",
      fix: withCode(outside.suggestion),
    });
  for (const check of left.values()) {
    const meaning =
      UNREAD_SAYS_NOTHING.has(check.field) && nothing(check)
        ? undefined
        : check.field.startsWith("schedule.")
          ? lastScheduled
          : MEANING[check.field];
    problems.push({
      field: check.field,
      title: name(check),
      text: meaning
        ? meaning(check)
        : `${
            nothing(check) &&
            check.field !== "transform_freshness" &&
            SHA_RUNS[check.field] === undefined
              ? "Nothing recorded yet."
              : `${capital(failure(check, gitSha))}.`
          } ${readableRule(check.rule)}`,
      fix: withCode(
        check.suggestion.startsWith("mb ")
          ? `Run \`${check.suggestion}\``
          : check.suggestion,
      ),
    });
  }
  return { problems, busy, off };
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Text with `command` spans as code, ending in a full stop. */
function withCode(text: string) {
  const sentence = /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
  return sentence.split("`").map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="break-words">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

function Rows({
  title,
  rows,
  tone,
}: {
  title: string;
  rows: Row[];
  tone: "fail" | "busy" | "off";
}) {
  if (rows.length === 0) return null;
  const Icon = { fail: TriangleAlert, busy: Hourglass, off: CircleDashed }[
    tone
  ];
  return (
    <section aria-label={title}>
      <h3 className="ops-group">
        {title} <span className="text-ink-muted">{rows.length}</span>
      </h3>
      {rows.map((row) => (
        <div
          key={row.field}
          data-check={row.field}
          className={`ops-row ops-${tone}`}
        >
          <Icon size={16} aria-hidden="true" />
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p>
              <strong>{row.title}</strong>
            </p>
            <p>{row.text}</p>
            <p className="text-ink-secondary">{row.fix}</p>
          </div>
        </div>
      ))}
    </section>
  );
}

/**
 * What needs attention first, in amber; then a new version still being set
 * up and what this server never had set up, in grey; then the passing checks
 * in one line naming them, which opens to each one's rule and value. A check
 * that had nothing to measure is listed there and never counted as passed.
 */
export function Doctor({
  checks,
  gitSha,
  setup,
}: {
  checks: Checks;
  /** The api's own Git SHA, which SHA evidence is compared with. */
  gitSha?: string;
  /** Where a newly deployed version stands, until it is set up. */
  setup?: Setup;
}) {
  const { problems, busy, off } = read(checks, gitSha, setup);
  const measuredPass = checks.filter(
    (check) => check.passed && check.evidence !== "no_evidence",
  );
  const quiet = checks.filter(
    (check) =>
      check.passed &&
      check.evidence === "no_evidence" &&
      check.code !== "external_check",
  );
  const folded = [...measuredPass, ...quiet];
  return (
    <div className="ops-checks">
      <Rows title="Needs attention" rows={problems} tone="fail" />
      <Rows title="In progress" rows={busy} tone="busy" />
      <Rows title="Not set up" rows={off} tone="off" />
      {folded.length > 0 && (
        <details className="ops-pass">
          <summary>
            <Check size={15} aria-hidden="true" className="shrink-0" />
            <span className="min-w-0">
              <strong>
                {measuredPass.length} of {checks.length} checks pass
              </strong>
              <span className="text-ink-muted">
                {measuredPass.length > 0 &&
                  ` · ${measuredPass.map(name).join(", ")}`}
                {quiet.length > 0 &&
                  ` · Nothing to measure yet: ${quiet.map(name).join(", ")}`}
              </span>
            </span>
            <ChevronRight
              size={15}
              aria-hidden="true"
              className="ops-pass-chevron shrink-0"
            />
          </summary>
          <ul className="divide-y divide-border">
            {folded.map((check) => (
              <li
                key={check.field}
                data-check={check.field}
                className="flex justify-between gap-4 py-2"
              >
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <p>{name(check)}</p>
                  <p className="text-meta text-ink-muted">
                    {readableRule(check.rule)}
                  </p>
                </div>
                <span
                  className={`shrink-0 text-right look-numbers tabular-nums ${check.evidence === "no_evidence" ? "text-ink-muted" : "text-ink-secondary"}`}
                >
                  {current(check)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
