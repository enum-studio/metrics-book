grant create on schema public to access_owner;
set local role access_owner;
create or replace function public.access_guard_admin() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if (select initialized from public.access_state where id) and not public.access_has_anchor() then
    raise exception 'The last direct admin must remain' using errcode='23514', constraint='access_last_admin_check';
  end if;
  if tg_table_name='audit_event' then
    if new.actor_person_id=new.resource_id then
      raise exception 'Another admin must suspend you' using errcode='23514', constraint='access_self_suspend_check';
    end if;
  end if;
  return null;
end $$;
grant execute on function public.access_guard_admin() to migrator;
reset role;
revoke create on schema public from access_owner;
--> statement-breakpoint
-- The reserved event carries the actor after suspension has removed sessions.
-- Deferral rolls back the ban, credential revocations and success audit together.
create constraint trigger access_self_suspend_check after insert on public.audit_event
  deferrable initially deferred for each row when (new.action='access_suspend')
  execute function public.access_guard_admin();
set local role access_owner;
revoke execute on function public.access_guard_admin() from migrator;
reset role;
