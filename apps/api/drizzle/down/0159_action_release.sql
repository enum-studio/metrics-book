-- Reverses 0159. The earlier sender knows no release, so one that waits for it ends
-- here: it must not leave unasked.
update public.action_send set status='failed',reason='access_changed',finished_at=clock_timestamp()
  where status='pending' and needs_release;
--> statement-breakpoint
drop function public.action_send_release_refuse(uuid,timestamptz);
--> statement-breakpoint
drop function public.action_send_release(uuid,timestamptz);
--> statement-breakpoint
drop function public.action_send_release_wanted();
--> statement-breakpoint
drop function public.action_send_next();
--> statement-breakpoint
drop function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean);
--> statement-breakpoint
grant execute on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer) to api_rw;
--> statement-breakpoint
create or replace function public.action_send_take(send uuid,connection_name text,operation_name text,digest text,expected_operation_digest text) returns public.action_send
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare pending public.action_send; authorized public.action_send_grant; observed timestamptz;
begin
  select * into pending from public.action_send where id=send and status='pending' for update;
  if not found then return null; end if;
  select * into authorized from public.action_send_grant where send_id=send for update;
  observed=clock_timestamp();
  if not found or authorized.consumed_at is not null or
    (authorized.connection,authorized.operation,authorized.body_digest,authorized.operation_digest) is distinct from (connection_name,operation_name,digest,expected_operation_digest) then
    return null;
  end if;
  if authorized.expires_at <= observed then
    update public.action_send set status='failed',reason='grant_expired',finished_at=observed where id=send;
    return null;
  end if;
  -- The API decided with the access the caller had then. A person's send leaves
  -- only while they are not suspended, still hold every role they had, have the
  -- same row attributes, and nobody ended the sign-in they asked with. An
  -- account's leaves only while the key it asked with is not revoked. A send that
  -- waited through the upgrade to this version ends, since nothing says these. The 5
  -- seconds forgive the clocks' difference, as a request does (auth/revocation.ts).
  if (pending.requested_by_kind='person' and (
    not exists(select from public."user" u where u.id=pending.requested_by and not u.banned)
    or not coalesce((select e.roles from public.audit_event e where e.id=authorized.audit_id)
      <@ array(select jsonb_array_elements_text(public.access_person(pending.requested_by)->'roles')),false)
    or authorized.caller_attributes is distinct from public.access_person(pending.requested_by)->'attributes'
    or authorized.asked_at is null
    or exists(select from public.oauth_revocation r join public.audit_event e on e.id=authorized.audit_id
      where r.user_id=pending.requested_by and r.revoked_at >= authorized.asked_at - interval '5 seconds'
        and (r.client_id is null or (r.client_id=e.client_id and (r.session_id is null or r.session_id=e.session_id))))
  )) or (pending.requested_by_kind='service_account' and not exists(
    select from public.service_account_key k where k.client_id='sa:'||pending.requested_by
      and k.revoked_at is null and authorized.caller_key='key_pair:'||k.kid
    union all
    select from public.service_account_api_key k where k.account=pending.requested_by
      and k.revoked_at is null and authorized.caller_key='api_key:'||k.id::text
  )) then
    update public.action_send set status='failed',reason='access_changed',finished_at=observed where id=send;
    return null;
  end if;
  update public.action_send_grant set consumed_at=observed where send_id=send;
  update public.action_send set status='sending',started_at=observed where id=send returning * into pending;
  return pending;
end $$;
--> statement-breakpoint
drop function public.action_send_held(uuid);
--> statement-breakpoint
alter table public.action_send drop column needs_release, drop column release_wanted_at,
  drop column released_until, drop column requested_attributes;
