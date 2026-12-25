import type { Pool } from "pg";
import { RUNNER_GONE } from "./models-state.js";
import type { OpsCheck, OpsItem } from "./ops-contracts.js";

/** How long a version may go without a job before that is a fault. */
export const GRACE_MS = 5 * 60_000;
/** How long one of its jobs may run before somebody should look at it. */
export const LONG_MS = 6 * 60 * 60_000;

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
 * The newest run of each job that sets the deployed version up: what its
 * deploy asked for, and the catalog, transform and chain on its Git SHA. Any
 * other job, such as a backup, says nothing about the version, and a skipped
 * run did nothing for it.
 *
 * run.error never leaves the database: it can quote a value. Only its leading
 * code or exception name does, such as PublishError, and the one fixed
 * sentence records.py writes for a run whose runner is gone.
 *
 * A raw lake's weekly copy that failed did not fail its run (raw_lake.py), nor did
 * the tables of an app's feeds: a step named after the app says the run went on.
 */
const RUNS = `select id,job,status,started_at,finished_at,
  ${RUNNER_GONE} as abandoned,
  case when error='the runner stopped mid-run' then 'runner_stopped'
    else substring(error from '^([A-Za-z][A-Za-z0-9_.]{0,79})(?::|$)') end as error,
  case when status='failed' then (
    select name from run_step where run_id=r.id and run_step.status='failed'
      and name not like 'source_proof:%' and name <> 'lake_raw_copy'
      and not (split_part(name,'.',1)='feed_tables' and exists (select from run_step went
        where went.run_id=r.id and went.kind='ops' and starts_with(went.name,'feed_tables.')))
    order by kind in ('dbt_build','dlt_pipeline'),started_at,id limit 1
  ) end as step
from (
  select distinct on (job) id,job,status,started_at,finished_at,error from run
  where git_sha=$1 and trigger != 'bench' and status != 'skipped'
    and (trigger='deploy' or job in ('catalog','transform','chain'))
  order by job,started_at desc,id desc
) r order by started_at desc,id desc`;
/** A chain or transform names no SHA: the worker of the version takes it. */
const REQUESTS = `select job,requested_at from job_request
where taken_at is null and completed_at is null
  and ((trigger='deploy' and args->>'git_sha'=$1) or job in ('transform','chain'))
order by requested_at,id limit 1`;
/**
 * A version is set up once a transform or chain has passed on its Git SHA.
 * From then on a failing check is about its work, not its arrival.
 */
const BUILT = `select exists(select from run where git_sha=$1 and trigger != 'bench'
  and job in ('transform','chain') and status='passed') as built`;

/**
 * Where a version that is not set up yet stands, from the newest run of each
 * job, newest first. A job tried again leaves its earlier failure behind, and
 * a failure wins over another job still running.
 */
export function setupState(
  runs: readonly SetupRun[],
  request: SetupRequest | undefined,
  apiStartedAt: Date,
  now: Date,
): OpsItem["values"] {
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
  const age = (at: Date) => now.getTime() - at.getTime();
  const failed = runs.find((run) => run.status === "failed" || run.abandoned);
  if (failed) {
    const error = failed.abandoned ? "runner_stopped" : failed.error;
    // When a lost runner stopped is not known, only when its run started.
    const since =
      error === "runner_stopped" ? failed.started_at : failed.finished_at;
    return answer("failed", since ?? failed.started_at, { ...failed, error });
  }
  // Two can read as running while one waits for the other's build lock.
  const running = runs.findLast((run) => run.status === "running");
  if (running)
    return answer(
      age(running.started_at) < LONG_MS ? "running" : "overdue",
      running.started_at,
      running,
    );
  if (request)
    return answer(
      age(request.requested_at) < GRACE_MS ? "queued" : "not_started",
      request.requested_at,
      request,
    );
  const quietSince = new Date(
    Math.max(
      ...runs.map((run) => (run.finished_at ?? run.started_at).getTime()),
      runs.length === 0 ? apiStartedAt.getTime() : 0,
    ),
  );
  return answer(
    age(quietSince) < GRACE_MS ? "starting" : "not_started",
    quietSince,
  );
}

/**
 * Reads where the version stands, or null once it is set up. Read it before
 * the checks it explains: a job that ends in between then leaves an
 * explanation too many, which the next read drops, never a fault unexplained.
 */
export async function readSetup(
  pool: Pool,
  gitSha: string,
  apiStartedAt: Date,
): Promise<OpsItem["values"] | null> {
  const built = await pool.query<{ built: boolean }>(BUILT, [gitSha]);
  if (built.rows[0]?.built) return null;
  const read = async () => (await pool.query<SetupRun>(RUNS, [gitSha])).rows;
  let runs = await read();
  // A run that ends as it is read has let go of its lock and still says
  // running. Read again, it says how it ended.
  if (runs.some((run) => run.abandoned)) runs = await read();
  const request = (await pool.query<SetupRequest>(REQUESTS, [gitSha])).rows[0];
  return setupState(runs, request, apiStartedAt, new Date());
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
export function setupItem(
  setup: OpsItem["values"] | null,
  checks: readonly OpsCheck[],
  transformChecks: ReadonlySet<string>,
  gitSha: string,
): OpsItem | null {
  if (!setup) return null;
  const waiting = waitingChecks(
    checks,
    transformChecks,
    gitSha,
    setup.status === "failed",
  );
  return waiting.length === 0
    ? null
    : {
        kind: "version_setup",
        name: gitSha,
        values: { ...setup, checks: waiting.join(",") },
      };
}
