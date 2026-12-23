import type { Queryable } from "./freshness.js";

/** The runner's LAST_GOOD in jobs/records_refresh.py. */
const LAST_GOOD = `select coalesce((select p.id from run_step p join run r on r.id = p.run_id
    where p.status = 'passed' and p.kind in ('publish', 'rollback')
      and p.kind = 'publish' and p.name = 'publish' and r.trigger <> 'bench'
      and (select b.status = 'passed' and not b.detail ? 'selection' from run_step b
        where b.run_id = p.run_id and b.kind = 'dbt_build' and b.name = 'dbt build'
        order by b.id desc limit 1)
    order by p.started_at desc nulls last, p.id desc nulls last limit 1), 0) as id`;

/** Whether a rollback is served, or the runner's UNPROVEN holds. */
const WAITS = `select coalesce((
    select s.kind = 'rollback' from run_step s join run r on r.id = s.run_id
     where r.trigger <> 'bench' and s.status = 'passed'
       and s.kind in ('publish', 'rollback')
     order by s.started_at desc nulls last, s.id desc nulls last limit 1), false)
  or exists (
  select 1 from run_step s join run r on r.id = s.run_id
  where s.id > $2::bigint and r.trigger <> 'bench' and r.status <> 'running'
    and (s.kind = 'ops' and s.name in ('load_started', 'records_load_started')
      or s.kind = 'dbt_build' and s.name = 'dbt select' and s.detail ? 'building')
    and not exists (select 1 from run_step p where p.run_id = r.id
      and p.kind = 'publish' and p.name = 'publish' and p.status = 'passed')
    and not (r.job = 'records_refresh' and exists (
      select 1 from run_step own where own.run_id = r.id
        and own.kind = 'dlt_pipeline' and own.name = 'records_read'
        and (own.detail->'record_versions' ? $1 and (
          select l.status from run_step l where l.run_id = r.id
            and l.kind = 'dlt_pipeline' and l.name = 'records'
          order by l.id desc limit 1) is not distinct from 'passed'
        or exists (select 1 from run_step p join run later on later.id = p.run_id
          join run_step again on again.run_id = p.run_id
            and again.kind = 'dlt_pipeline' and again.name = 'records_read'
          cross join jsonb_object_keys(own.detail->'record_versions') as same(type)
          where p.id > $2::bigint and p.id > s.id and p.kind = 'publish'
            and p.name = 'publish' and p.status = 'passed'
            and later.job = 'records_refresh'
            and again.detail->'record_versions' ? same.type))))
  ) as waits`;

/**
 * Whether a target of this record type saved now waits for the next good
 * chain. It does while a rollback is served, and after a run since the last
 * good chain that loaded or built and was never served: a saved target's run
 * builds on the rows that run left. The runner asks the same two questions
 * (jobs/records_refresh.py), and it decides; this answer only tells the person.
 * It leaves out a run still going, since a save follows that one.
 */
export async function targetWaits(
  db: Queryable,
  recordType: string,
): Promise<boolean> {
  // The id goes in as a value, so Postgres reads only the steps after it.
  const good = await db.query<{ id: string }>(LAST_GOOD);
  const { rows } = await db.query<{ waits: boolean }>(WAITS, [
    recordType,
    good.rows[0]?.id ?? "0",
  ]);
  return rows[0]?.waits === true;
}
