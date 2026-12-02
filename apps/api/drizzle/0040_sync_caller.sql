-- requested_by is display text that jobs can write. A manual or preview sync
-- proves its caller only through this row, which the API inserts together with
-- the job request and which no worker role can create, bind or change.
CREATE TABLE "sync_caller" (
	"job_request_id" uuid PRIMARY KEY NOT NULL,
	"sync_name" text NOT NULL,
	"source_run_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"selection" text NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"via" text NOT NULL,
	"connection" jsonb NOT NULL,
	"address" text,
	"invocation_run_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sync_caller_binding_check" CHECK ("sync_caller"."sync_name" ~ '^[a-z][a-z0-9_]{0,62}$' and "sync_caller"."mode" in ('run','resume','preview','discard') and "sync_caller"."selection" in ('served','named') and "sync_caller"."via" in ('browser','api','cli') and octet_length("sync_caller"."principal_id") between 1 and 256 and ("sync_caller"."address" is null or octet_length("sync_caller"."address") <= 64) and ("sync_caller"."mode" not in ('preview','discard') or "sync_caller"."principal_kind"='person')),
	CONSTRAINT "sync_caller_connection_check" CHECK (octet_length("sync_caller"."connection"::text) <= 1024 and coalesce(jsonb_typeof("sync_caller"."connection"->'id')='string' and "sync_caller"."connection"->>'id'<>'' and case "sync_caller"."connection"->>'kind' when 'session' then "sync_caller"."principal_kind"='person' when 'api_key' then "sync_caller"."principal_kind"='service_account' when 'oauth' then "sync_caller"."principal_kind"='person' and jsonb_typeof("sync_caller"."connection"->'sessionId')='string' and jsonb_typeof("sync_caller"."connection"->'issuedAt')='number' and jsonb_typeof("sync_caller"."connection"->'expiresAt')='number' when 'key_pair' then "sync_caller"."principal_kind"='service_account' and jsonb_typeof("sync_caller"."connection"->'expiresAt')='number' else false end,false)),
	CONSTRAINT "sync_caller_expiry_check" CHECK (isfinite("sync_caller"."created_at") and "sync_caller"."expires_at" > "sync_caller"."created_at" and "sync_caller"."expires_at" <= "sync_caller"."created_at"+interval '20 minutes')
);
--> statement-breakpoint
ALTER TABLE "sync_caller" ADD CONSTRAINT "sync_caller_job_request_id_job_request_id_fk" FOREIGN KEY ("job_request_id") REFERENCES "public"."job_request"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_caller" ADD CONSTRAINT "sync_caller_source_run_id_run_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_caller" ADD CONSTRAINT "sync_caller_invocation_run_id_run_id_fk" FOREIGN KEY ("invocation_run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_caller_invocation_uidx" ON "sync_caller" USING btree ("invocation_run_id") WHERE "sync_caller"."invocation_run_id" is not null;
--> statement-breakpoint
-- The API inserts the request and its caller in one statement, so no worker-made
-- job request can acquire a caller afterwards. The selection records whether the
-- caller took the served generation or named a retained live publish.
create function public.sync_enqueue_manual(sync_id text, definitions text, source_run uuid, requested_mode text,
  failed_run uuid, caller_kind text, caller_id text, caller_via text, caller_connection jsonb, caller_address text,
  source_selection text) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare request uuid; observed timestamptz;
begin
  request=gen_random_uuid();
  observed=clock_timestamp();
  insert into public.job_request(id,job,args,trigger,requested_by,requested_at)
    values(request,'sync',jsonb_strip_nulls(jsonb_build_object('sync_name',sync_id,'definition_digest',definitions,
      'source_run_id',source_run,'mode',requested_mode,'failed_run_id',failed_run)),'manual',caller_id,observed);
  insert into public.sync_caller(job_request_id,sync_name,source_run_id,mode,selection,principal_kind,principal_id,via,
    connection,address,created_at,expires_at)
    values(request,sync_id,source_run,requested_mode,source_selection,caller_kind,caller_id,caller_via,caller_connection,
      caller_address,observed,observed+interval '20 minutes');
  return request;
end $$;
revoke all on function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text) from public;
--> statement-breakpoint
-- Exactly one unexpired caller of the active request's invocation, sync, source,
-- definition and operation. A second claimant or another invocation finds none.
create function public.sync_caller_for(request uuid) returns public.sync_caller
language plpgsql stable security definer set search_path=pg_catalog,pg_temp as $$
declare bound public.sync_caller;
begin
  if (select count(*) from public.job_request as queued inner join public.sync_authorization_request as pending
      on pending.invocation_run_id=queued.run_id where pending.id=request)!=1 then
    raise exception 'Unavailable' using errcode='P0002';
  end if;
  select caller.* into bound from public.sync_authorization_request as pending
    inner join public.job_request as queued on queued.run_id=pending.invocation_run_id
    inner join public.sync_caller as caller on caller.job_request_id=queued.id
    where pending.id=request and pending.completed_at is null and pending.deadline > clock_timestamp()
      and queued.job='sync' and queued.trigger='manual' and queued.args->>'definition_digest'=pending.definition_digest
      and (caller.sync_name,caller.source_run_id)=(pending.sync_name,pending.source_run_id)
      and caller.expires_at > clock_timestamp()
      and (caller.invocation_run_id is null or caller.invocation_run_id=pending.invocation_run_id)
      and case caller.mode when 'preview' then pending.operation='preview'
        when 'run' then pending.operation in ('read','send') when 'resume' then pending.operation in ('read','send')
        when 'discard' then pending.operation='discard' else false end;
  if not found then raise exception 'Unavailable' using errcode='P0002'; end if;
  return bound;
end $$;
revoke all on function public.sync_caller_for(uuid) from public;
--> statement-breakpoint
-- Binds the caller to its first invocation and audits the caller's own decision.
create function public.sync_caller_decide(request uuid, allowed boolean, caller_roles text[], refusal text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare caller public.sync_caller; pending public.sync_authorization_request;
begin
  perform public.sync_lock();
  caller=public.sync_caller_for(request);
  select * into pending from public.sync_authorization_request where id=request;
  if refusal is not null and refusal !~ '^[a-z][a-z_.]{0,63}$' or allowed=(refusal is not null)
    or cardinality(coalesce(caller_roles,'{}'))>64 then
    raise exception 'Sync caller' using errcode='23514',constraint='sync_caller_binding_check';
  end if;
  update public.sync_caller set invocation_run_id=pending.invocation_run_id
    where job_request_id=caller.job_request_id and invocation_run_id is null;
  insert into public.audit_event(at,principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
    resource_kind,resource_id,decision,status,reason)
    values(clock_timestamp(),caller.principal_kind,caller.principal_id,coalesce(caller_roles,'{}'),caller.via,
      case when caller.connection->>'kind'='oauth' then caller.connection->>'id' end,
      case caller.connection->>'kind' when 'session' then caller.connection->>'id' when 'oauth' then caller.connection->>'sessionId' end,
      request,'sync_caller','sync',pending.sync_name,case when allowed then 'allow' else 'deny' end,
      case when allowed then 'ok' else 'forbidden' end,refusal);
end $$;
revoke all on function public.sync_caller_decide(uuid,boolean,text[],text) from public;
--> statement-breakpoint
-- Callers hold addresses and session ids. The retention job deletes each a week
-- after it expires; the audit row keeps the decision.
create function public.sync_caller_prune() returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare deleted integer;
begin
  delete from public.sync_caller where expires_at < clock_timestamp()-interval '7 days';
  get diagnostics deleted=row_count;
  return deleted;
end $$;
revoke all on function public.sync_caller_prune() from public;
--> statement-breakpoint
-- Backups exclude callers' data; pg_dump may lock the table but not read it.
revoke select on public.sync_caller from backup_reader;
grant maintain on public.sync_caller to backup_reader;
grant usage,create on schema public to sync_owner;
grant select,insert,update,delete on public.sync_caller to sync_owner;
grant select,insert on public.job_request to sync_owner;
grant execute on function public.sync_job_args_valid(jsonb,text),public.ops_job_args_valid(text,jsonb,text) to sync_owner;
grant execute on function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text) to api_rw;
grant execute on function public.sync_caller_for(uuid),public.sync_caller_decide(uuid,boolean,text[],text) to api_rw;
grant execute on function public.sync_caller_prune() to jobs_rw;
alter function public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text) owner to sync_owner;
alter function public.sync_caller_for(uuid) owner to sync_owner;
alter function public.sync_caller_decide(uuid,boolean,text[],text) owner to sync_owner;
alter function public.sync_caller_prune() owner to sync_owner;
revoke create on schema public from sync_owner;
