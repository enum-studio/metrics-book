-- Reverses 0100: the jobs role inserts publish intents directly again, an
-- intent no longer names the run that wrote it, and
-- policy_tag_lineage_record no longer requires the step's own setting.
DROP FUNCTION public.publish_intent_abandon(uuid, uuid, timestamptz);
--> statement-breakpoint
DROP FUNCTION public.publish_intent_record(uuid, uuid, timestamptz);
--> statement-breakpoint
GRANT INSERT ON public.publish_intent TO jobs_rw;
--> statement-breakpoint
ALTER TABLE public.publish_intent DROP COLUMN requested_by;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.policy_tag_lineage_record(lineage_run uuid, declares boolean, flags jsonb, columns jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
begin
  if not exists (select from public.run where id = lineage_run and status = 'running')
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
