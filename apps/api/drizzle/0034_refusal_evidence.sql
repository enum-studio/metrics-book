-- Unproved denial claims remain diagnostics, never attested actor evidence.
grant create on schema public to access_owner;
set local role access_owner;
create or replace function public.access_refusal(person_id text,session_id text,channel text,client text,request uuid,
  outcome text,principal_type text,principal_roles text[],resource_id text) returns void
language plpgsql security definer set search_path=pg_catalog,public as $$
declare context_id uuid; proved boolean=false;
begin
  if session_id is not null and exists(select from public.session where id=session_id) then
    if principal_type <> 'person' or not exists(select from public.session where id=session_id and user_id=person_id)
      then raise insufficient_privilege; end if;
    proved=exists(select from public.session s join public."user" u on u.id=s.user_id
      where s.id=session_id and s.expires_at>clock_timestamp() and not u.banned);
  end if;
  select id into context_id from public.access_impersonation
    where proved and principal_type='person' and target_session_id=session_id and target_person_id=person_id
      and ended_at is null and expires_at > clock_timestamp()
      and exists(select from public.session a join public."user" u on u.id=a.user_id
        where a.id=actor_session_id and u.id=actor_person_id and a.expires_at>clock_timestamp() and not u.banned);
  proved=proved and not exists(select from public.access_impersonation
    where target_session_id=session_id and context_id is null);
  if proved then
    principal_roles=array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'));
  else
    principal_roles='{}'; session_id=null;
  end if;
  if proved and context_id is not null then
    perform public.impersonation_event(context_id,request,jsonb_build_object('action','access_refusal',
      'resource_kind','access','resource_id',resource_id,'decision','deny','status',outcome));
  else
    insert into public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id,reason)
    values(principal_type,person_id,channel,client,session_id,request,'access_refusal','access',resource_id,
      'deny',outcome,principal_roles,case when proved then person_id end,session_id,
      case when not proved then 'unverified_principal' end);
  end if;
end $$;
create or replace function public.curation_refusal(person_id text,session_id text,channel text,client text,request uuid,
  outcome text,principal_type text,principal_roles text[],target text) returns void
language plpgsql security definer set search_path=pg_catalog,public as $$
declare context_id uuid; proved boolean=false;
begin
  if session_id is not null and exists(select from public.session where id=session_id) then
    if principal_type <> 'person' or not exists(select from public.session where id=session_id and user_id=person_id)
      then raise insufficient_privilege; end if;
    proved=exists(select from public.session s join public."user" u on u.id=s.user_id
      where s.id=session_id and s.expires_at>clock_timestamp() and not u.banned);
  end if;
  select id into context_id from public.access_impersonation
    where proved and principal_type='person' and target_session_id=session_id and target_person_id=person_id
      and ended_at is null and expires_at > clock_timestamp()
      and exists(select from public.session a join public."user" u on u.id=a.user_id
        where a.id=actor_session_id and u.id=actor_person_id and a.expires_at>clock_timestamp() and not u.banned);
  proved=proved and not exists(select from public.access_impersonation
    where target_session_id=session_id and context_id is null);
  if proved then
    principal_roles=array(select jsonb_array_elements_text(public.access_person(person_id)->'roles'));
  else
    principal_roles='{}'; session_id=null;
  end if;
  if proved and context_id is not null then
    perform public.impersonation_event(context_id,request,jsonb_build_object('action','access_curation_refusal',
      'resource_kind','access','resource_id',target,'decision','deny','status',outcome));
  else
    insert into public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id,reason)
    values(principal_type,person_id,channel,client,session_id,request,'access_curation_refusal','access',target,
      'deny',outcome,principal_roles,case when proved then person_id end,session_id,
      case when not proved then 'unverified_principal' end);
  end if;
end $$;
reset role;
revoke create on schema public from access_owner;
