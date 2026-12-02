-- The jobs role writes and clears publish intents only through security
-- definers that check the calling run and its locks (round 6 security L3 and
-- L1, general L2). jobs_rw loses its direct INSERT on publish_intent: a forged
-- intent could otherwise make every data exit refuse, or widen the recorded
-- columns of a query to another run's.
--
-- publish_intent_record accepts a running run whose
-- session holds the exclusive build lock and the run's own lock, and refuses a
-- target the run ledger does not hold, before any switch. It also refuses a
-- time not later than the newest passed publish or rollback step (round 7,
-- security L1): such an intent would never be pending, so a switch after a
-- clock step backwards would escape the union masking and the in-flight
-- confirm. It records the run that wrote the intent in requested_by.
-- publish_intent_abandon removes an intent only that writing run recorded
-- (round 7, security L2), when the warehouse refused the switch without
-- making it, so data exits do not stay 503 until the next run; it never
-- removes an intent the run has recorded a switch for.
--
-- policy_tag_lineage_record also requires the calling transaction to name the
-- policy_tag_lineage step of that run (the transaction-local setting
-- metrics_book.step, which jobs/policy_tag_lineage.py sets beside the call).
-- SQL cannot see which code calls it, so this binds the record to the step's
-- own declaration, not to its code: other code in the runner's session could
-- still set it, as threat_model.md says.
ALTER TABLE "publish_intent" ADD COLUMN "requested_by" uuid;--> statement-breakpoint
CREATE FUNCTION public.publish_intent_record(job_run uuid, target uuid, at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
begin
  if not exists (select from public.run where id = job_run and status = 'running')
     or not exists (select from pg_catalog.pg_locks
                     where locktype = 'advisory' and granted and pid = pg_catalog.pg_backend_pid()
                       and objsubid = 1 and mode = 'ExclusiveLock'
                       and ((classid::bigint << 32) | objid::bigint) = pg_catalog.hashtext('metrics_book.build'))
     or not exists (select from pg_catalog.pg_locks
                     where locktype = 'advisory' and granted and pid = pg_catalog.pg_backend_pid()
                       and objsubid = 2
                       and (classid::int, objid::int) = (pg_catalog.hashtext('metrics_book.run'), pg_catalog.hashtext(job_run::text))) then
    raise exception 'publish_intent_refused: only a running publish or rollback run holding its locks may record an intent (run %)', job_run
      using errcode = 'insufficient_privilege';
  end if;
  if not exists (select from public.run where id = target) then
    raise exception 'publish_intent_unrecorded: run % is not in the run ledger, so it has no lineage record to apply', target
      using errcode = 'no_data_found';
  end if;
  if at is null or at <= coalesce((select s.started_at from public.run_step s join public.run r on r.id = s.run_id
                                    where r.trigger <> 'bench' and s.status = 'passed' and s.kind in ('publish', 'rollback')
                                    order by s.started_at desc, s.id desc limit 1), '-infinity'::timestamptz) then
    raise exception 'publish_intent_stale: the intent time % is not later than the newest passed publish or rollback step, so it would never be pending; check the runner host clock and retry', at
      using errcode = 'invalid_parameter_value';
  end if;
  insert into public.publish_intent (run_id, requested_at, requested_by) values (target, at, job_run)
    on conflict do nothing;
end $$;
--> statement-breakpoint
CREATE FUNCTION public.publish_intent_abandon(job_run uuid, target uuid, at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
begin
  if not exists (select from public.run where id = job_run and status = 'running')
     or not exists (select from pg_catalog.pg_locks
                     where locktype = 'advisory' and granted and pid = pg_catalog.pg_backend_pid()
                       and objsubid = 1 and mode = 'ExclusiveLock'
                       and ((classid::bigint << 32) | objid::bigint) = pg_catalog.hashtext('metrics_book.build'))
     or not exists (select from pg_catalog.pg_locks
                     where locktype = 'advisory' and granted and pid = pg_catalog.pg_backend_pid()
                       and objsubid = 2
                       and (classid::int, objid::int) = (pg_catalog.hashtext('metrics_book.run'), pg_catalog.hashtext(job_run::text))) then
    raise exception 'publish_intent_refused: only a running publish or rollback run holding its locks may abandon an intent (run %)', job_run
      using errcode = 'insufficient_privilege';
  end if;
  delete from public.publish_intent
   where run_id = target and requested_at = at and requested_by = job_run
     and not exists (select from public.run_step where run_id = job_run
                       and kind in ('publish', 'rollback') and status = 'passed');
end $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.publish_intent_record(uuid, uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.publish_intent_abandon(uuid, uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.publish_intent_record(uuid, uuid, timestamptz) TO jobs_rw;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.publish_intent_abandon(uuid, uuid, timestamptz) TO jobs_rw;
--> statement-breakpoint
REVOKE INSERT ON public.publish_intent FROM jobs_rw;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.policy_tag_lineage_record(lineage_run uuid, declares boolean, flags jsonb, columns jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
begin
  if not exists (select from public.run where id = lineage_run and status = 'running')
     or coalesce(pg_catalog.current_setting('metrics_book.step', true), '')
        <> 'policy_tag_lineage:' || lineage_run::text
     or not exists (select from pg_catalog.pg_locks
                     where locktype = 'advisory' and granted and pid = pg_catalog.pg_backend_pid()
                       and objsubid = 1 and mode = 'ExclusiveLock'
                       and ((classid::bigint << 32) | objid::bigint) = pg_catalog.hashtext('metrics_book.build'))
     or not exists (select from pg_catalog.pg_locks
                     where locktype = 'advisory' and granted and pid = pg_catalog.pg_backend_pid()
                       and objsubid = 2
                       and (classid::int, objid::int) = (pg_catalog.hashtext('metrics_book.run'), pg_catalog.hashtext(lineage_run::text)))
     or coalesce((select status from public.run_step where run_id = lineage_run and kind = 'dbt_build'
                   order by id desc limit 1), '') <> 'passed'
     or exists (select from public.run_step where run_id = lineage_run and kind in ('publish', 'rollback'))
     or exists (select from public.policy_tag_lineage where run_id = lineage_run) then
    raise exception 'policy_tag_lineage_refused: only the running policy_tag_lineage step of run % may record its lineage, once, before publish', lineage_run
      using errcode = 'insufficient_privilege';
  end if;
  insert into public.policy_tag_lineage (run_id, declares_tags, flagged)
    values (lineage_run, declares, pg_catalog.jsonb_array_length(flags));
  insert into public.policy_tag_lineage_flag (run_id, node_id, tags, detail)
    select lineage_run, f.node_id, f.tags, f.detail
      from pg_catalog.jsonb_to_recordset(flags) as f(node_id text, tags jsonb, detail jsonb);
  insert into public.policy_tag_lineage_column (run_id, node_id, tags, unfit)
    select lineage_run, c.node_id, c.tags, c.unfit
      from pg_catalog.jsonb_to_recordset(columns) as c(node_id text, tags jsonb, unfit jsonb);
end $$;
