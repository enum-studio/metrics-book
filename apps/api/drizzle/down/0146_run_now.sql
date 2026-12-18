drop function public.request_chain(uuid,text,uuid);
drop trigger job_request_api_guard on public.job_request;
drop function public.job_request_api_guard();
--> statement-breakpoint
revoke insert(id,job,args,trigger,requested_by,requested_at),select(job,trigger,requested_at,completed_at,run_id) on public.job_request from chain_owner;
revoke select(id,job,trigger,status,started_at) on public.run from chain_owner;
revoke select(run_id,requested_at,requested_by) on public.publish_intent from chain_owner;
revoke select(id,run_id,kind,status,started_at,detail) on public.run_step from chain_owner;
revoke execute on function public.ops_job_args_valid(text,jsonb,text),public.sync_job_args_valid(jsonb,text) from chain_owner;
revoke all on schema public from chain_owner;
--> statement-breakpoint
drop table public.chain_limit;
drop index public.job_request_chain_requested_idx;
drop index public.job_request_chain_run_idx;
drop index public.run_chain_started_idx;
drop index public.run_running_idx;
--> statement-breakpoint
-- Starting a run has no bucket of its own before 0146.
delete from public.query_rate where bucket='chain_start';
alter table public.query_rate drop constraint query_rate_bucket_check;
alter table public.query_rate add constraint query_rate_bucket_check check (bucket in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview'));
