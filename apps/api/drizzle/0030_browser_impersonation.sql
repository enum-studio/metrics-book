ALTER TABLE "access_impersonation" DROP CONSTRAINT "access_impersonation_actor_session_id_session_id_fk";
--> statement-breakpoint
ALTER TABLE "access_impersonation" DROP CONSTRAINT "access_impersonation_target_session_id_session_id_fk";
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "impersonated_by" text;--> statement-breakpoint
-- Keep context history after sessions are revoked. It is evidence, not a credential.
grant create on schema public to access_owner;
set local role access_owner;
create function public.impersonation_event(context_id uuid, request uuid, event jsonb) returns void
language sql security definer set search_path = pg_catalog, public as $$
  insert into public.audit_event(principal_kind,principal_id,via,session_id,request_id,action,
    resource_kind,resource_id,decision,status,reason,roles,actor_person_id,actor_session_id,impersonation_id,
    dataset,metrics,aql_hash,sql_hash,rows,bytes,duration_ms,error)
  select 'person',i.target_person_id,'browser',i.target_session_id,request,event->>'action',
    event->>'resource_kind',event->>'resource_id',event->>'decision',event->>'status',event->>'reason',
    array(select jsonb_array_elements_text(public.access_person(i.target_person_id)->'roles')),
    i.actor_person_id,i.actor_session_id,i.id,event->>'dataset',
    case when jsonb_typeof(event->'metrics')='array' then array(select jsonb_array_elements_text(event->'metrics')) end,
    event->>'aql_hash',event->>'sql_hash',(event->>'rows')::bigint,(event->>'bytes')::bigint,
    (event->>'duration_ms')::integer,event->>'error'
  from public.access_impersonation i where i.id=context_id
$$;
revoke all on function public.impersonation_event(uuid,uuid,jsonb) from public;
--> statement-breakpoint
create function public.impersonation_start(actor_session text, target_session text, request uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public as $$
declare context_id uuid;
begin
  perform public.lock_access_state();
  insert into public.access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at)
    select a.user_id,t.user_id,a.id,t.id,least(t.expires_at,a.expires_at,now()+interval '900 seconds')
    from public.session a,public.session t where a.id=actor_session and t.id=target_session
    and a.expires_at > clock_timestamp() and t.expires_at > clock_timestamp()
    and a.impersonated_by is null and t.impersonated_by=a.user_id
    returning id into strict context_id;
  perform public.impersonation_event(context_id,request,jsonb_build_object('action','impersonation_start',
    'resource_kind','person','resource_id',(select target_person_id from public.access_impersonation where id=context_id),
    'decision','allow','status','ok'));
  return context_id;
end $$;
revoke all on function public.impersonation_start(text,text,uuid) from public;
--> statement-breakpoint
create function public.impersonation_end(context_id uuid, reason text, request uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  perform public.lock_access_state();
  update public.access_impersonation set ended_at=clock_timestamp(),end_reason=reason where id=context_id and ended_at is null;
  if found then
    perform public.impersonation_event(context_id,request,jsonb_build_object('action','impersonation_end',
      'resource_kind','person','resource_id',context_id,'decision','allow','status','ok','reason',reason));
  end if;
end $$;
revoke all on function public.impersonation_end(uuid,text,uuid) from public;
--> statement-breakpoint
create function public.impersonation_record(target_session text, request uuid, event jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare context_id uuid;
begin
  if starts_with(event->>'action','access_') or starts_with(event->>'action','impersonation_') then
    raise insufficient_privilege;
  end if;
  select id into strict context_id from public.access_impersonation where target_session_id=target_session
    and ended_at is null and expires_at > clock_timestamp();
  perform public.impersonation_event(context_id,request,event);
end $$;
revoke all on function public.impersonation_record(text,uuid,jsonb) from public;
grant execute on function public.impersonation_start(text,text,uuid), public.impersonation_end(uuid,text,uuid),
  public.impersonation_record(text,uuid,jsonb) to api_rw;
reset role;
revoke create on schema public from access_owner;

--> statement-breakpoint
grant create on schema public to access_owner;
set local role access_owner;
create or replace function public.access_apply(person_id text, session_id text, channel text, client text,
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
reset role;
revoke create on schema public from access_owner;

--> statement-breakpoint
grant create on schema public to access_owner;
set local role access_owner;
create function public.impersonation_refusal(context_id uuid, request uuid, operation text) returns void
language sql security definer set search_path = pg_catalog, public as $$
  select public.impersonation_event(context_id,request,jsonb_build_object('action','impersonation_refusal',
    'resource_kind','operation','resource_id',operation,'decision','deny','status','access.impersonation_read_only'))
$$;
revoke all on function public.impersonation_refusal(uuid,uuid,text) from public;
grant execute on function public.impersonation_refusal(uuid,uuid,text) to api_rw;
reset role;
revoke create on schema public from access_owner;
