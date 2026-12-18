import type { Queryable } from "./freshness.js";
import type { SourceCatalog } from "./pipeline-catalog.js";
import {
  dayCounts,
  describeSchedule,
  freshnessOf,
  loadsPipelines,
  stagesOf,
  type LeanRun,
  type Period,
  type Schedule,
} from "./source-period.js";

/** The newest runs listed in full per pipeline; the counts cover them all. */
export const RUNS_LISTED = 500;
const RUNS_COUNTED = 20_000;

type Row = {
  source_id: string;
  run_id: string;
  job: string;
  trigger: string;
  run_status: string;
  started_at: Date;
  finished_at: Date | null;
  load_status: string | null;
  load_ms: number | null;
  rows: string | null;
};
type StageRow = {
  run_id: string;
  kind: "dbt_build" | "publish";
  status: string;
  started_at: Date;
  wall_ms: number;
};
type Source = SourceCatalog["sources"][number];
type Run = NonNullable<Source["activity"]>["runs"][number];

/**
 * What ran in the period, per pipeline: its load of each run, the run's
 * transform and publish stages, per-day counts, planned loads that did not
 * happen, and whether the newest good load is behind the schedule. Runs are
 * not limited to the published revision: yesterday's run stays when a deploy
 * has happened since. Only pipelines whose history the caller may read.
 */
export async function addSourceActivity(
  db: Queryable,
  answer: SourceCatalog,
  unrestricted: string[],
  demo: boolean,
  period: Period,
  now: number,
) {
  const sources = new Map(
    answer.sources
      .filter((s) => !demo || s.id === "source:sample_ecommerce")
      .map((s) => [s.id, s]),
  );
  if (!sources.size) return;
  const names = [...sources.values()].flatMap((s) =>
    s.resources.map((r) => s.name + "." + r.name),
  );
  const visible = `where n.id=any($1::text[]) and cardinality(n.datasets)>0 and n.datasets <@ $2::text[]
      and not (n.attrs @> '{"hidden":true}'::jsonb)`;
  const visibleArguments = [[...sources.keys()], unrestricted, names];
  const runs = await db.query<Row>(
    `select n.id as source_id, r.id as run_id, r.job, r.trigger, r.status as run_status,
        r.started_at, r.finished_at, p.status as load_status, p.wall_ms as load_ms,
        (select sum(rs.rows) from run_step rs
          where rs.run_id=r.id and rs.kind='dlt_resource' and rs.status='passed'
            and starts_with(rs.name, n.name||'.') and rs.name=any($3::text[])) as rows
       from catalog_node n
       join run r on r.job in ('load','chain') and r.started_at >= $4 and r.started_at < $5
       left join lateral (
         select s.status, s.wall_ms from run_step s
          where s.run_id=r.id and s.kind='dlt_pipeline' and s.name=n.name
          order by s.id desc limit 1) p on true
      ${visible} and (p.status is not null or r.status in ('failed','skipped'))
      order by r.started_at desc, r.id limit ${String(RUNS_COUNTED)}`,
    [...visibleArguments, new Date(period.since), new Date(period.until)],
  );
  const byId = new Map<string, Row[]>();
  for (const row of runs.rows)
    byId.set(row.source_id, [...(byId.get(row.source_id) ?? []), row]);
  const listed = new Set(
    [...byId.values()].flatMap((rows) =>
      rows.slice(0, RUNS_LISTED).map((row) => row.run_id),
    ),
  );
  const stages = await db.query<StageRow>(
    `select run_id, kind, status, started_at, wall_ms from run_step
      where run_id=any($1::uuid[]) and kind in ('dbt_build','publish') order by id`,
    [[...listed]],
  );
  const stagesOfRun = new Map<string, Run["stages"]>();
  for (const step of stages.rows) {
    const stage = step.kind === "dbt_build" ? "transform" : "publish";
    const entry = stagesOfRun.get(step.run_id) ?? [];
    const same = entry.find((item) => item.stage === stage);
    if (same) {
      same.duration_ms += step.wall_ms;
      if (step.status === "failed") same.status = "failed";
    } else
      entry.push({
        stage,
        status: step.status,
        started_at: step.started_at.toISOString(),
        duration_ms: step.wall_ms,
      });
    stagesOfRun.set(step.run_id, entry);
  }
  const lastGood = await db.query<{ id: string; finished_at: string | null }>(
    `select n.id, to_char(max(s.started_at + s.wall_ms * interval '1 millisecond') at time zone 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as finished_at
       from catalog_node n
       left join run_step s on s.kind='dlt_pipeline' and s.name=n.name and s.status='passed'
      ${visible} group by n.id`,
    visibleArguments,
  );
  const good = new Map(lastGood.rows.map((row) => [row.id, row.finished_at]));
  for (const [id, source] of sources) {
    if (!good.has(id)) continue;
    const schedules = (source.refresh_schedules ?? []) as Schedule[];
    const rows = byId.get(id) ?? [];
    const lean: LeanRun[] = rows.map((row) => ({
      job: row.job,
      trigger: row.trigger,
      started_at: row.started_at.getTime(),
      status: row.load_status ?? row.run_status,
      rows: Number(row.rows ?? 0),
    }));
    const { days, planned } = dayCounts(period, lean, schedules, now);
    const shown = rows.slice(0, RUNS_LISTED);
    source.activity = {
      runs: shown.map((row) => ({
        run_id: row.run_id,
        job: row.job,
        trigger: row.trigger,
        status: row.load_status ?? row.run_status,
        started_at: row.started_at.toISOString(),
        finished_at: row.finished_at?.toISOString() ?? null,
        duration_ms: row.load_ms,
        rows_loaded: Number(row.rows ?? 0),
        stages: stagesOfRun.get(row.run_id) ?? [],
      })),
      runs_truncated: rows.length > RUNS_LISTED,
      days,
      planned,
      run_count: lean.length,
      passed: lean.filter((run) => run.status === "passed").length,
      failed: lean.filter((run) => run.status === "failed").length,
      skipped: lean.filter((run) => run.status === "skipped").length,
      rows_loaded: lean.reduce((total, run) => total + run.rows, 0),
    };
    source.freshness = freshnessOf(schedules, good.get(id) ?? null, now);
  }
}

/** Gives each schedule its words, the stages it runs and whether it loads. */
export function describeSchedules(answer: SourceCatalog) {
  for (const source of answer.sources)
    for (const schedule of source.refresh_schedules ?? []) {
      const entry = schedule as Schedule;
      schedule.summary = describeSchedule(entry);
      schedule.stages = stagesOf(entry.job);
      schedule.loads_pipelines = loadsPipelines(entry.job);
    }
}
