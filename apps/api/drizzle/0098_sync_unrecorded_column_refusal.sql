-- A sync that reads a column its source run's policy_tag_lineage step did not
-- record is refused with sync.snapshot_unavailable, and the refusal names the
-- column in `field` and the source run in `value` (wave 4c general L2). The
-- request and sync_decide accept that code as a recorded refusal, so jobs
-- reads it back through sync_refusal. Nothing else changes from 0094.
ALTER TABLE "sync_authorization_request" DROP CONSTRAINT "sync_request_refusal_check";--> statement-breakpoint
ALTER TABLE "sync_authorization_request" ADD CONSTRAINT "sync_request_refusal_check" CHECK ("sync_authorization_request"."refusal" is null or ("sync_authorization_request"."completed_at" is not null and jsonb_typeof("sync_authorization_request"."refusal")='object' and "sync_authorization_request"."refusal" - array['code','field','value'] = '{}'::jsonb and coalesce("sync_authorization_request"."refusal"->>'code','') in ('sync.unmask_refused','sync.field_denied','sync.key_masked','policy_tags.lineage_untagged','sync.snapshot_unavailable') and jsonb_typeof("sync_authorization_request"."refusal"->'field')='string' and length("sync_authorization_request"."refusal"->>'field') <= 256 and jsonb_typeof("sync_authorization_request"."refusal"->'value')='string' and length("sync_authorization_request"."refusal"->>'value') <= 256));--> statement-breakpoint
drop function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb,jsonb,jsonb,jsonb);
--> statement-breakpoint
grant create on schema public to sync_owner;
--> statement-breakpoint
create function public.sync_decide(request uuid, allowed boolean, repository_name text, branch_name text,
  deployed_sha text, definitions text, ownership text, sync_principal text, selected_fields text[],
  recipient_origin text, manifest text, lease_seconds integer default 90, quotas jsonb default '{}',
  column_masks jsonb default '{}', masking jsonb default null, refusal jsonb default null) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.sync_authorization_request; evidence uuid; event_id bigint; grant_id uuid; issued timestamptz;
begin
  perform public.sync_lock();
  select * into pending from public.sync_authorization_request where id=request and completed_at is null;
  select id into evidence from public.sync_verification where is_current and repository=repository_name
    and branch=branch_name and git_sha=deployed_sha and definition_digest=definitions and ownership_digest=ownership
    and expires_at > clock_timestamp();
  if pending.id is null or evidence is null or pending.definition_digest is distinct from definitions
    or pending.deadline <= clock_timestamp()
    or not exists(select from public.run where id=pending.source_run_id and git_sha=deployed_sha and trigger!='bench')
    or not exists(select from public.run_step where run_id=pending.source_run_id and kind='publish' and status='passed')
    or not exists(select from public.run where id=pending.invocation_run_id and job='sync' and status='running' and git_sha=deployed_sha)
    -- A scheduled invocation, or a caller who took the served generation (sync_caller, 0039),
    -- gets the source only while it is the latest passed publish with no rollback after it.
    -- The catalog trigger (after_publish) is not stored here; the API checks it.
    or (exists(select from public.run where id=pending.invocation_run_id and trigger='schedule')
      or exists(select from public.job_request as queued inner join public.sync_caller as caller
        on caller.job_request_id=queued.id where queued.run_id=pending.invocation_run_id and caller.selection='served'))
      and not coalesce(pending.source_run_id=(select step.run_id from public.run_step as step
          inner join public.run as published on published.id=step.run_id
          where step.kind='publish' and step.status='passed' and published.trigger!='bench'
          order by step.started_at desc,step.id desc limit 1)
        and not exists(select from public.run_step as undo where undo.kind='rollback' and undo.status='passed'
          and undo.started_at > (select max(started_at) from public.run_step
            where run_id=pending.source_run_id and kind='publish')),false)
    -- A discard grant needs a person's discard caller bound to an unscheduled invocation,
    -- and that caller's invocation gets no other grant (sync_caller_for, 0039).
    or allowed and ((pending.operation='discard')!=exists(select from public.job_request as queued
        inner join public.sync_caller as caller on caller.job_request_id=queued.id
        where queued.run_id=pending.invocation_run_id and caller.invocation_run_id=pending.invocation_run_id
          and caller.mode='discard')
      or pending.operation='discard' and exists(select from public.run where id=pending.invocation_run_id and trigger='schedule'))
    -- A named failed run (retained preview, resume or discard) is a failed run of this sync.
    -- Jobs binds that run's dlt package and never substitutes a fresh extraction.
    or exists(select from public.job_request as queued where queued.run_id=pending.invocation_run_id
      and queued.args ? 'failed_run_id' and not exists(select from public.job_request as failed_request
        inner join public.run as failed on failed.id=failed_request.run_id
        where failed.id::text=queued.args->>'failed_run_id' and failed.job='sync' and failed.status='failed'
          and failed_request.job='sync' and failed_request.args->>'sync_name'=pending.sync_name))
    then raise exception 'Unavailable' using errcode='P0002'; end if;
  if refusal is not null and (allowed or jsonb_typeof(refusal)!='object'
      or refusal - array['code','field','value'] != '{}'::jsonb
      or coalesce(refusal->>'code','') not in ('sync.unmask_refused','sync.field_denied','sync.key_masked','policy_tags.lineage_untagged','sync.snapshot_unavailable')
      or jsonb_typeof(refusal->'field') is distinct from 'string' or length(refusal->>'field')>256
      or jsonb_typeof(refusal->'value') is distinct from 'string' or length(refusal->>'value')>256)
    then raise exception 'Invalid refusal' using errcode='22023'; end if;
  issued=clock_timestamp();
  insert into public.audit_event(at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,"after")
    values(issued,'service_account',sync_principal,'api',request,'sync_decision','sync',pending.sync_name,
      case when allowed then 'allow' else 'deny' end,case when allowed then 'ok' else 'forbidden' end,
      jsonb_build_object(
        'unmasked',case when jsonb_typeof(masking->'unmasked')='array'
          then to_jsonb(array(select jsonb_array_elements_text(masking->'unmasked'))) else '[]'::jsonb end,
        'masked',case when jsonb_typeof(masking->'masked')='array'
          then to_jsonb(array(select jsonb_array_elements_text(masking->'masked'))) else '[]'::jsonb end)
        || case when refusal is null then '{}'::jsonb else jsonb_build_object('refusal',refusal) end)
    returning id into event_id;
  if allowed then
    insert into public.sync_grant(request_id,verification_id,audit_id,principal,fields,origin,manifest_digest,limits,masks,issued_at,expires_at)
      values(request,evidence,event_id,sync_principal,selected_fields,recipient_origin,manifest,
        '{"max_rows":1000,"max_bytes":262144,"max_requests":16,"max_attempts_24h":24,"min_interval_seconds":3600,"max_bytes_24h":16777216,"timeout_seconds":300}'::jsonb || quotas,
        column_masks,
        issued,issued+make_interval(secs=>case when pending.operation='send' then 10 else lease_seconds end)) returning id into grant_id;
  end if;
  update public.sync_authorization_request set completed_at=clock_timestamp(),refusal=sync_decide.refusal
    where id=request and deadline > clock_timestamp();
  if not found then raise exception 'Unavailable' using errcode='P0002'; end if;
  return grant_id;
end $$;
revoke all on function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb,jsonb,jsonb,jsonb) from public;
grant execute on function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb,jsonb,jsonb,jsonb) to api_rw;
alter function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb,jsonb,jsonb,jsonb) owner to sync_owner;
--> statement-breakpoint
revoke create on schema public from sync_owner;
