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
  load_skipped: boolean;
};
type StageRow = {
  run_id: string;
  kind: "dbt_build" | "publish";
  status: string;
  started_at: Date;
  wall_ms: number;
  selected: boolean;
};
type Source = SourceCatalog["sources"][number];
type Run = NonNullable<Source["activity"]>["runs"][number];

/**
 * What ran in the period, per pipeline: its load of each run, the run's
 * transform and publish stages, per-day counts, planned loads that did not
 * happen, and whether the newest good load is behind the schedule. Runs are
 * not limited to the published revision: yesterday's run stays when a deploy
 * has happened since. Only pipelines whose history the caller may read.
 *
 * A run counts for the pipelines it reached. One that failed on the first
 * pipeline says nothing about the next: there the planned load is missed, from
 * the first run that ever reached it on. A
 * run that reached none at all (skipped in the queue, or failed before its
 * first load) is listed and counted in `without_load`.
 *
 * Answers the start of the oldest run read when the period holds more than
 * `limit`, so the counts cover only what came after it; null when they cover
 * every run.
 */
export async function addSourceActivity(
  db: Queryable,
  answer: SourceCatalog,
  unrestricted: string[],
  demo: boolean,
  period: Period,
  now: number,
  limit = RUNS_COUNTED,
): Promise<number | null> {
  const sources = new Map(
    answer.sources
      .filter((s) => !demo || s.id === "source:sample_ecommerce")
      .map((s) => [s.id, s]),
  );
  if (!sources.size) return null;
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
            and starts_with(rs.name, n.name||'.') and rs.name=any($3::text[])) as rows,
        exists (select 1 from run_step k where k.run_id=r.id and k.kind='ops'
          and k.name='load' and k.detail @> '{"skip_load":true}'::jsonb) as load_skipped
       from catalog_node n
       join run r on r.job in ('load','chain') and r.started_at >= $4 and r.started_at < $5
       left join lateral (
         select s.status, s.wall_ms from run_step s
          where s.run_id=r.id and s.kind='dlt_pipeline' and s.name=n.name
          order by s.id desc limit 1) p on true
       left join lateral (
         select k.id from run_step k
          where r.status in ('failed','skipped') and k.run_id=r.id and k.kind='dlt_pipeline'
          limit 1) any_load on true
      ${visible} and (p.status is not null
        or (r.status in ('failed','skipped') and any_load.id is null)
        or exists (select 1 from run_step k where k.run_id=r.id and k.kind='ops'
          and k.name='load' and k.detail @> '{"skip_load":true}'::jsonb))
      order by r.started_at desc, r.id limit ${String(limit + 1)}`,
    [...visibleArguments, new Date(period.since), new Date(period.until)],
  );
  const read = runs.rows.slice(0, limit);
  const countsSince =
    runs.rows.length > limit
      ? (read.at(-1)?.started_at.getTime() ?? null)
      : null;
  const byId = new Map<string, Row[]>();
  for (const row of read)
    byId.set(row.source_id, [...(byId.get(row.source_id) ?? []), row]);
  // The runs themselves, with their stages, are for one day; several days
  // come back as counts per day, so a month of hourly loads stays small.
  const listed = new Set(
    period.days.length === 1
      ? [...byId.values()].flatMap((rows) =>
          rows.slice(0, RUNS_LISTED).map((row) => row.run_id),
        )
      : [],
  );
  const stages = await db.query<StageRow>(
    `select run_id, kind, status, started_at, wall_ms, detail ? 'selection' as selected
       from run_step
      where run_id=any($1::uuid[]) and kind in ('dbt_build','publish') order by id`,
    [[...listed]],
  );
  const stagesOfRun = new Map<string, Run["stages"]>();
  const partialRuns = new Set<string>();
  for (const step of stages.rows) {
    if (step.kind === "dbt_build" && step.selected)
      partialRuns.add(step.run_id);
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
  const lastGood = await db.query<{
    id: string;
    finished_at: string | null;
    latest_status: string | null;
    latest_run_id: string | null;
    first_run: Date | null;
  }>(
    `select n.id, to_char(max(s.started_at + s.wall_ms * interval '1 millisecond') at time zone 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as finished_at,
            max(l.status) as latest_status, max(l.run_id::text) as latest_run_id,
            min(f.started_at) as first_run
       from catalog_node n
       left join run_step s on s.kind='dlt_pipeline' and s.name=n.name and s.status='passed'
       left join lateral (
         select x.status, x.run_id from run_step x join run xr on xr.id=x.run_id
          where x.kind='dlt_pipeline' and x.name=n.name and xr.job in ('load','chain')
          order by x.started_at desc, x.id desc limit 1) l on true
       left join lateral (
         select min(xr.started_at) as started_at from run_step x join run xr on xr.id=x.run_id
          where x.kind='dlt_pipeline' and x.name=n.name and xr.job in ('load','chain')) f on true
      ${visible} group by n.id`,
    visibleArguments.slice(0, 2),
  );
  const good = new Map(lastGood.rows.map((row) => [row.id, row]));
  for (const [id, source] of sources) {
    if (!good.has(id)) continue;
    const schedules = (source.refresh_schedules ?? []) as Schedule[];
    const rows = byId.get(id) ?? [];
    // A run that never loaded this pipeline (a chain started with skip_load, or
    // one that failed before its first load) stays in the list and out of the
    // counts.
    const loading = rows.filter((row) => row.load_status !== null);
    const lean: LeanRun[] = loading.map((row) => ({
      job: row.job,
      trigger: row.trigger,
      started_at: row.started_at.getTime(),
      status: row.load_status ?? row.run_status,
      rows: Number(row.rows ?? 0),
    }));
    const { days, planned } = dayCounts(
      period,
      lean,
      schedules,
      now,
      countsSince,
      good.get(id)?.first_run?.getTime() ?? null,
    );
    const shown = period.days.length === 1 ? rows.slice(0, RUNS_LISTED) : [];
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
        loaded: row.load_status !== null,
        partial: partialRuns.has(row.run_id),
        stages: stagesOfRun.get(row.run_id) ?? [],
      })),
      runs_truncated: period.days.length === 1 && rows.length > RUNS_LISTED,
      days,
      planned,
      run_count: lean.length,
      without_load: rows.length - lean.length,
      passed: lean.filter((run) => run.status === "passed").length,
      failed: lean.filter((run) => run.status === "failed").length,
      skipped: lean.filter((run) => run.status === "skipped").length,
      rows_loaded: lean.reduce((total, run) => total + run.rows, 0),
    };
    const last = good.get(id);
    source.freshness = freshnessOf(
      schedules,
      last?.finished_at ?? null,
      now,
      last?.latest_status && last.latest_run_id
        ? { status: last.latest_status, run_id: last.latest_run_id }
        : null,
    );
  }
  return countsSince;
}

/** Gives each schedule its words (the reader's time first), the stages it runs and whether it loads. */
export function describeSchedules(
  answer: SourceCatalog,
  tz = "UTC",
  now = Date.now(),
) {
  for (const source of answer.sources)
    for (const schedule of source.refresh_schedules ?? []) {
      const entry = schedule as Schedule;
      schedule.summary = describeSchedule(entry, tz, now);
      schedule.stages = stagesOf(entry.job);
      schedule.loads_pipelines = loadsPipelines(entry.job);
    }
}
