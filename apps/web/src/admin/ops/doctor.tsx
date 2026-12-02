import { Check, ChevronRight, TriangleAlert } from "lucide-react";
import type { api, MethodResponse } from "../../api/client";
import { sentence } from "../../shell/text";
import { measured, readableRule } from "./format";

type Checks = MethodResponse<typeof api, "get", "/api/v1/ops/doctor">["checks"];
type Check = Checks[number];

const name = (check: Check) => sentence(check.field.replaceAll(".", " "));

const SHA = /^[0-9a-f]{40}$/;
/** A Git SHA as people read it; the JSON keeps all 40 characters. */
const short = (sha: string) => sha.slice(0, 7);

function current(check: Check) {
  if (check.evidence === "no_evidence")
    return check.code === "external_check"
      ? "No external check"
      : "No evidence";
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

/** What to run, or what to do, to make a failing check pass. */
function Fix({ suggestion }: { suggestion: string }) {
  return suggestion.startsWith("mb ") ? (
    <p className="text-ink-secondary">
      To fix, run <code className="break-words">{suggestion}</code>.
    </p>
  ) : (
    <p className="text-ink-secondary">{withCode(suggestion)}</p>
  );
}

/**
 * Failing checks first, each in amber with its current value, its rule and
 * its fix. The passing ones fold into one line naming them, which opens to
 * each check's rule and current value.
 */
export function Doctor({
  checks,
  gitSha,
}: {
  checks: Checks;
  /** The api's own Git SHA, which SHA evidence is compared with. */
  gitSha?: string;
}) {
  const failing = checks.filter((check) => !check.passed);
  const passing = checks.filter((check) => check.passed);
  return (
    <div className="ops-checks">
      {failing.map((check) => (
        <div key={check.field} data-check={check.field} className="ops-fail">
          <TriangleAlert size={16} aria-hidden="true" />
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p>
              <strong>{name(check)}</strong>
              {nothing(check) &&
              check.field !== "transform_freshness" &&
              SHA_RUNS[check.field] === undefined
                ? ": nothing recorded yet."
                : ` fails: ${failure(check, gitSha)}.`}{" "}
              {readableRule(check.rule)}
            </p>
            <Fix suggestion={check.suggestion} />
          </div>
        </div>
      ))}
      {passing.length > 0 && (
        <details className="ops-pass">
          <summary>
            <Check size={15} aria-hidden="true" className="shrink-0" />
            <span className="min-w-0">
              <strong>
                {passing.length} of {checks.length} pass
              </strong>
              <span className="text-ink-muted">
                {" · "}
                {passing.map(name).join(", ")}
              </span>
            </span>
            <ChevronRight
              size={15}
              aria-hidden="true"
              className="ops-pass-chevron shrink-0"
            />
          </summary>
          <ul className="divide-y divide-border">
            {passing.map((check) => (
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
