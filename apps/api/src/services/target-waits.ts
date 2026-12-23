import type { Queryable } from "./freshness.js";

/**
 * Whether a target of this record type saved now waits for the next good
 * chain. It does while a rollback is served, and after a run since the last
 * good chain that loaded or built and was never served: a saved target's run
 * builds on the rows that run left. The second half is the runner's own
 * question, UNPROVEN in jobs/records_refresh.py, which also decides; this
 * answer only tells the person. It leaves out a run still going, since a save
 * follows that one.
 */
const WAITS = `select coalesce((
    select s.kind = 'rollback' from run_step s join run r on r.id = s.run_id
     where r.trigger <> 'bench' and s.status = 'passed'
       and s.kind in ('publish', 'rollback')
     order by s.started_at desc nulls last, s.id desc nulls last limit 1), false)
  or exists (
  select 1 from run_step s join run r on r.id = s.run_id
  left join job_request own on own.run_id = r.id and own.job = 'records_refresh'
    and r.job = own.job
  where r.trigger <> 'bench' and r.status <> 'running'
    and (s.kind = 'ops' and s.name in ('load_started', 'records_load_started')
      or s.kind = 'dbt_build' and s.name = 'dbt select' and s.detail ? 'building')
    and s.id > coalesce((select p.id from run_step p
      join run good on good.id = p.run_id
      where p.kind = 'publish' and p.name = 'publish' and p.status = 'passed'
        and good.trigger <> 'bench'
        and exists (select 1 from run_step b where b.run_id = p.run_id
          and b.kind = 'dbt_build' and b.name = 'dbt build' and b.status = 'passed'
          and not b.detail ? 'selection')
      order by p.id desc limit 1), 0)
    and not exists (select 1 from run_step p where p.run_id = r.id
      and p.kind = 'publish' and p.name = 'publish' and p.status = 'passed')
    and not (own.args->>'type' is not distinct from $1 and (
      select l.status from run_step l where l.run_id = r.id
        and l.kind = 'dlt_pipeline' and l.name = 'records'
      order by l.id desc limit 1) is not distinct from 'passed')
    and not exists (select 1 from job_request later
      join run_step p on p.run_id = later.run_id
      where later.job = own.job and later.args = own.args and p.id > s.id
        and p.kind = 'publish' and p.name = 'publish' and p.status = 'passed')
  ) as waits`;

export async function targetWaits(
  db: Queryable,
  recordType: string,
): Promise<boolean> {
  const { rows } = await db.query<{ waits: boolean }>(WAITS, [recordType]);
  return rows[0]?.waits === true;
}
