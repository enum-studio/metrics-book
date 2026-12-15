import type { Pool } from "pg";
import type { OpsCheck, OpsItem } from "./ops-contracts.js";

/** How long a version may go without a job before that is a fault. */
export const GRACE_MS = 5 * 60_000;

/** The doctor checks whose value is the Git SHA of the run they judge. */
const SHA_CHECKS = new Set(["catalog", "deployment", "first_job"]);

export type SetupRun = {
  id: string;
  job: string;
  status: string;
  /** Its runner let go of the run lock, so nobody will ever finish it. */
  abandoned: boolean;
  started_at: Date;
  finished_at: Date | null;
  error: string | null;
  step: string | null;
};
export type SetupRequest = { job: string; requested_at: Date };

/**
 * The runs that set the deployed version up: what its deploy asked for, and
 * every catalog, transform and chain on its Git SHA. Any other job, such as a
 * backup, says nothing about the version.
 *
 * run.error never leaves the database: it can quote a value. Only its leading
 * code or exception name does, such as dbt_build_failed or BuildError.
 */
const RUNS = `select run.id,run.job,run.status,run.started_at,run.finished_at,
  run.status='running' and not exists(select from pg_catalog.pg_locks
    where locktype='advisory' and granted and objsubid=2
      and (classid::int,objid::int)=(hashtext('metrics_book.run'),hashtext(run.id::text))) as abandoned,
  substring(run.error from '^([A-Za-z][A-Za-z0-9_.]{0,79})(?::|$)') as error,
  failed.name as step
from run left join lateral (
  select name from run_step where run_id=run.id and run_step.status='failed'
    and name not like 'source_proof:%'
  order by kind in ('dbt_build','dlt_pipeline'),started_at,id limit 1
) failed on true
where run.git_sha=$1 and run.trigger != 'bench'
  and (run.trigger='deploy' or run.job in ('catalog','transform','chain'))
order by run.started_at desc,run.id desc limit 100`;
/** A chain or transform names no SHA: the worker of the version takes it. */
const REQUESTS = `select job,requested_at from job_request
where taken_at is null and completed_at is null
  and ((trigger='deploy' and args->>'git_sha'=$1) or job in ('transform','chain'))
order by requested_at,id limit 1`;

const builds = (run: SetupRun) => ["transform", "chain"].includes(run.job);

/**
 * Where a newly deployed version stands, or null once it is set up: a passed
 * transform or chain has run on its Git SHA. From then on a failing check is
 * about the version's own work, not its arrival.
 */
export function setupState(
  runs: readonly SetupRun[],
  request: SetupRequest | undefined,
  apiStartedAt: Date,
  now: Date,
): OpsItem["values"] | null {
  if (runs.some((run) => builds(run) && run.status === "passed")) return null;
  const answer = (
    status: string,
    since: Date,
    run?: Partial<Pick<SetupRun, "id" | "job" | "error" | "step">>,
  ) => ({
    status,
    job: run?.job ?? null,
    run_id: run?.id ?? null,
    since: since.toISOString(),
    error: run?.error ?? null,
    step: run?.step ?? null,
  });
  // The newest run of each job decides, so a job tried again leaves its
  // earlier failure behind. A failure wins over another job still running.
  const newest = new Map<string, SetupRun>();
  for (const run of runs)
    if (run.status !== "skipped" && !newest.has(run.job))
      newest.set(run.job, run);
  const latest = [...newest.values()];
  const failed = latest.find((run) => run.status === "failed" || run.abandoned);
  if (failed)
    return answer("failed", failed.finished_at ?? failed.started_at, {
      ...failed,
      error: failed.abandoned ? "runner_stopped" : failed.error,
    });
  // Two can read as running while one waits for the other's build lock.
  const running = latest.findLast((run) => run.status === "running");
  if (running) return answer("running", running.started_at, running);
  const age = (at: Date) => now.getTime() - at.getTime();
  if (request)
    return answer(
      age(request.requested_at) < GRACE_MS ? "queued" : "not_started",
      request.requested_at,
      request,
    );
  const last = runs.find((run) => run.finished_at !== null);
  const quietSince = last?.finished_at ?? apiStartedAt;
  return answer(
    age(quietSince) < GRACE_MS ? "starting" : "not_started",
    quietSince,
  );
}

/**
 * The failing checks that only wait for the version's first jobs. A check
 * that judged a run of this very version found a fault of its own, so it
 * waits only where the setup itself failed, which is the same fault.
 */
export function waitingChecks(
  checks: readonly OpsCheck[],
  transformChecks: ReadonlySet<string>,
  gitSha: string,
  failed: boolean,
) {
  return checks
    .filter(
      (check) =>
        !check.passed &&
        (SHA_CHECKS.has(check.field)
          ? failed || check.value !== gitSha
          : transformChecks.has(check.field) &&
            (failed || ["missing", "stale"].includes(check.evidence))),
    )
    .map((check) => check.field);
}

/**
 * The item that says a new version is still being set up. It changes no
 * check: each one it names still fails in the same report.
 */
export async function versionSetup(
  pool: Pool,
  checks: readonly OpsCheck[],
  transformChecks: ReadonlySet<string>,
  gitSha: string,
  apiStartedAt: Date,
): Promise<OpsItem | null> {
  if (
    !checks.some(
      (check) =>
        !check.passed &&
        (SHA_CHECKS.has(check.field) || transformChecks.has(check.field)),
    )
  )
    return null;
  const runs = (await pool.query<SetupRun>(RUNS, [gitSha])).rows;
  const request = (await pool.query<SetupRequest>(REQUESTS, [gitSha])).rows[0];
  const values = setupState(runs, request, apiStartedAt, new Date());
  if (!values) return null;
  const waiting = waitingChecks(
    checks,
    transformChecks,
    gitSha,
    values.status === "failed",
  );
  return waiting.length === 0
    ? null
    : {
        kind: "version_setup",
        name: gitSha,
        values: { ...values, checks: waiting.join(",") },
      };
}
