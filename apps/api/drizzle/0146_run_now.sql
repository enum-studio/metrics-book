-- Start a run now (docs/specs/2026-12-18-run-now.md, S3, S4b and S5). The API
-- starts a chain through request_chain alone, within the limit the worker writes.
do $$ begin
  if to_regrole('chain_owner') is null then
    raise exception 'Provision chain_owner before migrating' using errcode='42704';
  end if;
end $$;
--> statement-breakpoint
CREATE TABLE "chain_limit" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"manual_runs" integer NOT NULL,
	"setting" text NOT NULL,
	CONSTRAINT "chain_limit_singleton_check" CHECK ("chain_limit"."singleton"),
	CONSTRAINT "chain_limit_manual_runs_check" CHECK ("chain_limit"."manual_runs" between 0 and 100),
	CONSTRAINT "chain_limit_setting_check" CHECK ("chain_limit"."setting" in ('manual_runs_per_day', 'max_chain_runs_per_day'))
);
--> statement-breakpoint
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";--> statement-breakpoint
CREATE INDEX "job_request_chain_requested_idx" ON "job_request" USING btree ("requested_at") WHERE "job_request"."job" = 'chain';--> statement-breakpoint
CREATE INDEX "job_request_chain_run_idx" ON "job_request" USING btree ("run_id") WHERE "job_request"."job" = 'chain';--> statement-breakpoint
CREATE INDEX "run_chain_started_idx" ON "run" USING btree ("started_at") WHERE "run"."job" = 'chain';--> statement-breakpoint
CREATE INDEX "run_running_idx" ON "run" USING btree ("job") WHERE "run"."status" = 'running';--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview','chain_start'));
--> statement-breakpoint
grant select on public.chain_limit to api_rw;
grant select,insert,update on public.chain_limit to jobs_rw;
--> statement-breakpoint
-- The jobs the API inserts itself, and no other: a job added later is refused
-- until a migration lists it. sync has a guard of its own, sync_job_enqueue_guard.
create function public.job_request_api_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  if current_user::text='api_rw' and new.job not in ('ops_explain','ops_disk','bench',
      'rollback','restore_test','model_profiles','page_exports','sync') then
    raise exception 'The API may not insert this job'
      using errcode='23514',constraint='job_request_api_enqueue_check';
  end if;
  return new;
end $$;
revoke all on function public.job_request_api_guard() from public;
create trigger job_request_api_guard before insert on public.job_request
for each row execute function public.job_request_api_guard();
--> statement-breakpoint
-- The only way the API starts a chain. The run's arguments are fixed here; the
-- third parameter is compared with the served generation and never stored.
grant usage,create on schema public to chain_owner;
create function public.request_chain(id uuid, person_id text, confirmed_rollback uuid) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  restored text;
  served_at timestamptz;
  unfinished text;
  allowed integer;
  observed timestamptz;
begin
  -- An older snapshot would miss the starts committed since it was taken.
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'request_chain needs a read committed transaction' using errcode='25001';
  end if;
  perform pg_advisory_xact_lock(hashtext('metrics_book.request_chain'));
  -- The clock and not now(), which is when the caller's transaction began: one
  -- held open since yesterday would count toward yesterday's limit.
  observed=clock_timestamp();
  -- What the host started has a run and no request, here and below.
  if exists(select from public.job_request as queued
      where queued.job='rollback' and queued.completed_at is null)
    or exists(select from public.run as going where going.job='rollback' and going.status='running') then
    raise exception 'A rollback is pending or running'
      using errcode='23514',constraint='request_chain_rollback_pending';
  end if;
  if exists(select from public.run as going where going.job='chain' and going.status='running') then
    raise exception 'A chain is running'
      using errcode='23514',constraint='request_chain_running';
  end if;
  -- The served generation, as SERVED_RUN in services/lineage-flags.ts reads it.
  select case when step.kind='rollback' then coalesce(step.detail->>'run_id','') end,step.started_at
      into restored,served_at
    from public.run_step as step inner join public.run as source on source.id=step.run_id
    where source.trigger<>'bench' and step.status='passed' and step.kind in ('publish','rollback')
    order by step.started_at desc nulls last,step.id desc nulls last limit 1;
  -- A rollback that died after it switched left its intent and no step. A chain
  -- that died since may have left a newer intent, and does not undo it.
  select intent.run_id::text into unfinished
    from public.publish_intent as intent inner join public.run as writer on writer.id=intent.requested_by
    where writer.job='rollback' and (served_at is null or intent.requested_at>served_at)
    order by intent.requested_at desc limit 1;
  restored=coalesce(unfinished,restored);
  if restored is distinct from confirmed_rollback::text then
    raise exception 'The served rollback was not confirmed'
      using errcode='23514',constraint='request_chain_rollback_unconfirmed';
  end if;
  select daily.manual_runs into allowed from public.chain_limit as daily;
  if allowed is null then
    raise exception 'The worker has not written the limit'
      using errcode='23514',constraint='request_chain_limit_unset';
  end if;
  if (select count(*) from public.job_request as queued
      where queued.job='chain' and queued.trigger='manual'
        and queued.requested_at>=date_trunc('day',observed,'UTC'))
    +(select count(*) from public.run as started
      where started.job='chain' and started.trigger='manual'
        and started.started_at>=date_trunc('day',observed,'UTC')
        and not exists(select from public.job_request as asked
          where asked.job='chain' and asked.run_id=started.id))>=allowed then
    raise exception 'The manual runs of the day are used up'
      using errcode='23514',constraint='request_chain_limit_reached';
  end if;
  insert into public.job_request(id,job,args,trigger,requested_by,requested_at)
    values(request_chain.id,'chain','{}','manual',person_id,observed);
end $$;
revoke all on function public.request_chain(uuid,text,uuid) from public;
grant execute on function public.request_chain(uuid,text,uuid) to api_rw;
grant insert(id,job,args,trigger,requested_by,requested_at) on public.job_request to chain_owner;
grant select(job,trigger,requested_at,completed_at,run_id) on public.job_request to chain_owner;
grant select(id,job,trigger,status,started_at) on public.run to chain_owner;
grant select(run_id,requested_at,requested_by) on public.publish_intent to chain_owner;
grant select(id,run_id,kind,status,started_at,detail) on public.run_step to chain_owner;
grant select(manual_runs) on public.chain_limit to chain_owner;
-- The checks on job_request call both, for whoever inserts.
grant execute on function public.ops_job_args_valid(text,jsonb,text),public.sync_job_args_valid(jsonb,text) to chain_owner;
alter function public.request_chain(uuid,text,uuid) owner to chain_owner;
revoke create on schema public from chain_owner;
