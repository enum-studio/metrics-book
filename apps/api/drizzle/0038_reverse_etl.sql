-- This migration authorizes no delivery. The verifier and API remain trusted
-- policy inputs; workers can only request, consume and append bounded outcomes.
do $$ begin
  if to_regrole('sync_grant_consumer') is null or to_regrole('sync_result_writer') is null
    or to_regrole('warehouse_export_reader') is null then
    raise exception 'Provision the sync identities before migrating' using errcode='42704';
  end if;
end $$;
--> statement-breakpoint
create function public.sync_limits_valid(limits jsonb) returns boolean
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select coalesce(case when jsonb_typeof(limits)='object' then case when
    limits ?& array['max_rows','max_bytes','max_requests','max_attempts_24h','min_interval_seconds','max_bytes_24h','timeout_seconds']
    and limits - array['max_rows','max_bytes','max_requests','max_attempts_24h','min_interval_seconds','max_bytes_24h','timeout_seconds']='{}'::jsonb
    and not exists(select from jsonb_each(limits) as entry where jsonb_typeof(entry.value)!='number' or entry.value::text !~ '^[0-9]{1,9}$')
    then (limits->>'max_rows')::numeric between 1 and 2000
    and (limits->>'max_bytes')::numeric between 1 and 524288
    and (limits->>'max_requests')::numeric between 1 and 32
    and (limits->>'max_attempts_24h')::numeric between 1 and 96
    and (limits->>'min_interval_seconds')::numeric between 900 and 86400
    and (limits->>'max_bytes_24h')::numeric between 1 and 67108864
    and (limits->>'timeout_seconds')::numeric between 1 and 600
    else false end else false end,false)
$$;
revoke all on function public.sync_limits_valid(jsonb) from public;
--> statement-breakpoint
create function public.sync_job_args_valid(args jsonb, cause text) returns boolean
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select coalesce(jsonb_typeof(args)='object' and octet_length(args::text)<=16384
    and cause in ('manual','schedule')
    and args ?& array['sync_name','definition_digest','source_run_id']
    and args - array['sync_name','definition_digest','source_run_id','mode','failed_run_id']='{}'::jsonb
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
revoke all on function public.sync_job_args_valid(jsonb,text) from public;
grant execute on function public.sync_job_args_valid(jsonb,text) to api_rw,jobs_rw;
--> statement-breakpoint
CREATE TABLE "sync_admission" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"last_admitted_at" timestamp with time zone,
	CONSTRAINT "sync_admission_id_check" CHECK ("sync_admission"."id")
);
--> statement-breakpoint
CREATE TABLE "sync_authorization_request" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sync_name" text NOT NULL,
	"source_run_id" uuid NOT NULL,
	"invocation_run_id" uuid NOT NULL,
	"definition_digest" text NOT NULL,
	"ordinal" integer NOT NULL,
	"operation" text NOT NULL,
	"rows" integer NOT NULL,
	"bytes" integer NOT NULL,
	"requests" integer NOT NULL,
	"callback_requests" integer NOT NULL,
	"admitted_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "sync_request_metadata_check" CHECK ("sync_authorization_request"."sync_name" ~ '^[a-z][a-z0-9_]{0,62}$' and "sync_authorization_request"."definition_digest" ~ '^[0-9a-f]{64}$' and octet_length("sync_authorization_request"."sync_name")+octet_length("sync_authorization_request"."definition_digest")+128 <= 16384 and "sync_authorization_request"."ordinal" between 0 and 1000000 and "sync_authorization_request"."operation" in ('read','preview','send','discard') and "sync_authorization_request"."rows" between 0 and 2000 and "sync_authorization_request"."bytes" between 0 and 524288 and "sync_authorization_request"."requests" between 0 and 32 and "sync_authorization_request"."callback_requests" between 0 and 32 and ("sync_authorization_request"."operation"!='send' or ("sync_authorization_request"."rows" <= 100 and "sync_authorization_request"."bytes" <= 32768 and "sync_authorization_request"."requests"=1 and "sync_authorization_request"."callback_requests"=1)) and ("sync_authorization_request"."operation"!='discard' or ("sync_authorization_request"."rows"=0 and "sync_authorization_request"."bytes"=0 and "sync_authorization_request"."requests"=0 and "sync_authorization_request"."callback_requests"=0))),
	CONSTRAINT "sync_request_deadline_check" CHECK (isfinite("sync_authorization_request"."admitted_at") and "sync_authorization_request"."deadline"="sync_authorization_request"."admitted_at"+interval '2 seconds')
);
--> statement-breakpoint
CREATE TABLE "sync_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"audit_id" bigint NOT NULL,
	"principal" text NOT NULL,
	"fields" text[] NOT NULL,
	"origin" text NOT NULL,
	"manifest_digest" text NOT NULL,
	"limits" jsonb NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	CONSTRAINT "sync_grant_request_id_unique" UNIQUE("request_id"),
	CONSTRAINT "sync_grant_audit_id_unique" UNIQUE("audit_id"),
	CONSTRAINT "sync_grant_scope_check" CHECK ("sync_grant"."principal" ~ '^[a-z][a-z0-9_]{0,62}$' and "sync_grant"."manifest_digest" ~ '^[0-9a-f]{64}$' and case when array_ndims("sync_grant"."fields")=1 then cardinality("sync_grant"."fields") >= 1 and cardinality("sync_grant"."fields") <= 128 and array_position("sync_grant"."fields",null::text) is null and array_position("sync_grant"."fields",'') is null and octet_length("sync_grant"."fields"::text)<=8192 else false end and "sync_grant"."origin" ~ '^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?[.][a-z]{2,63}$'),
	CONSTRAINT "sync_grant_limits_check" CHECK (public.sync_limits_valid("sync_grant"."limits")),
	CONSTRAINT "sync_grant_expiry_check" CHECK (isfinite("sync_grant"."issued_at") and isfinite("sync_grant"."expires_at") and "sync_grant"."expires_at" > "sync_grant"."issued_at" and "sync_grant"."expires_at" <= "sync_grant"."issued_at"+interval '150 seconds'),
	CONSTRAINT "sync_grant_consumption_check" CHECK (("sync_grant"."consumed_at" is null or ("sync_grant"."consumed_at" >= "sync_grant"."issued_at" and "sync_grant"."consumed_at" < "sync_grant"."expires_at")) and ("sync_grant"."released_at" is null or ("sync_grant"."consumed_at" is not null and "sync_grant"."released_at" >= "sync_grant"."consumed_at" and "sync_grant"."released_at" < "sync_grant"."expires_at")))
);
--> statement-breakpoint
CREATE TABLE "sync_quota" (
	"invocation_run_id" uuid PRIMARY KEY NOT NULL,
	"read_grant_id" uuid NOT NULL,
	"sync_name" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"reserved_bytes" integer NOT NULL,
	"attempted_bytes" integer DEFAULT 0 NOT NULL,
	"attempted_requests" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "sync_quota_read_grant_id_unique" UNIQUE("read_grant_id"),
	CONSTRAINT "sync_quota_bounds_check" CHECK (isfinite("sync_quota"."started_at") and "sync_quota"."deadline" > "sync_quota"."started_at" and "sync_quota"."deadline" <= "sync_quota"."started_at"+interval '600 seconds' and "sync_quota"."reserved_bytes" between 0 and 524288 and "sync_quota"."attempted_bytes" between 0 and 1048576 and "sync_quota"."attempted_requests" between 0 and 32)
);
--> statement-breakpoint
CREATE TABLE "sync_verification" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository" text NOT NULL,
	"branch" text NOT NULL,
	"git_sha" text NOT NULL,
	"definition_digest" text NOT NULL,
	"ownership_digest" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"is_current" boolean NOT NULL,
	"audit_id" bigint NOT NULL,
	CONSTRAINT "sync_verification_audit_id_unique" UNIQUE("audit_id"),
	CONSTRAINT "sync_verification_binding_check" CHECK ("sync_verification"."repository" ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' and "sync_verification"."branch" ~ '^[A-Za-z0-9_./-]{1,255}$' and "sync_verification"."git_sha" ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and "sync_verification"."definition_digest" ~ '^[0-9a-f]{64}$' and "sync_verification"."ownership_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "sync_verification_expiry_check" CHECK (isfinite("sync_verification"."verified_at") and isfinite("sync_verification"."expires_at") and "sync_verification"."expires_at" >= "sync_verification"."verified_at" and "sync_verification"."expires_at" <= "sync_verification"."verified_at"+interval '300 seconds' and (not "sync_verification"."is_current" or "sync_verification"."expires_at" > "sync_verification"."verified_at"))
);
--> statement-breakpoint
ALTER TABLE "run_step" DROP CONSTRAINT "run_step_kind_check";--> statement-breakpoint
ALTER TABLE "audit_event" ADD COLUMN "sync_grant_id" uuid;--> statement-breakpoint
ALTER TABLE "sync_authorization_request" ADD CONSTRAINT "sync_authorization_request_source_run_id_run_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_authorization_request" ADD CONSTRAINT "sync_authorization_request_invocation_run_id_run_id_fk" FOREIGN KEY ("invocation_run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_grant" ADD CONSTRAINT "sync_grant_request_id_sync_authorization_request_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."sync_authorization_request"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_grant" ADD CONSTRAINT "sync_grant_verification_id_sync_verification_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."sync_verification"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_grant" ADD CONSTRAINT "sync_grant_audit_id_audit_event_id_fk" FOREIGN KEY ("audit_id") REFERENCES "public"."audit_event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_quota" ADD CONSTRAINT "sync_quota_invocation_run_id_run_id_fk" FOREIGN KEY ("invocation_run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_quota" ADD CONSTRAINT "sync_quota_read_grant_id_sync_grant_id_fk" FOREIGN KEY ("read_grant_id") REFERENCES "public"."sync_grant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_verification" ADD CONSTRAINT "sync_verification_audit_id_audit_event_id_fk" FOREIGN KEY ("audit_id") REFERENCES "public"."audit_event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_request_active_uidx" ON "sync_authorization_request" USING btree ((true)) WHERE "sync_authorization_request"."completed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_grant_ordinal_uidx" ON "sync_authorization_request" USING btree ("invocation_run_id","operation","ordinal");--> statement-breakpoint
CREATE INDEX "sync_quota_window_idx" ON "sync_quota" USING btree ("sync_name","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sync_verification_current_uidx" ON "sync_verification" USING btree ("is_current") WHERE "sync_verification"."is_current";--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_sync_grant_id_sync_grant_id_fk" FOREIGN KEY ("sync_grant_id") REFERENCES "public"."sync_grant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "audit_event_sync_result_uidx" ON "audit_event" USING btree ("sync_grant_id") WHERE "audit_event"."sync_grant_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "job_request_sync_dispatch_uidx" ON "job_request" USING btree (("args"->>'sync_name'),("args"->>'definition_digest'),("args"->>'source_run_id')) WHERE "job_request"."job"='sync' and "job_request"."trigger"='schedule';--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_sync_result_check" CHECK (("audit_event"."action"='sync_result')=("audit_event"."sync_grant_id" is not null));--> statement-breakpoint
ALTER TABLE "job_request" ADD CONSTRAINT "job_request_sync_args_check" CHECK ("job_request"."job"!='sync' or public.sync_job_args_valid("job_request"."args","job_request"."trigger"));--> statement-breakpoint
ALTER TABLE "run_step" ADD CONSTRAINT "run_step_kind_check" CHECK ("run_step"."kind" in ('dlt_pipeline', 'dlt_resource', 'dbt_build', 'dbt_model', 'publish', 'rollback', 'prepare_serving', 'lineage', 'embed', 'expire_results', 'ops', 'prune', 'backup', 'restore', 'preview', 'sync_extract', 'sync_send'));
--> statement-breakpoint
insert into public.sync_admission(id) values(true);
-- Invoker identity cannot be forged by set_config or an audit_writer insert.
create function public.sync_audit_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  if (starts_with(new.action,'sync_') or new.resource_kind='sync' or new.sync_grant_id is not null)
    and current_user!='migrator' then raise insufficient_privilege; end if;
  return new;
end $$;
revoke all on function public.sync_audit_guard() from public;
create trigger sync_reserved_audit before insert on public.audit_event for each row execute function public.sync_audit_guard();
--> statement-breakpoint
-- One try-lock makes admission fail immediately and serializes quota/evidence
-- changes. Repeatable-read snapshots must not outlive the lock's protection.
create function public.sync_lock() returns void
language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  if current_setting('transaction_isolation')!='read committed' then
    raise exception 'Sync requires read committed' using errcode='25001';
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('metrics_book.sync',0)) then
    raise exception 'Sync busy' using errcode='55P03';
  end if;
end $$;
revoke all on function public.sync_lock() from public;
create function public.sync_verify(valid boolean, repository_name text, branch_name text, deployed_sha text,
  definitions text, ownership text, lifetime_seconds integer default 300) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare evidence uuid; event_id bigint; observed timestamptz;
begin
  perform public.sync_lock();
  observed=clock_timestamp();
  -- A failed refresh or a changed deployment cannot revive an old grant later.
  if not valid or not exists(select from public.sync_verification where is_current
    and (repository,branch,git_sha,definition_digest,ownership_digest)
      =(repository_name,branch_name,deployed_sha,definitions,ownership)) then
    update public.sync_grant set revoked_at=observed where revoked_at is null;
  end if;
  update public.sync_verification set is_current=false where is_current;
  insert into public.audit_event(at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
    values(observed,'service_account','deployment_verifier','api',gen_random_uuid(),'sync_verification','sync','deployment',
      case when valid then 'allow' else 'deny' end,case when valid then 'ok' else 'review_unverified' end) returning id into event_id;
  insert into public.sync_verification(repository,branch,git_sha,definition_digest,ownership_digest,verified_at,expires_at,is_current,audit_id)
    values(repository_name,branch_name,deployed_sha,definitions,ownership,observed,
      observed+make_interval(secs=>case when valid then lifetime_seconds else 0 end),valid,event_id) returning id into evidence;
  return evidence;
end $$;
revoke all on function public.sync_verify(boolean,text,text,text,text,text,integer) from public;
grant execute on function public.sync_verify(boolean,text,text,text,text,text,integer) to api_rw;
--> statement-breakpoint
create function public.sync_admit(sync_id text, source_run uuid, invocation uuid, definitions text, request_ordinal integer,
  requested_operation text, selected_rows integer, selected_bytes integer, fresh_requests integer, largest_callback integer,
  request_id uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare admitted timestamptz;
begin
  perform public.sync_lock();
  admitted=clock_timestamp();
  if exists(select from public.sync_admission where last_admitted_at > admitted-interval '250 milliseconds')
    or exists(select from public.sync_authorization_request where completed_at is null and deadline > admitted) then
    raise exception 'Sync busy' using errcode='55P03';
  end if;
  update public.sync_authorization_request set completed_at=admitted where completed_at is null;
  insert into public.sync_authorization_request(id,sync_name,source_run_id,invocation_run_id,definition_digest,ordinal,
    operation,rows,bytes,requests,callback_requests,admitted_at,deadline)
    values(request_id,sync_id,source_run,invocation,definitions,request_ordinal,requested_operation,selected_rows,
      selected_bytes,fresh_requests,largest_callback,admitted,admitted+interval '2 seconds');
  update public.sync_admission set last_admitted_at=admitted where id;
  if not found then raise exception 'Sync admission missing' using errcode='P0002'; end if;
  perform pg_notify('sync_authorization',request_id::text);
  return request_id;
end $$;
revoke all on function public.sync_admit(text,uuid,uuid,text,integer,text,integer,integer,integer,integer,uuid) from public;
grant execute on function public.sync_admit(text,uuid,uuid,text,integer,text,integer,integer,integer,integer,uuid) to jobs_rw,sync_grant_consumer;
--> statement-breakpoint
create function public.sync_decide(request uuid, allowed boolean, repository_name text, branch_name text,
  deployed_sha text, definitions text, ownership text, sync_principal text, selected_fields text[],
  recipient_origin text, manifest text, lease_seconds integer default 90, quotas jsonb default '{}') returns uuid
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
  issued=clock_timestamp();
  insert into public.audit_event(at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
    values(issued,'service_account',sync_principal,'api',request,'sync_decision','sync',pending.sync_name,
      case when allowed then 'allow' else 'deny' end,case when allowed then 'ok' else 'forbidden' end) returning id into event_id;
  if allowed then
    insert into public.sync_grant(request_id,verification_id,audit_id,principal,fields,origin,manifest_digest,limits,issued_at,expires_at)
      values(request,evidence,event_id,sync_principal,selected_fields,recipient_origin,manifest,
        '{"max_rows":1000,"max_bytes":262144,"max_requests":16,"max_attempts_24h":24,"min_interval_seconds":3600,"max_bytes_24h":16777216,"timeout_seconds":300}'::jsonb || quotas,
        issued,issued+make_interval(secs=>case when pending.operation='send' then 10 else lease_seconds end)) returning id into grant_id;
  end if;
  update public.sync_authorization_request set completed_at=clock_timestamp() where id=request and deadline > clock_timestamp();
  if not found then raise exception 'Unavailable' using errcode='P0002'; end if;
  return grant_id;
end $$;
revoke all on function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb) from public;
grant execute on function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb) to api_rw;
--> statement-breakpoint
-- Historical evidence proves provenance; refreshed evidence for the same tuple
-- keeps a live lease valid. A changed tuple or failed refresh cannot revive it.
create function public.sync_current(grant_id uuid) returns boolean
language sql volatile set search_path=pg_catalog,pg_temp as $$
  select exists(select from public.sync_grant as authorized
    inner join public.sync_verification as original on original.id=authorized.verification_id
    inner join public.sync_verification as current on current.is_current
      and (current.repository,current.branch,current.git_sha,current.definition_digest,current.ownership_digest)
        =(original.repository,original.branch,original.git_sha,original.definition_digest,original.ownership_digest)
    where authorized.id=grant_id and authorized.revoked_at is null and authorized.expires_at > clock_timestamp()
      and current.expires_at > clock_timestamp())
$$;
revoke all on function public.sync_current(uuid) from public;
--> statement-breakpoint
-- Callers can force deferred checks early; jobs must reject expired handoffs after commit.
create function public.sync_commit_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare authorized public.sync_grant; pending public.sync_authorization_request;
  admission_handoff boolean; lease_handoff boolean;
begin
  admission_handoff=(tg_op='INSERT');
  lease_handoff=false;
  if tg_op='UPDATE' then
    admission_handoff=new.consumed_at is distinct from old.consumed_at;
    lease_handoff=new.released_at is distinct from old.released_at;
  end if;
  if admission_handoff or lease_handoff then
    select * into authorized from public.sync_grant where id=new.id;
    select * into pending from public.sync_authorization_request where id=authorized.request_id;
    if authorized.revoked_at is null and (not public.sync_current(new.id)
      or (admission_handoff and pending.deadline <= clock_timestamp())) then
      raise exception 'Unavailable' using errcode='P0002';
    end if;
  end if;
  return null;
end $$;
revoke all on function public.sync_commit_guard() from public;
create constraint trigger sync_grant_commit_check after insert or update on public.sync_grant
  deferrable initially deferred for each row execute function public.sync_commit_guard();
--> statement-breakpoint
create function public.sync_consume(grant_id uuid) returns timestamptz
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare authorized public.sync_grant; pending public.sync_authorization_request; quota public.sync_quota;
  initial public.sync_grant; initial_request public.sync_authorization_request; spent bigint; attempts integer; observed timestamptz;
begin
  perform public.sync_lock();
  select * into authorized from public.sync_grant where id=grant_id;
  select * into pending from public.sync_authorization_request where id=authorized.request_id;
  observed=clock_timestamp();
  if authorized.id is null or authorized.consumed_at is not null or pending.deadline <= clock_timestamp() or not public.sync_current(grant_id)
    or not exists(select from public.run where id=pending.invocation_run_id and job='sync' and status='running') then
    raise exception 'Unavailable' using errcode='P0002'; end if;
  if pending.operation in ('read','preview') and
    (pending.rows > (authorized.limits->>'max_rows')::integer or pending.bytes > (authorized.limits->>'max_bytes')::integer
      or pending.requests+greatest(ceil((authorized.limits->>'max_requests')::numeric/4)::integer,pending.callback_requests)
        > (authorized.limits->>'max_requests')::integer) then
    raise exception 'Sync quota' using errcode='23514',constraint='sync_selection_bounds_check';
  end if;
  if pending.operation='read' then
    if exists(select from public.sync_quota as active inner join public.run on run.id=active.invocation_run_id
      where run.status='running' and active.deadline > observed) then raise exception 'Sync busy' using errcode='55P03'; end if;
    select count(*)::integer,coalesce(sum(greatest(reserved_bytes,attempted_bytes)),0) into attempts,spent
      from public.sync_quota where sync_name=pending.sync_name and started_at > observed-interval '24 hours';
    if attempts >= (authorized.limits->>'max_attempts_24h')::integer
      or spent+pending.bytes > (authorized.limits->>'max_bytes_24h')::integer
      or exists(select from public.sync_quota where sync_name=pending.sync_name
        and started_at > observed-make_interval(secs=>(authorized.limits->>'min_interval_seconds')::integer)) then
      raise exception 'Sync quota' using errcode='23514',constraint='sync_quota_reservation_check';
    end if;
    insert into public.sync_quota(invocation_run_id,read_grant_id,sync_name,started_at,deadline,reserved_bytes)
      values(pending.invocation_run_id,grant_id,pending.sync_name,observed,
        observed+make_interval(secs=>(authorized.limits->>'timeout_seconds')::integer),pending.bytes);
  elsif pending.operation='send' then
    select * into quota from public.sync_quota where invocation_run_id=pending.invocation_run_id;
    select * into initial from public.sync_grant where id=quota.read_grant_id;
    select * into initial_request from public.sync_authorization_request where id=initial.request_id;
    if quota.invocation_run_id is null or quota.deadline <= observed
      or initial.revoked_at is not null or initial.released_at is null
      or (pending.sync_name,pending.source_run_id,pending.definition_digest,authorized.principal,authorized.fields,authorized.origin,authorized.manifest_digest,authorized.limits)
        is distinct from (initial_request.sync_name,initial_request.source_run_id,initial_request.definition_digest,initial.principal,initial.fields,initial.origin,initial.manifest_digest,initial.limits)
      then raise exception 'Unavailable' using errcode='P0002'; end if;
    if pending.rows > initial_request.rows or pending.bytes > initial_request.bytes then
      raise exception 'Sync quota' using errcode='23514',constraint='sync_selection_bounds_check';
    end if;
    select coalesce(sum(greatest(reserved_bytes,attempted_bytes)),0) into spent from public.sync_quota
      where sync_name=pending.sync_name and started_at > observed-interval '24 hours';
    if quota.attempted_requests+1 > (initial.limits->>'max_requests')::integer
      or spent+greatest(quota.reserved_bytes,quota.attempted_bytes+pending.bytes)-greatest(quota.reserved_bytes,quota.attempted_bytes)
        > (initial.limits->>'max_bytes_24h')::integer then
      raise exception 'Sync quota' using errcode='23514',constraint='sync_quota_consumption_check';
    end if;
    update public.sync_quota set attempted_requests=attempted_requests+1,attempted_bytes=attempted_bytes+pending.bytes
      where invocation_run_id=pending.invocation_run_id;
  elsif pending.operation='discard' then
    -- Pending packages are not dropped under a delivery of the same sync still in flight.
    if exists(select from public.sync_quota as active inner join public.run on run.id=active.invocation_run_id
      where active.sync_name=pending.sync_name and run.status='running' and active.deadline > observed) then
      raise exception 'Sync busy' using errcode='55P03'; end if;
  end if;
  update public.sync_grant set consumed_at=clock_timestamp() where id=grant_id and expires_at > clock_timestamp();
  if not found then raise exception 'Unavailable' using errcode='P0002'; end if;
  return least(pending.deadline,authorized.expires_at,
    (select expires_at from public.sync_verification where is_current),
    (select deadline from public.sync_quota where invocation_run_id=pending.invocation_run_id));
end $$;
revoke all on function public.sync_consume(uuid) from public;
grant execute on function public.sync_consume(uuid) to sync_grant_consumer;
--> statement-breakpoint
create function public.sync_release_read(grant_id uuid) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  perform public.sync_lock();
  update public.sync_grant as authorized set released_at=clock_timestamp()
    from public.sync_authorization_request as pending where authorized.id=grant_id and pending.id=authorized.request_id
      and pending.operation in ('read','preview') and authorized.consumed_at is not null and authorized.released_at is null
      and public.sync_current(grant_id);
  if not found then raise exception 'Unavailable' using errcode='P0002'; end if;
end $$;
revoke all on function public.sync_release_read(uuid) from public;
grant execute on function public.sync_release_read(uuid) to sync_grant_consumer;
create function public.sync_result(grant_id uuid, outcome text, acknowledged_rows integer, attempted_bytes integer, elapsed_ms integer) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare authorized public.sync_grant; pending public.sync_authorization_request;
begin
  select * into authorized from public.sync_grant where id=grant_id and consumed_at is not null;
  select * into pending from public.sync_authorization_request where id=authorized.request_id;
  if authorized.id is null then raise exception 'Unavailable' using errcode='P0002'; end if;
  if outcome is null or outcome not in ('ok','failed','ambiguous','refused')
    or acknowledged_rows is null or acknowledged_rows not between 0 and pending.rows
    or attempted_bytes is null
    or (attempted_bytes != pending.bytes and (outcome!='refused' or attempted_bytes!=0))
    or (outcome='refused' and acknowledged_rows != 0)
    or elapsed_ms is null or elapsed_ms not between 0 and 600000 then
    raise exception 'Sync result' using errcode='23514',constraint='sync_result_bounds_check';
  end if;
  insert into public.audit_event(at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,
    decision,status,rows,bytes,duration_ms,sync_grant_id)
    values(clock_timestamp(),'service_account',authorized.principal,'api',pending.id,'sync_result','sync',pending.sync_name,
      'allow',outcome,acknowledged_rows,attempted_bytes,elapsed_ms,grant_id);
end $$;
revoke all on function public.sync_result(uuid,text,integer,integer,integer) from public;
grant execute on function public.sync_result(uuid,text,integer,integer,integer) to sync_result_writer;
--> statement-breakpoint
-- No worker gets direct mutation rights, even on clocks or quota counters.
grant usage on schema public to sync_grant_consumer,sync_result_writer;
grant select on public.sync_authorization_request,public.sync_grant,public.sync_verification,public.sync_quota to api_rw;
--> statement-breakpoint
create function public.sync_quota_observation(p_sync_name text)
returns table(last_started_at timestamptz, window_attempts integer, window_bytes bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select max(started_at),
    count(*) filter (where started_at > statement_timestamp()-interval '24 hours')::integer,
    coalesce(sum(greatest(reserved_bytes,attempted_bytes))
      filter (where started_at > statement_timestamp()-interval '24 hours'),0)::bigint
  from public.sync_quota where sync_name=p_sync_name
$$;
revoke all on function public.sync_quota_observation(text) from public;
grant execute on function public.sync_quota_observation(text) to jobs_rw;
--> statement-breakpoint
create function public.sync_revoke(grant_id uuid) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare authorized public.sync_grant; pending public.sync_authorization_request;
begin
  perform public.sync_lock();
  update public.sync_grant set revoked_at=clock_timestamp() where id=grant_id and revoked_at is null returning * into authorized;
  if not found then
    if exists(select from public.sync_grant where id=grant_id and revoked_at is not null) then return; end if;
    raise exception 'Unavailable' using errcode='P0002';
  end if;
  select * into pending from public.sync_authorization_request where id=authorized.request_id;
  if authorized.id is null then raise exception 'Unavailable' using errcode='P0002'; end if;
  insert into public.audit_event(at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
    values(clock_timestamp(),'service_account',authorized.principal,'api',pending.id,'sync_revocation','sync',pending.sync_name,'deny','revoked');
end $$;
revoke all on function public.sync_revoke(uuid) from public;
grant execute on function public.sync_revoke(uuid) to api_rw;
--> statement-breakpoint
--> statement-breakpoint
-- This is a bounded lookup by an admitted UUID, not a worker audit-history read.
create function public.sync_poll(request uuid) returns public.sync_grant
language sql security definer set search_path=pg_catalog,pg_temp as $$
  select authorized from public.sync_grant as authorized
    inner join public.sync_authorization_request as pending on pending.id=authorized.request_id
    where pending.id=request and pending.deadline > clock_timestamp()
      and authorized.consumed_at is null and public.sync_current(authorized.id)
$$;
revoke all on function public.sync_poll(uuid) from public;
grant execute on function public.sync_poll(uuid) to sync_grant_consumer;
--> statement-breakpoint
-- Prune keeps this transaction open through deletion; even revoked readers may still be in flight.
create function public.sync_generation_leased(source_run uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  perform public.sync_lock();
  return exists(select from public.sync_grant as authorized
    inner join public.sync_authorization_request as pending on pending.id=authorized.request_id
    where pending.source_run_id=source_run and pending.operation in ('read','preview')
      and authorized.released_at is null and authorized.expires_at > clock_timestamp());
end $$;
revoke all on function public.sync_generation_leased(uuid) from public;
grant execute on function public.sync_generation_leased(uuid) to jobs_rw;
