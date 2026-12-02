-- Roll the code back first, then run this as the migrator in one transaction
-- (psql --single-transaction). It refuses while a record exists: records are
-- data people wrote, and this would lose them.
do $$ begin
  if exists(select from public.record) then
    raise exception 'Records would be lost' using errcode='55000';
  end if;
end $$;
drop trigger record_reserved_audit on public.audit_event;
drop function public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb);
drop table public.record_version;
drop table public.record;
drop table public.record_type;
drop function public.record_audit_guard();
drop function public.record_insert_only();
drop function public.record_target_check();
drop function public.record_version_check();
drop function public.record_fields_problem(text,jsonb);
drop function public.record_refuse(jsonb);
delete from drizzle.__drizzle_migrations where created_at=1795522880002;
