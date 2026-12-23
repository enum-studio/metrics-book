ALTER TABLE "oauth_revocation" ALTER COLUMN "client_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "action_send_grant" ADD COLUMN "asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "action_send_grant" ADD COLUMN "caller_attributes" jsonb;--> statement-breakpoint
ALTER TABLE "action_send_grant" ADD COLUMN "caller_key" text;--> statement-breakpoint
ALTER TABLE "password_link" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "password_link" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "oauth_revocation" ADD CONSTRAINT "oauth_revocation_scope_check" CHECK ("oauth_revocation"."client_id" is not null or "oauth_revocation"."session_id" is null);
--> statement-breakpoint
-- A link ends with the grant it was made with (docs/decisions/password_sign_in.md):
-- when somebody revokes that grant, or its maker signs out everywhere, sets a new
-- password or is suspended. It does not work while its maker holds no role. The
-- hour of the grant running out ends no link.
grant select, insert(user_id) on public.oauth_revocation to access_owner;
--> statement-breakpoint
grant create on schema public to access_owner;
--> statement-breakpoint
set local role access_owner;
--> statement-breakpoint
create function public.password_link_live(link public.password_link) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp as $$
  select link.used_at is null and link.revoked_at is null and link.expires_at > clock_timestamp()
    -- The operator who prints a link on the server is no person here.
    and ((link.session_id is null and not exists(select from public."user" u where u.id=link.created_by))
      or jsonb_array_length(public.access_person(link.created_by)->'roles') > 0)
    and not exists(select from public.oauth_revocation r
      where r.user_id=link.created_by and r.revoked_at >= link.created_at
        and (r.client_id is null
          or (r.client_id=link.client_id and (r.session_id is null or r.session_id=link.session_id))))
$$;
--> statement-breakpoint
revoke all on function public.password_link_live(public.password_link) from public;
--> statement-breakpoint
create or replace function public.password_link_issue(person_id text, session_id text, channel text, client text,
  request uuid, address text, digest bytea) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare folded text=public.access_fold(address); issued timestamptz; revoked integer; link public.password_link;
  actor_roles text[]; held text;
begin
  perform public.lock_access_state();
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
      where s.id=session_id and u.id=person_id and s.expires_at > clock_timestamp() and not u.banned)
    or exists(select from public.access_impersonation where target_session_id=session_id)
  then raise exception 'Live original person session required' using errcode='42501'; end if;
  actor_roles=array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'));
  select provider into held from public."user" where public.access_fold(email)=folded;
  if held is not null and held <> 'password' then
    raise exception 'Address signs in with another provider' using errcode='23514', constraint='password_link_other_provider';
  end if;
  if not exists(select from public.access_assignment a where a.email is not null and a.provider='password'
      and public.access_fold(a.email)=folded
      and (a.state='active' or (a.state='pending' and a.expires_at > clock_timestamp()))) then
    raise exception 'No password assignment names this address' using errcode='23514', constraint='password_link_no_assignment';
  end if;
  issued=clock_timestamp();
  update public.password_link set revoked_at=issued where email=folded and used_at is null and revoked_at is null;
  get diagnostics revoked = row_count;
  insert into public.password_link(email,token_digest,created_by,created_at,expires_at,client_id,session_id)
    values(folded,digest,person_id,issued,issued+interval '24 hours',client,session_id) returning * into link;
  perform public.access_event(person_id,session_id,channel,client,request,'password_link_issue',folded,'allow','ok',null,
    jsonb_build_object('link_id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked),actor_roles);
  return jsonb_build_object('id',link.id,'email',folded,'expires_at',link.expires_at,'revoked_links',revoked);
end $$;
--> statement-breakpoint
create or replace function public.password_link_email(digest bytea) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select l.email from public.password_link l where l.token_digest=digest and public.password_link_live(l)
$$;
--> statement-breakpoint
create or replace function public.password_link_redeem(digest bytea, person_id text, hash text, request uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare link public.password_link; person public."user"; replaced boolean;
begin
  perform public.lock_access_state();
  select * into link from public.password_link where token_digest=digest for update;
  if not found or not public.password_link_live(link) then
    raise exception 'The link is expired, used or replaced' using errcode='23514', constraint='password_link_unusable';
  end if;
  select * into person from public."user" where id=person_id;
  if not found or person.provider <> 'password' or public.access_fold(person.email) <> link.email then
    raise exception 'The link names another person' using errcode='23514', constraint='password_link_person_check';
  end if;
  -- Access removed after the link was issued ends the link's use too.
  if not exists(select from public.access_assignment a where a.email is not null and a.provider='password'
      and public.access_fold(a.email)=link.email
      and (a.state='active' or (a.state='pending' and a.expires_at > clock_timestamp()))) then
    raise exception 'No password assignment names this address' using errcode='23514', constraint='password_link_no_assignment';
  end if;
  update public.password_link set used_at=clock_timestamp() where id=link.id;
  replaced=exists(select from public.password_credential where user_id=person_id);
  insert into public.password_credential(user_id,password_hash) values(person_id,hash)
    on conflict(user_id) do update set password_hash=excluded.password_hash, set_at=clock_timestamp();
  perform public.access_event(person_id,null,'web',null,request,'password_set',link.email,'allow','ok',null,
    jsonb_build_object('link_id',link.id,'email',link.email,'replaced',replaced),null);
  return jsonb_build_object('link_id',link.id,'email',link.email,'replaced',replaced);
end $$;
--> statement-breakpoint
create or replace function public.access_apply(person_id text, session_id text, channel text, client text,
  request uuid, change jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare operation text=change->>'kind'; prior jsonb; result jsonb;
  assignment public.access_assignment; target_user public."user"; address_user public."user";
  actor_roles text[];
begin
  perform public.lock_access_state();
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
      where s.id=session_id and u.id=person_id and s.expires_at > clock_timestamp() and not u.banned)
    or exists(select from public.access_impersonation where target_session_id=session_id)
  then raise exception 'Live original person session required' using errcode='42501'; end if;
  actor_roles=array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'));
  if not ('admin'=any(actor_roles)) then raise insufficient_privilege; end if;
  if operation='create' then
    select * into assignment from public.access_assignment where state='pending' and claim_kind='ordinary'
      and provider=change->>'provider' and public.access_fold(email)=public.access_fold(change->>'email')
      and expires_at <= clock_timestamp();
    if found then
      update public.access_assignment set state='revoked',revoked_at=clock_timestamp(),revision=revision+1 where id=assignment.id;
      perform public.access_event(person_id,session_id,channel,client,request,'access_expire',assignment.id::text,'allow','ok',to_jsonb(assignment),null);
    end if;
    select * into address_user from public."user" where email_verified_at_sign_in
      and provider=change->>'provider' and public.access_fold(email)=public.access_fold(change->>'email');
    insert into public.access_assignment(email,domain,idp_group,provider,roles,attributes,created_by,state,expires_at,accepted_user_id,accepted_at)
      values(change->>'email',change->>'domain',change->>'idp_group',change->>'provider',
        array(select jsonb_array_elements_text(change->'roles')),change->'attributes',person_id,
        case when change->>'email' is not null and address_user.id is null then 'pending' else 'active' end,
        case when change->>'email' is not null and address_user.id is null then now()+interval '7 days' end,
        address_user.id,case when address_user.id is not null then clock_timestamp() end) returning * into assignment;
    result=jsonb_build_object('assignment',to_jsonb(assignment) || jsonb_build_object('revision',assignment.revision::text));
  elsif operation in ('update','revoke') then
    select * into assignment from public.access_assignment where id=(change->>'id')::uuid and claim_kind='ordinary';
    if not found then raise exception 'Unavailable' using errcode='P0002'; end if;
    prior=to_jsonb(assignment);
    if not (operation='revoke' and assignment.state='revoked') then
      if assignment.revision <> (change->>'revision')::bigint then
        raise exception 'Revision changed' using errcode='23514',constraint='access_revision_check'; end if;
      if assignment.state='revoked' then raise exception 'Unavailable' using errcode='P0002'; end if;
      if operation='revoke' then
        update public.access_assignment set state='revoked',revoked_at=clock_timestamp(),revision=revision+1 where id=assignment.id returning * into assignment;
      else
        update public.access_assignment set roles=array(select jsonb_array_elements_text(change->'roles')),
          attributes=change->'attributes',revision=revision+1 where id=assignment.id returning * into assignment;
      end if;
    end if;
    result=jsonb_build_object('assignment',to_jsonb(assignment) || jsonb_build_object('revision',assignment.revision::text));
  elsif operation in ('suspend','unsuspend') then
    select * into target_user from public."user" where id=change->>'person_id';
    if not found then raise exception 'Unavailable' using errcode='P0002'; end if;
    prior=jsonb_build_object('id',target_user.id,'banned',target_user.banned,'ban_reason',target_user.ban_reason);
    update public."user" set banned=(operation='suspend'),ban_reason=case when operation='suspend' then change->>'reason' end
      where id=target_user.id and banned is distinct from (operation='suspend');
    if operation='suspend' then
      perform public.impersonation_end(id,'access_revocation',request) from public.access_impersonation
        where ended_at is null and (actor_person_id=target_user.id or target_person_id=target_user.id);
      update public.session set expires_at=clock_timestamp() where id in
        (select target_session_id from public.access_impersonation where actor_person_id=target_user.id or target_person_id=target_user.id);
      delete from public.oauth_access_token where user_id=target_user.id;
      delete from public.oauth_refresh_token where user_id=target_user.id;
      delete from public.device_code where user_id=target_user.id;
      delete from public.verification where value like '{"type":"authorization_code",%'
        and (case when value like '{"type":"authorization_code",%' then value::jsonb end)->>'userId'=target_user.id;
      update public.session set expires_at=clock_timestamp() where user_id=target_user.id;
      delete from public.session s where user_id=target_user.id and not exists
        (select from public.access_impersonation where actor_session_id=s.id or target_session_id=s.id);
      -- Giving access back later brings no unused link and no waiting send back.
      insert into public.oauth_revocation(user_id) values(target_user.id);
    end if;
    result=jsonb_build_object('person',jsonb_build_object('id',target_user.id,'banned',operation='suspend'));
  else raise exception 'Unknown change' using errcode='22023'; end if;
  perform public.access_event(person_id,session_id,channel,client,request,'access_' || operation,
    coalesce(assignment.id::text,target_user.id),'allow','ok',prior,coalesce(result->'assignment',result->'person'),actor_roles);
  return result;
end $$;
--> statement-breakpoint
reset role;
--> statement-breakpoint
revoke create on schema public from access_owner;
--> statement-breakpoint
-- The API says when the request came, a person's row attributes and an account's
-- key, so that taking the send can compare them with what holds then.
revoke execute on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[]) from api_rw;
--> statement-breakpoint
create function public.action_send_enqueue(action_name text,connection_name text,operation_name text,
  entity text,checked_fields jsonb,caller_kind text,caller_id text,caller_roles text[],caller_via text,
  caller_client text,caller_session text,request uuid,dataset_name text,declared_fields jsonb,declared_operation_digest text,
  declared_entity text,declared_key text,declared_datasets text[],
  asked timestamptz,attributes jsonb,credential_key text) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare send uuid;
begin
  send=public.action_send_enqueue(action_name,connection_name,operation_name,entity,checked_fields,caller_kind,caller_id,
    caller_roles,caller_via,caller_client,caller_session,request,dataset_name,declared_fields,declared_operation_digest,
    declared_entity,declared_key,declared_datasets);
  update public.action_send_grant g set asked_at=least(asked,g.issued_at),caller_attributes=attributes,caller_key=credential_key
    where g.send_id=send;
  return send;
end $$;
--> statement-breakpoint
revoke all on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text) from public;
--> statement-breakpoint
grant execute on function public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text) to api_rw;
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
