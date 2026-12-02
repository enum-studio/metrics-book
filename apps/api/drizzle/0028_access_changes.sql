ALTER TABLE "audit_event" DROP CONSTRAINT "audit_event_via_check";--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_via_check" CHECK ("audit_event"."via" in ('browser', 'mcp', 'api', 'cli', 'download_link', 'web'));
--> statement-breakpoint
create function public.access_person(person_id text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  with matches as (
    select a.* from public.access_assignment a join public."user" u on u.id=person_id
    where not u.banned and a.state='active'
      and public.access_matches(a,u.email,u.provider,u.email_verified_at_sign_in,u.domain_verified,u.groups)
  ), roles as (select distinct unnest(roles) role from matches),
  attributes as (select e.key, jsonb_agg(distinct v.value) vals from matches,
    lateral jsonb_each(attributes) e, lateral jsonb_array_elements(e.value) v group by e.key),
  empty_attributes as (select distinct e.key from matches,lateral jsonb_each(attributes) e)
  select jsonb_build_object('roles',coalesce((select jsonb_agg(role order by role) from roles),'[]'),
    'attributes',coalesce((select jsonb_object_agg(e.key,coalesce(a.vals,'[]'))
      from empty_attributes e left join attributes a using(key)),'{}'))
$$;
revoke all on function public.access_person(text) from public;
--> statement-breakpoint
-- This helper is private to the narrow functions; callers cannot invent successful access history.
create function public.access_event(person_id text, session_id text, channel text, client text,
  request uuid, operation text, target text, decision text, outcome text, prior jsonb, result jsonb, decision_roles text[] default null) returns void
language sql security definer set search_path = pg_catalog, public as $$
  insert into public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,
    action,resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id,"before","after")
  values('person',person_id,channel,client,session_id,request,operation,'access',target,decision,outcome,
    coalesce(decision_roles,array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'))),
    person_id,session_id,prior,result)
$$;
revoke all on function public.access_event(text,text,text,text,uuid,text,text,text,text,jsonb,jsonb,text[]) from public;
--> statement-breakpoint
create function public.access_refusal(person_id text, session_id text, channel text, client text,
  request uuid, outcome text, principal_type text, principal_roles text[]) returns void
language sql security definer set search_path = pg_catalog, public as $$
  insert into public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,
    action,resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id)
  values(principal_type,person_id,channel,client,session_id,request,'access_refusal','access','change','deny',outcome,
    principal_roles,case when principal_type='person' then person_id end,
    case when principal_type='person' then session_id end)
$$;
revoke all on function public.access_refusal(text,text,text,text,uuid,text,text,text[]) from public;
--> statement-breakpoint
create function public.access_apply(person_id text, session_id text, channel text, client text,
  request uuid, change jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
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
    select * into assignment from public.access_assignment where id=(change->>'id')::uuid;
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
      update public.access_impersonation set ended_at=clock_timestamp(),end_reason='access_revocation'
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
revoke all on function public.access_apply(text,text,text,text,uuid,jsonb) from public;
--> statement-breakpoint
create function public.access_read(person_id text, session_id text, channel text, client text, request uuid) returns void
language sql security definer set search_path = pg_catalog, public as $$
  select public.access_event(person_id,session_id,channel,client,request,'access_read','assignments','allow','ok',null,null)
$$;
revoke all on function public.access_read(text,text,text,text,uuid) from public;
--> statement-breakpoint
grant select(user_id) on public.oauth_refresh_token, public.oauth_access_token, public.device_code to access_owner;
grant select(value) on public.verification to access_owner;
grant update(expires_at) on public.session to access_owner;
grant create on schema public to access_owner;
alter function public.access_read(text,text,text,text,uuid) owner to access_owner;
alter function public.access_person(text) owner to access_owner;
alter function public.access_event(text,text,text,text,uuid,text,text,text,text,jsonb,jsonb,text[]) owner to access_owner;
alter function public.access_refusal(text,text,text,text,uuid,text,text,text[]) owner to access_owner;
alter function public.access_apply(text,text,text,text,uuid,jsonb) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.access_read(text,text,text,text,uuid), public.access_person(text), public.access_refusal(text,text,text,text,uuid,text,text,text[]), public.access_apply(text,text,text,text,uuid,jsonb) to api_rw;
reset role;
--> statement-breakpoint
create function public.access_admit_person(person_id text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public as $$
declare claim public.access_assignment; person public."user";
begin
  perform public.lock_access_state();
  select * into person from public."user" where id=person_id;
  for claim in select * from public.access_assignment a where a.state='pending'
    and a.expires_at > clock_timestamp() and person.email_verified_at_sign_in
    and public.access_fold(a.email)=public.access_fold(person.email) and a.provider=person.provider
    order by (a.claim_kind='recovery') desc loop
    if claim.claim_kind in ('local','recovery') then
      perform public.access_accept_local_claim(claim.id,person.id);
    elsif not person.banned then
      update public.access_assignment set state='active',accepted_at=clock_timestamp(),accepted_user_id=person.id,
        revision=revision+1 where id=claim.id and state='pending' and expires_at > clock_timestamp();
      if found then
        perform public.access_event(person.id,null,'web',null,gen_random_uuid(),'access_accept',claim.id::text,'allow','ok',to_jsonb(claim),
          (select to_jsonb(a) from public.access_assignment a where id=claim.id));
      end if;
    end if;
  end loop;
  return jsonb_array_length(public.access_person(person_id)->'roles') > 0;
end $$;
revoke all on function public.access_admit_person(text) from public;
grant create on schema public to access_owner;
alter function public.access_admit_person(text) owner to access_owner;
revoke create on schema public from access_owner;
set local role access_owner;
grant execute on function public.access_admit_person(text) to api_rw;
reset role;
