-- Reverses 0132: impersonation_record refuses link_query rows again.
grant create on schema public to access_owner;
set local role access_owner;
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
reset role;
revoke create on schema public from access_owner;
