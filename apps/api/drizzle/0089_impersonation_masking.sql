-- An impersonated data request records which policy tags it saw in the clear
-- and which masked, in audit_event.after as {unmasked, masked}, as every other
-- data request does (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
-- decision 3). Only those two string arrays are copied.
grant create on schema public to access_owner;
set local role access_owner;
create or replace function public.impersonation_event(context_id uuid, request uuid, event jsonb) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp as $$
  insert into public.audit_event(principal_kind,principal_id,via,session_id,request_id,action,
    resource_kind,resource_id,decision,status,reason,roles,actor_person_id,actor_session_id,impersonation_id,
    dataset,metrics,aql_hash,sql_hash,rows,bytes,duration_ms,error,"after")
  select 'person',i.target_person_id,'browser',i.target_session_id,request,event->>'action',
    event->>'resource_kind',event->>'resource_id',event->>'decision',event->>'status',event->>'reason',
    array(select jsonb_array_elements_text(public.access_person(i.target_person_id)->'roles')),
    i.actor_person_id,i.actor_session_id,i.id,event->>'dataset',
    case when jsonb_typeof(event->'metrics')='array' then array(select jsonb_array_elements_text(event->'metrics')) end,
    event->>'aql_hash',event->>'sql_hash',(event->>'rows')::bigint,(event->>'bytes')::bigint,
    (event->>'duration_ms')::integer,event->>'error',
    case when jsonb_typeof(event->'masking')='object' then jsonb_build_object(
      'unmasked',to_jsonb(array(select jsonb_array_elements_text(event->'masking'->'unmasked'))),
      'masked',to_jsonb(array(select jsonb_array_elements_text(event->'masking'->'masked')))) end
  from public.access_impersonation i where i.id=context_id
$$;
--> statement-breakpoint
revoke all on function public.impersonation_event(uuid,uuid,jsonb) from public;
reset role;
revoke create on schema public from access_owner;
