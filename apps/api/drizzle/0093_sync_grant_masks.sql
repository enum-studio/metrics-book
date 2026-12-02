-- A sync grant records, per column, the mask the sender applies before a row
-- is formatted or sent (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
-- decision 5). A column the grant does not name is sent in the clear. Only the
-- API writes it, through sync_decide; jobs reads it with sync_poll and cannot
-- change it. `deny` is never a grant mask: such a sync is refused instead.
-- A grant names at most 128 fields (sync_grant_scope_check), and the longest
-- entry, a 63-character name with a 31-digit round step, renders in 133 bytes,
-- so 32 KiB holds the masks of every grant.
create function public.sync_masks_valid(masks jsonb, granted text[]) returns boolean
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select coalesce(jsonb_typeof(masks)='object' and octet_length(masks::text)<=32768
    and not exists(select from jsonb_each(masks) as entry(column_name,spec)
      where not (entry.column_name=any(granted))
        or jsonb_typeof(entry.spec)!='object'
        or entry.spec - array['mask','round_step'] != '{}'::jsonb
        or coalesce(entry.spec->>'mask','') not in ('sha256','sha256_number','round','null','constant','last4','year')
        or case when entry.spec->>'mask'='round'
          then jsonb_typeof(entry.spec->'round_step') is distinct from 'number'
            or (entry.spec->>'round_step') !~ '^[1-9][0-9]{0,30}$'
          else entry.spec ? 'round_step' end),false)
$$;
revoke all on function public.sync_masks_valid(jsonb,text[]) from public;
grant execute on function public.sync_masks_valid(jsonb,text[]) to sync_owner;
--> statement-breakpoint
ALTER TABLE "sync_grant" ADD COLUMN "masks" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_grant" ADD CONSTRAINT "sync_grant_masks_check" CHECK (public.sync_masks_valid("sync_grant"."masks","sync_grant"."fields"));--> statement-breakpoint
ALTER TABLE "sync_authorization_request" ADD COLUMN "refusal" jsonb;--> statement-breakpoint
ALTER TABLE "sync_authorization_request" ADD CONSTRAINT "sync_request_refusal_check" CHECK ("sync_authorization_request"."refusal" is null or ("sync_authorization_request"."completed_at" is not null and jsonb_typeof("sync_authorization_request"."refusal")='object' and "sync_authorization_request"."refusal" - array['code','field','value'] = '{}'::jsonb and coalesce("sync_authorization_request"."refusal"->>'code','') in ('sync.unmask_refused','sync.field_denied','sync.key_masked') and jsonb_typeof("sync_authorization_request"."refusal"->'field')='string' and length("sync_authorization_request"."refusal"->>'field') <= 256 and jsonb_typeof("sync_authorization_request"."refusal"->'value')='string' and length("sync_authorization_request"."refusal"->>'value') <= 256));--> statement-breakpoint
-- sync_decide takes the grant's masks and the masking decision; the decision
-- goes on the sync's audit row as {unmasked, masked}, like every data request.
-- A policy tag refusal (sync.unmask_refused, sync.field_denied, sync.key_masked)
-- goes on the refused audit row and the request as `refusal` {code, field,
-- value}, which jobs reads back through sync_refusal to report it.
drop function public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb);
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
      or coalesce(refusal->>'code','') not in ('sync.unmask_refused','sync.field_denied','sync.key_masked')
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
-- The policy tag refusal of one admitted request, for jobs to report with its
-- code, the tag and a suggestion instead of a bare sync.unavailable. A bounded
-- lookup by the admitted UUID, of that request's refusal only.
create function public.sync_refusal(request uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select pending.refusal from public.sync_authorization_request as pending
    where pending.id=request and pending.completed_at is not null
$$;
revoke all on function public.sync_refusal(uuid) from public;
grant execute on function public.sync_refusal(uuid) to sync_grant_consumer;
alter function public.sync_refusal(uuid) owner to sync_owner;
--> statement-breakpoint
-- A send grant carries the same masks as its invocation's read grant, as it
-- carries the same fields, origin and limits: masks never change mid-delivery.
drop function public.sync_consume(uuid);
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
      or (pending.sync_name,pending.source_run_id,pending.definition_digest,authorized.principal,authorized.fields,authorized.origin,authorized.manifest_digest,authorized.limits,authorized.masks)
        is distinct from (initial_request.sync_name,initial_request.source_run_id,initial_request.definition_digest,initial.principal,initial.fields,initial.origin,initial.manifest_digest,initial.limits,initial.masks)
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
alter function public.sync_consume(uuid) owner to sync_owner;
revoke create on schema public from sync_owner;
