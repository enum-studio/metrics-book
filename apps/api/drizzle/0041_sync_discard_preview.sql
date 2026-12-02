create or replace function public.sync_job_args_valid(args jsonb, cause text) returns boolean
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select coalesce(jsonb_typeof(args)='object' and octet_length(args::text)<=16384
    and cause in ('manual','schedule')
    and (not (args ? 'dry_run') or (args->'dry_run'='true'::jsonb and args->>'mode'='discard'))
    and args ?& array['sync_name','definition_digest','source_run_id']
    and args - array['sync_name','definition_digest','source_run_id','mode','failed_run_id','dry_run']='{}'::jsonb
    and jsonb_typeof(args->'sync_name')='string' and args->>'sync_name' ~ '^[a-z][a-z0-9_]{0,62}$'
    and jsonb_typeof(args->'definition_digest')='string' and args->>'definition_digest' ~ '^[0-9a-f]{64}$'
    and jsonb_typeof(args->'source_run_id')='string' and args->>'source_run_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (not (args ? 'mode') or (jsonb_typeof(args->'mode')='string' and args->>'mode' in ('run','resume','discard','preview')))
    and case coalesce(args->>'mode','run') when 'run' then not (args ? 'failed_run_id')
      when 'preview' then true else args ? 'failed_run_id' end
    and (not (args ? 'failed_run_id') or (jsonb_typeof(args->'failed_run_id')='string'
      and args->>'failed_run_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
    and (cause!='schedule' or args - array['sync_name','definition_digest','source_run_id']='{}'::jsonb),false)
$$;
--> statement-breakpoint
--> statement-breakpoint
-- The definer owns manual writes. Reject direct API and jobs_rw inserts here,
-- leaving claim and completion updates valid while migrator restores remain allowed.
create function public.sync_job_enqueue_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  if new.job='sync' and (current_user::text='api_rw'
      or (current_user::text='jobs_rw' and new.trigger!='schedule')) then
    raise exception 'Manual sync requires an authenticated caller'
      using errcode='23514',constraint='job_request_sync_enqueue_check';
  end if;
  return new;
end $$;
revoke all on function public.sync_job_enqueue_guard() from public;
create trigger sync_job_enqueue_guard before insert on public.job_request
for each row execute function public.sync_job_enqueue_guard();
--> statement-breakpoint
drop function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text);
--> statement-breakpoint
grant create on schema public to sync_owner;
create function public.sync_enqueue_manual(sync_id text, definitions text, source_run uuid, requested_mode text,
  failed_run uuid, caller_kind text, caller_id text, caller_via text, caller_connection jsonb, caller_address text,
  source_selection text, dry_run boolean) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare request uuid; observed timestamptz;
begin
  if dry_run is null or (dry_run and requested_mode!='discard') then
    raise exception 'Invalid discard preview' using errcode='23514',constraint='job_request_sync_args_check';
  end if;
  request=gen_random_uuid();
  observed=clock_timestamp();
  insert into public.job_request(id,job,args,trigger,requested_by,requested_at)
    values(request,'sync',jsonb_strip_nulls(jsonb_build_object('sync_name',sync_id,'definition_digest',definitions,
      'source_run_id',source_run,'mode',requested_mode,'failed_run_id',failed_run) || case when dry_run then jsonb_build_object('dry_run',true) else '{}'::jsonb end),'manual',caller_id,observed);
  insert into public.sync_caller(job_request_id,sync_name,source_run_id,mode,selection,principal_kind,principal_id,via,
    connection,address,created_at,expires_at)
    values(request,sync_id,source_run,requested_mode,source_selection,caller_kind,caller_id,caller_via,caller_connection,
      caller_address,observed,observed+interval '20 minutes');
  return request;
end $$;
revoke all on function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text,boolean) from public;
grant execute on function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text,boolean) to api_rw;
alter function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text,boolean) owner to sync_owner;
revoke create on schema public from sync_owner;
