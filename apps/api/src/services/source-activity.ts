import type { Queryable } from "./freshness.js";
import {
  brokeAt,
  readModelsState,
  readStages,
  RUN_STATUS,
} from "./models-state.js";
import {
  APP_SOURCE,
  HISTORY_SOURCES,
  type SourceCatalog,
} from "./pipeline-catalog.js";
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
/** The newest runs searched first for each pipeline's latest loads. */
const RECENT_RUNS = 500;

type LoadsRow = {
  id: string;
  loaded: boolean;
  good_run_id: string | null;
  finished_at: string | null;
  latest_status: string | null;
  latest_run_id: string | null;
  latest_at: Date | null;
  died_run_id: string | null;
  died_at: Date | null;
  first_run: Date | null;
  loading_since: Date | null;
};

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

/**
 * The sources run `r` was asked to load, or null for all of them. Its request
 * has them even when it never began; one started by hand has no request, and
 * says them first of all. `asked` is ASKED of the runs in question, read once:
 * job_request keeps every request and has no index on the run.
 */
const ASKED = (runs: string) => `asked as materialized (
  select q.run_id, q.args->'sources' as sources from job_request q
   where q.job='load' and q.args ? 'sources' and q.run_id=any(array(${runs})))`;
const NAMED = `coalesce(
  (select asked.sources from asked where asked.run_id=r.id limit 1),
  (select b.detail->'sources' from run_step b where b.run_id=r.id and b.kind='ops'
    and b.name='load_asked' limit 1))`;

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
 * The state of the models is set on the answer whatever the period, for a caller
 * who may read the history of at least one pipeline. The anonymous demo gets
 * neither it nor how a run ended after the sample's load, only the stages that
 * run recorded, and no run that did not load the sample.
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
  const visible = `where ${HISTORY_SOURCES}`;
  const visibleArguments = [[...sources.keys()], unrestricted, names];
  const runs = await db.query<Row>(
    // The runs and their rows are read once, then matched to each pipeline.
    `with ${ASKED("select id from run where job='load' and status<>'passed' and started_at >= $4 and started_at < $5")},
     r as materialized (
       select r.id, r.job, r.trigger, r.started_at, r.finished_at, ${RUN_STATUS} as status,
              case when r.job='load' and r.status<>'passed' then ${NAMED} end as named
         from run r where r.job in ('load','chain','feeds') and r.started_at >= $4 and r.started_at < $5
     ), brought as materialized (
       select n.id as source_id, rs.run_id, sum(rs.rows) as rows
         from run_step rs join catalog_node n on n.id=any($1::text[]) and starts_with(rs.name, n.name||'.')
        where rs.kind='dlt_resource' and rs.status='passed' and rs.name=any($3::text[])
          and rs.run_id=any(array(select id from r))
        group by n.id, rs.run_id)
     select n.id as source_id, r.id as run_id, r.job, r.trigger, r.status as run_status,
        r.started_at, r.finished_at, p.status as load_status, p.wall_ms as load_ms,
        brought.rows,
        exists (select 1 from run_step k where k.run_id=r.id and k.kind='ops'
          and k.name='load' and k.detail @> '{"skip_load":true}'::jsonb) as load_skipped
       from catalog_node n
       join r on (r.job='feeds') = (${APP_SOURCE})
       left join brought on brought.source_id=n.id and brought.run_id=r.id
       left join lateral (
         select s.status, s.wall_ms from run_step s
          where s.run_id=r.id and s.kind='dlt_pipeline' and s.name=n.name
          order by s.id desc limit 1) p on true
       left join lateral (
         select k.id from run_step k
          where r.status in ('failed','skipped') and k.run_id=r.id and k.kind='dlt_pipeline'
          limit 1) any_load on true
      ${visible} and (p.status is not null
        or (r.status in ('failed','skipped') and any_load.id is null
          and coalesce(r.named ? n.name, true))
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
  // The demo is shown only runs that loaded the sample.
  for (const row of read.filter((row) => !demo || row.load_status !== null))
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
  const stages = await readStages(db, [...listed]);
  const { rows: loads } = await db.query<LoadsRow>(
    // A pipeline with runs before the period counts its planned loads from the
    // period's start, so its whole history is not read for the first one.
    `with recent as materialized (
         (select r.id, r.job, r.started_at, ${RUN_STATUS} as status from run r
           where r.job in ('load','chain') order by r.started_at desc, r.id limit $4)
         union all
         -- Apart, so the hourly feeds push no nightly load out of the newest runs.
         (select r.id, r.job, r.started_at, ${RUN_STATUS} as status from run r
           where r.job='feeds' order by r.started_at desc, r.id limit $4)
       ), going as materialized (
         select recent.id, recent.started_at, begun.detail->'sources' as sources
           from recent join run_step begun on begun.run_id=recent.id
            and begun.kind='ops' and begun.name='load_started'
          where recent.status='running'
       ), ${ASKED("select id from recent where job='load' and status='failed'")},
       died as materialized (
         select id, started_at, ${NAMED} as named
           from recent r where job='load' and status='failed')
       select n.id, not (n.attrs @> '{"loaded":false}'::jsonb) as loaded,
              good.run_id as good_run_id, to_char(good.finished_at at time zone 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as finished_at,
              latest.status as latest_status, latest.run_id as latest_run_id,
              latest.started_at as latest_at, died.id as died_run_id, died.started_at as died_at,
              case when exists (
                select 1 from run_step x join run xr on xr.id=x.run_id
                 where x.kind='dlt_pipeline' and x.name=n.name and xr.job in ('load','chain','feeds')
                   and xr.started_at < $3) then $3
              else (
                select min(xr.started_at) from run_step x join run xr on xr.id=x.run_id
                 where x.kind='dlt_pipeline' and x.name=n.name and xr.job in ('load','chain','feeds'))
              end as first_run,
              loading.started_at as loading_since
         from catalog_node n
         left join lateral (
           select s.run_id, s.started_at + s.wall_ms * interval '1 millisecond' as finished_at
             from run_step s
            where s.kind='dlt_pipeline' and s.name=n.name and s.status='passed'
              and s.run_id=any(array(select id from recent))
            order by s.started_at desc, s.id desc limit 1) good on true
         left join lateral (
           select s.status, s.run_id, s.started_at from run_step s
            where s.kind='dlt_pipeline' and s.name=n.name
              and s.run_id=any(array(select id from recent))
            order by s.started_at desc, s.id desc limit 1) latest on true
         left join lateral (
           select id, started_at from died
            where (named is null or named ? n.name) and not (${APP_SOURCE})
            order by started_at desc limit 1) died on not exists (
           select 1 from run_step done where done.kind='dlt_pipeline'
             and done.name=n.name and done.run_id=died.id)
         left join lateral (
           select going.started_at from going
            where going.sources ? n.name and not exists (
              select 1 from run_step done where done.kind='dlt_pipeline'
                and done.name=n.name and done.run_id=going.id)
            order by going.started_at desc limit 1) loading on true
        ${visible}`,
    [[...sources.keys()], unrestricted, new Date(period.since), RECENT_RUNS],
  );
  const good = new Map(loads.map((row) => [row.id, row]));
  // The newest runs answer for nearly every pipeline, however long its history.
  // One that has run, with no good load among them, is looked up in its own
  // loads, however old, and in the `load` runs that died since the latest.
  // `offset 0` keeps Postgres from planning RUN_STATUS for the runs that passed,
  // which made this query many times slower.
  const older = loads.filter((row) => !row.finished_at && row.first_run);
  if (older.length) {
    const own = `from run_step s join run r on r.id=s.run_id
            where s.kind='dlt_pipeline' and s.name=n.name and r.job in ('load','chain','feeds')`;
    const { rows } = await db.query<
      Pick<
        LoadsRow,
        | "id"
        | "finished_at"
        | "latest_status"
        | "latest_run_id"
        | "latest_at"
        | "died_run_id"
        | "died_at"
      >
    >(
      `with ${ASKED("select id from run where job='load' and status in ('failed','running')")}
       select n.id, to_char(good.finished_at at time zone 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as finished_at,
              latest.status as latest_status, latest.run_id as latest_run_id,
              latest.started_at as latest_at, died.id as died_run_id, died.started_at as died_at
         from catalog_node n
         left join lateral (
           select s.started_at + s.wall_ms * interval '1 millisecond' as finished_at
             ${own} and s.status='passed'
            order by s.started_at desc, s.id desc limit 1) good on true
         left join lateral (
           select s.status, s.run_id, s.started_at ${own}
            order by s.started_at desc, s.id desc limit 1) latest on true
         left join lateral (
           select r.id, r.started_at from (
             select id, status, started_at from run
              where job='load' and status in ('failed','running') and started_at > latest.started_at
             offset 0) r
            where ${RUN_STATUS}='failed' and not (${APP_SOURCE})
              and not exists (select 1 from run_step done where done.kind='dlt_pipeline'
                and done.name=n.name and done.run_id=r.id)
              and coalesce(${NAMED} ? n.name, true)
            order by r.started_at desc limit 1) died on true
        where n.id=any($1::text[])`,
      [older.map((row) => row.id)],
    );
    for (const row of rows) Object.assign(good.get(row.id) ?? {}, row);
  }
  const silent = await silentSince(
    db,
    loads.filter((row) => !sources.get(row.id)?.one_time_copy),
    names,
  );
  // It covers runs that never reached the sample, so the demo does not get it.
  if (good.size && !demo) answer.models = await readModelsState(db);
  for (const [id, source] of sources) {
    if (!good.has(id)) continue;
    const schedules = (source.refresh_schedules ?? []) as Schedule[];
    const rows = byId.get(id) ?? [];
    // A run that never loaded this pipeline (a chain started with skip_load, or
    // one that failed before its first load) stays in the list and out of the
    // counts.
    const loading = rows.filter((row) => row.load_status !== null);
    const lean: LeanRun[] = loading.map((row) => ({
      // The feeds job runs on the schedule that the catalog calls a load.
      job: row.job === "feeds" ? "load" : row.job,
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
      runs: shown.map((row) => {
        const ran = {
          run_id: row.run_id,
          job: row.job,
          status: row.run_status,
          started_at: row.started_at.toISOString(),
          ...(stages.get(row.run_id) ?? { stages: [], partial: false }),
        };
        return {
          run_id: row.run_id,
          job: row.job,
          trigger: row.trigger,
          status: row.load_status ?? row.run_status,
          // Another app's failure fails a feeds run, and says nothing of this one.
          run_status:
            demo || row.job === "feeds"
              ? (row.load_status ?? row.run_status)
              : row.run_status,
          broke_at: demo || row.load_status === "failed" ? null : brokeAt(ran),
          started_at: ran.started_at,
          finished_at: row.finished_at?.toISOString() ?? null,
          duration_ms: row.load_ms,
          rows_loaded: Number(row.rows ?? 0),
          loaded: row.load_status !== null,
          partial: ran.partial,
          stages: ran.stages,
        };
      }),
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
      last ? newestLoad(last, demo) : null,
      last?.loading_since?.toISOString() ?? null,
      {
        loaded: last?.loaded ?? true,
        copy: source.one_time_copy !== undefined,
        silentSince: silent.get(id) ?? null,
      },
    );
  }
  return countsSince;
}

/**
 * When rows last came to each pipeline whose newest good load read nothing at
 * all, by id. A resource that asked its source and got no rows says it was
 * answered, so a source without changes is not among them. Nor is one whose
 * load an older runner recorded, which says neither.
 */
async function silentSince(
  db: Queryable,
  loads: readonly LoadsRow[],
  names: readonly string[],
): Promise<Map<string, string>> {
  const known = loads.filter((row) => row.loaded && row.good_run_id);
  if (!known.length) return new Map();
  const { rows } = await db.query<{ id: string; since: string | null }>(
    `with silent as materialized (
       select n.id, n.name from unnest($1::text[], $2::uuid[]) newest(id, run_id)
         join catalog_node n on n.id=newest.id
        where not exists (
          select 1 from run_step k where k.run_id=newest.run_id and k.kind='dlt_resource'
            and starts_with(k.name,n.name||'.') and k.detail->'answered' is distinct from 'false'::jsonb))
     select silent.id, to_char(max(s.started_at + s.wall_ms * interval '1 millisecond') at time zone 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as since
       from silent join run_step s on s.kind='dlt_resource' and s.name=any($3::text[])
        and starts_with(s.name,silent.name||'.') and s.status='passed' and s.rows>0
      group by silent.id`,
    [known.map((row) => row.id), known.map((row) => row.good_run_id), names],
  );
  return new Map(
    rows.flatMap((row) => (row.since ? [[row.id, row.since]] : [])),
  );
}

/**
 * A pipeline's newest load. A `load` run that was stopped, or refused before it
 * began, records no step for a pipeline it did not finish, so the run itself is
 * that pipeline's failed load. The demo is told only of runs that reached it.
 */
function newestLoad(row: LoadsRow, demo: boolean) {
  if (
    !demo &&
    row.died_run_id &&
    row.died_at &&
    (!row.latest_at || row.died_at > row.latest_at)
  )
    return {
      status: "failed",
      run_id: row.died_run_id,
      at: row.died_at.toISOString(),
    };
  return row.latest_status && row.latest_run_id && row.latest_at
    ? {
        status: row.latest_status,
        run_id: row.latest_run_id,
        at: row.latest_at.toISOString(),
      }
    : null;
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
