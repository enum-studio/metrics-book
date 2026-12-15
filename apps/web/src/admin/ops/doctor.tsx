import { Check, ChevronRight, CircleDashed, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { api, MethodResponse } from "../../api/client";
import { sentence } from "../../shell/text";
import { measured, readableRule } from "./format";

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
  secret_manifest: "Secret names",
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
        return `the last transform of this Git SHA has not finished (${current(check)} ago)`;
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

/** Without a value these found no fault, so their meaning would claim one. */
const UNREAD_SAYS_NOTHING = new Set(["crash_dumps", "containers"]);

type Row = {
  field: string;
  title: string;
  text: ReactNode;
  fix: ReactNode;
};

/** A check whose evidence never arrived, because what it reads is not there. */
const unread = (check: Check) => check.evidence !== "failed" || nothing(check);

/**
 * The checks as a person reads them: one row per cause. Monitoring carries
 * the host collector's report, and the collector carries the containers and
 * crash dumps, so when one is missing its row names what went unchecked
 * instead of each check warning on its own. Only a check with no answer of
 * its own is folded; one that found a fault keeps its row.
 */
function read(checks: Checks, gitSha: string | undefined) {
  const left = new Map(
    checks
      .filter((check) => !check.passed)
      .map((check) => [check.field, check]),
  );
  const problems: Row[] = [];
  const off: Row[] = [];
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
  if (secrets.length > 0)
    off.push({
      field: "secret_rotation",
      title: "Secret rotation",
      text: "This page cannot see when a secret was last changed, so it cannot say which are due.",
      fix: withCode(
        "Run `mb secrets check` in the project: it lists those past their date, where the secrets provider keeps one",
      ),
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
  return { problems, off };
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
  tone: "fail" | "off";
}) {
  if (rows.length === 0) return null;
  const Icon = tone === "fail" ? TriangleAlert : CircleDashed;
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
 * What needs attention first, in amber; then what this server never had set
 * up, in grey; then the passing checks in one line naming them, which opens
 * to each one's rule and value. A check that had nothing to measure is
 * listed there and never counted as passed.
 */
export function Doctor({
  checks,
  gitSha,
}: {
  checks: Checks;
  /** The api's own Git SHA, which SHA evidence is compared with. */
  gitSha?: string;
}) {
  const { problems, off } = read(checks, gitSha);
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
