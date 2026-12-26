import type { Queryable } from "./freshness.js";

/*
 * Whether the reports show the newest build of the models.
 *
 * An attempt is a chain or a transform that ended. It starts from what the
 * reports serve, and only its own publish changes that: what it built and did
 * not publish is lost to the next run, and a transform never publishes. An
 * attempt is complete when it published every model, not a selection.
 *
 * The rule: the reports show the newest build of every model when each attempt
 * after the newest complete one was published, and no rollback came after it.
 *
 * - `current`: that holds.
 * - `failed`: it does not, and the newest attempt is one that failed unpublished.
 * - `waiting`: it does not, and something else ran since: a rollback, a transform,
 *   or a selection that was published and may not be what the failed run missed.
 */

/** The newest runs read for the state of the models. */
const RUNS_READ = 50;

/** Whether a run `r` still says `running` while no session holds its lock. */
export const RUNNER_GONE = `(r.status='running' and not exists (
  select 1 from pg_locks l
   where l.locktype='advisory' and l.granted and l.objsubid=2
     and l.database=(select oid from pg_database where datname=current_database())
     and l.classid::bigint=(hashtext('metrics_book.run')::bigint & 4294967295)
     and l.objid::bigint=(hashtext(r.id::text)::bigint & 4294967295)))`;

/**
 * Whether an untaken `job_request` is a deploy's catalog that waits for the chain
 * of its own version (the runner's records.py). That chain writes the catalog too,
 * so the request is no sign of a queue that stands still, however long it takes.
 */
export const WAITS_FOR_ITS_CHAIN = `(job_request.job='catalog' and job_request.trigger='deploy'
  and job_request.requested_by='worker' and exists (select from run r where r.job='chain'
    and r.trigger<>'bench' and r.git_sha=job_request.args->>'git_sha'
    and r.status='running' and not ${RUNNER_GONE}))`;

/**
 * A run's status, `failed` for one whose runner is gone. The runner holds an
 * advisory lock on its run's id for as long as it lives (the runner's
 * records.py), while the row says `running` until the next run starts. The
 * locks are read as they are now and the row as the reading transaction first
 * saw it, so a run that ends in between reads as failed until the next read.
 */
export const RUN_STATUS = `(case when ${RUNNER_GONE} then 'failed' else r.status end)`;

export type Stage = {
  stage: "transform" | "publish";
  status: string;
  started_at: string;
  duration_ms: number;
};
export type Stages = {
  stages: Stage[];
  /** Only a selection of the models was built. */
  partial: boolean;
};

/**
 * The transform and publish stages the runs recorded, by run. Steps before and
 * after the build (`dbt select`, `lake_prepare`, `lake_maintain`) share its kind
 * and add their time, but only the `dbt build` step itself says that the models
 * were built: once it passed they are, whatever fails after it.
 */
export async function readStages(
  db: Queryable,
  runs: string[],
): Promise<Map<string, Stages>> {
  const found = new Map<string, Stages>();
  if (!runs.length) return found;
  const { rows } = await db.query<{
    run_id: string;
    kind: "dbt_build" | "publish";
    name: string;
    status: string;
    started_at: Date;
    wall_ms: number;
    selected: boolean;
  }>(
    // A publish run also records `reconcile_publish`, about an earlier run.
    `select run_id, kind, name, status, started_at, wall_ms, detail ? 'selection' as selected
       from run_step
      where run_id=any($1::uuid[])
        and (kind='dbt_build' or (kind='publish' and name='publish')) order by id`,
    [runs],
  );
  // Whether each run built its models; none for one that ended before it knew.
  const built = new Map<string, boolean>();
  for (const { run_id, kind, name, status } of rows) {
    if (kind !== "dbt_build") continue;
    if (name === "dbt build" && status !== "failed") built.set(run_id, true);
    else if (status === "failed" && !built.has(run_id))
      built.set(run_id, false);
  }
  for (const step of rows) {
    if (step.kind === "dbt_build" && !built.has(step.run_id)) continue;
    const entry = found.get(step.run_id) ?? { stages: [], partial: false };
    found.set(step.run_id, entry);
    const stage = step.kind === "dbt_build" ? "transform" : "publish";
    if (stage === "transform" && step.selected) entry.partial = true;
    const status =
      stage === "publish"
        ? step.status
        : built.get(step.run_id)
          ? "passed"
          : "failed";
    const same = entry.stages.find((item) => item.stage === stage);
    if (same) {
      same.duration_ms += step.wall_ms;
      if (status === "failed") same.status = status;
    } else
      entry.stages.push({
        stage,
        status,
        started_at: step.started_at.toISOString(),
        duration_ms: step.wall_ms,
      });
  }
  return found;
}

export type ModelRun = Stages & {
  run_id: string;
  job: string;
  status: string;
  started_at: string;
};

const passed = (run: ModelRun, stage: Stage["stage"]) =>
  run.stages.some(
    (entry) => entry.stage === stage && entry.status === "passed",
  );

/** A chain passes only after it has published. */
const published = (run: ModelRun) =>
  passed(run, "publish") || (run.job === "chain" && run.status === "passed");

/**
 * How far a failed run got with the models. `transform` is a run that ended
 * before they were built: the build failed, the run was killed during it, which
 * leaves no `dbt build` step and so no transform stage, or it never got past its
 * loads. `publish` is one that ended after they were built and before the reports
 * showed them. No pipeline is named: the reader may not be allowed to see that one.
 */
export function brokeAt(
  run: ModelRun,
): "transform" | "publish" | "finish" | null {
  if (run.status !== "failed" || !["chain", "transform"].includes(run.job))
    return null;
  if (published(run)) return "finish";
  return passed(run, "transform") ? "publish" : "transform";
}

export type ModelsState = {
  state: "current" | "failed" | "waiting";
  broke_at: "transform" | "publish" | null;
  run_id: string | null;
  started_at: string | null;
};

const CURRENT: ModelsState = {
  state: "current",
  broke_at: null,
  run_id: null,
  started_at: null,
};

/**
 * The rule at the top of this file, over the newest runs first. The run named is
 * the newest rollback or failed run that hides something, or else the newest
 * build that waits. Null before any run.
 */
export function modelsState(runs: readonly ModelRun[]): ModelsState | null {
  let ended = false;
  let since = false;
  let pending: ModelsState | null = null;
  for (const run of runs) {
    if (run.status === "running" || run.status === "skipped") continue;
    ended = true;
    const at = { run_id: run.run_id, started_at: run.started_at };
    if (run.job === "rollback") {
      if (run.status === "passed")
        return { state: "waiting", broke_at: null, ...at };
      continue;
    }
    if (published(run)) {
      if (!run.partial) break;
    } else {
      const broke = brokeAt(run);
      if (broke === "transform" || broke === "publish")
        return { state: since ? "waiting" : "failed", broke_at: broke, ...at };
      pending ??= { state: "waiting", broke_at: null, ...at };
    }
    since = true;
  }
  return ended ? (pending ?? CURRENT) : null;
}

/** The state of the models now, whatever period the caller looks at. */
export async function readModelsState(
  db: Queryable,
): Promise<ModelsState | null> {
  const { rows } = await db.query<{
    run_id: string;
    job: string;
    status: string;
    started_at: Date;
  }>(
    `select r.id as run_id, r.job, r.started_at, ${RUN_STATUS} as status from run r
      where r.job in ('chain','transform','rollback')
      order by r.started_at desc, r.id limit ${String(RUNS_READ)}`,
  );
  const stages = await readStages(
    db,
    rows.map((row) => row.run_id),
  );
  return modelsState(
    rows.map((row) => ({
      ...row,
      started_at: row.started_at.toISOString(),
      ...(stages.get(row.run_id) ?? { stages: [], partial: false }),
    })),
  );
}
