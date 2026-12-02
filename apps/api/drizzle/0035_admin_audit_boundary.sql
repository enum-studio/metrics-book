ALTER TABLE "report_preview" ADD CONSTRAINT "report_preview_digest_check" CHECK ("report_preview"."sha256" = encode(sha256("report_preview"."png"), 'hex'));--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_lifetime_check" CHECK ("session"."expires_at" <= "session"."created_at" + interval '24 hours');--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_impersonation_lifetime_check" CHECK ("session"."impersonated_by" is null or "session"."expires_at" <= "session"."created_at" + interval '15 minutes');--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_ban_reason_check" CHECK (("user"."banned" and "user"."ban_reason" is not null and length(btrim("user"."ban_reason")) > 0) or (not "user"."banned" and "user"."ban_reason" is null));
--> statement-breakpoint
-- These role checks stop API bugs from impersonating or applying access as a non-admin.
-- They cannot stop compromised api_rw: it can insert sessions for any person,
-- and the database cannot distinguish provider-backed sessions from forged ones.
-- Session creation behind access_owner with provider proof is an open decision;
-- Phase 8 does not implement that boundary.
revoke insert,update on public.session from api_rw;
grant insert(id,user_id,token,expires_at,created_at,updated_at,ip_address,user_agent),
  update(expires_at,updated_at,ip_address,user_agent) on public.session to api_rw;
grant update(impersonated_by) on public.session to access_owner;
grant create on schema public to access_owner;
set local role access_owner;
create or replace function public.impersonation_start(actor_session text, target_session text, request uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare context_id uuid;
begin
  perform public.lock_access_state();
  insert into public.access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at)
    select a.user_id,t.user_id,a.id,t.id,least(t.expires_at,a.expires_at,t.created_at+interval '15 minutes',now()+interval '15 minutes')
    from public.session a,public.session t where a.id=actor_session and t.id=target_session
    and a.expires_at > clock_timestamp() and t.expires_at > clock_timestamp()
    and a.impersonated_by is null and t.impersonated_by is null
    and public.access_person(a.user_id)->'roles' ? 'admin'
    and jsonb_array_length(public.access_person(t.user_id)->'roles') > 0
    and not (public.access_person(t.user_id)->'roles' ? 'admin')
    and not exists(select from public.access_impersonation where target_session_id=t.id)
    returning id into context_id;
  if not found then raise insufficient_privilege; end if;
  update public.session t set impersonated_by=i.actor_person_id,expires_at=i.expires_at
    from public.access_impersonation i where i.id=context_id and t.id=i.target_session_id;
  perform public.impersonation_event(context_id,request,jsonb_build_object('action','impersonation_start',
    'resource_kind','person','resource_id',(select target_person_id from public.access_impersonation where id=context_id),
    'decision','allow','status','ok'));
  return context_id;
end $$;
--> statement-breakpoint
create or replace function public.impersonation_record(target_session text, request uuid, event jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare context_id uuid;
begin
  if coalesce(event->>'action','') not in ('browser_operation','browser_context','preferences','get_me',
    'describe','query','query_response','read_query_result','download_query_result','view') then
    raise insufficient_privilege;
  end if;
  select id into strict context_id from public.access_impersonation where target_session_id=target_session
    and ended_at is null and expires_at > clock_timestamp();
  perform public.impersonation_event(context_id,request,event);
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
    end if;
    result=jsonb_build_object('person',jsonb_build_object('id',target_user.id,'banned',operation='suspend'));
  else raise exception 'Unknown change' using errcode='22023'; end if;
  perform public.access_event(person_id,session_id,channel,client,request,'access_' || operation,
    coalesce(assignment.id::text,target_user.id),'allow','ok',prior,coalesce(result->'assignment',result->'person'),actor_roles);
  return result;
end $$;
--> statement-breakpoint
create or replace function public.access_read(person_id text,session_id text,channel text,client text,request uuid,resource_id text) returns void
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare context_id uuid;
begin
  if channel not in ('web','cli') or not exists(select from public.session s join public."user" u on u.id=s.user_id
    where s.id=session_id and u.id=person_id and s.expires_at>clock_timestamp() and not u.banned)
    then raise insufficient_privilege; end if;
  if exists(select from public.access_impersonation where target_session_id=session_id
    and (ended_at is not null or expires_at<=clock_timestamp())) then raise insufficient_privilege; end if;
  select id into context_id from public.access_impersonation where target_session_id=session_id
    and target_person_id=person_id and ended_at is null and expires_at>clock_timestamp();
  if found then
    perform public.impersonation_event(context_id,request,jsonb_build_object('action','access_read',
      'resource_kind','access','resource_id',resource_id,'decision','allow','status','ok'));
  else
    perform public.access_event(person_id,session_id,channel,client,request,'access_read',resource_id,'allow','ok',null,null);
  end if;
end $$;
--> statement-breakpoint
alter function public.access_accept_local_claim(uuid,text) set search_path=pg_catalog,public,pg_temp;
alter function public.access_admit_person(text) set search_path=pg_catalog,public,pg_temp;
alter function public.access_apply(text,text,text,text,uuid,jsonb) set search_path=pg_catalog,public,pg_temp;
alter function public.access_assignment_guard() set search_path=pg_catalog,public,pg_temp;
alter function public.access_event(text,text,text,text,uuid,text,text,text,text,jsonb,jsonb,text[]) set search_path=pg_catalog,public,pg_temp;
alter function public.access_guard_admin() set search_path=pg_catalog,public,pg_temp;
alter function public.access_local_claim(text,text,text,text) set search_path=pg_catalog,public,pg_temp;
alter function public.access_person(text) set search_path=pg_catalog,public,pg_temp;
alter function public.access_person(text,text,boolean,boolean,text[],boolean,boolean) set search_path=pg_catalog,public,pg_temp;
alter function public.access_preview(text) set search_path=pg_catalog,public,pg_temp;
alter function public.access_read(text,text,text,text,uuid,text) set search_path=pg_catalog,public,pg_temp;
alter function public.access_refusal(text,text,text,text,uuid,text,text,text[],text) set search_path=pg_catalog,public,pg_temp;
alter function public.access_write_lock() set search_path=pg_catalog,public,pg_temp;
alter function public.curation_apply(text,text,text,text,uuid,jsonb) set search_path=pg_catalog,public,pg_temp;
alter function public.curation_read(text,text,text,text,uuid,text) set search_path=pg_catalog,public,pg_temp;
alter function public.curation_refusal(text,text,text,text,uuid,text,text,text[],text) set search_path=pg_catalog,public,pg_temp;
alter function public.impersonation_end(uuid,text,uuid) set search_path=pg_catalog,public,pg_temp;
alter function public.impersonation_event(uuid,uuid,jsonb) set search_path=pg_catalog,public,pg_temp;
alter function public.impersonation_record(text,uuid,jsonb) set search_path=pg_catalog,public,pg_temp;
alter function public.impersonation_refusal(uuid,uuid,text) set search_path=pg_catalog,public,pg_temp;
alter function public.impersonation_start(text,text,uuid) set search_path=pg_catalog,public,pg_temp;
alter function public.lock_access_state() set search_path=pg_catalog,public,pg_temp;
reset role;
revoke create on schema public from access_owner;
