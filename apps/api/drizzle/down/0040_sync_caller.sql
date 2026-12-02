-- Refuse rollback while a recorded caller would be lost.
begin;
select pg_advisory_xact_lock(hashtextextended('metrics_book.sync',0));
do $$ begin
  if exists(select from public.sync_caller) then
    raise exception 'Sync callers require forward recovery' using errcode='55000';
  end if;
end $$;
drop function public.sync_caller_prune();
drop function public.sync_caller_decide(uuid,boolean,text[],text);
drop function public.sync_caller_for(uuid);
drop function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text);
drop table public.sync_caller;
revoke all on public.job_request from sync_owner;
revoke execute on function public.sync_job_args_valid(jsonb,text),public.ops_job_args_valid(text,jsonb,text) from sync_owner;
commit;
