-- Refuse rollback while sync authorization or audit evidence would be lost.
-- This also reverses 0039, which has no down file: its sync_owner grants are
-- revoked below, and sync-schema_security_test.ts rolls back from head past 0037.
begin;
select pg_advisory_xact_lock(hashtextextended('metrics_book.sync',0));
do $$ begin
  if exists(select from public.sync_verification) or exists(select from public.sync_authorization_request)
    or exists(select from public.sync_grant) or exists(select from public.sync_quota)
    or exists(select from public.audit_event where starts_with(action,'sync_'))
    or exists(select from public.run_step where kind in ('sync_extract','sync_send'))
    or exists(select from public.job_request where job='sync') then
    raise exception 'Sync evidence requires forward recovery' using errcode='55000';
  end if;
end $$;
drop function public.sync_quota_observation(text);
drop function public.sync_generation_leased(uuid);
drop function public.sync_poll(uuid);
drop function public.sync_revoke(uuid);
drop function public.sync_result(uuid,text,integer,integer,integer);
drop function public.sync_release_read(uuid);
drop function public.sync_consume(uuid);
drop trigger sync_grant_commit_check on public.sync_grant;
drop function public.sync_commit_guard();
drop function public.sync_current(uuid);
drop function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb);
drop function public.sync_admit(text,uuid,uuid,text,integer,text,integer,integer,integer,integer,uuid);
drop function public.sync_verify(boolean,text,text,text,text,text,integer);
drop function public.sync_lock();
drop trigger sync_reserved_audit on public.audit_event;
drop function public.sync_audit_guard();
do $$ begin
  if to_regrole('sync_owner') is not null then
    revoke all on public.audit_event,public.run,public.run_step from sync_owner;
    revoke select(id) on public.audit_event from sync_owner;
    revoke all on sequence public.audit_event_id_seq from sync_owner;
    revoke usage on schema public from sync_owner;
  end if;
end $$;
alter table public.audit_event drop constraint audit_event_sync_result_check;
drop index public.audit_event_sync_result_uidx;
alter table public.audit_event drop column sync_grant_id;
revoke usage on schema public from sync_grant_consumer,sync_result_writer;
drop table public.sync_quota,public.sync_grant,public.sync_authorization_request,public.sync_verification,public.sync_admission;
drop function public.sync_limits_valid(jsonb);
drop index public.job_request_sync_dispatch_uidx;
alter table public.job_request drop constraint job_request_sync_args_check;
drop function public.sync_job_args_valid(jsonb,text);
alter table public.run_step drop constraint run_step_kind_check;
alter table public.run_step add constraint run_step_kind_check check (kind in ('dlt_pipeline','dlt_resource','dbt_build','dbt_model','publish','rollback','prepare_serving','lineage','embed','expire_results','ops','prune','backup','restore','preview'));
commit;
