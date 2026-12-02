-- Readiness replays this on existing volumes before dependent services migrate.
-- Only the local PostgreSQL superuser provisions roles; runtime keeps no CREATEROLE.
set lock_timeout = '1s';
set statement_timeout = '2s';
do $$
begin
  perform pg_advisory_xact_lock(hashtextextended('metrics_book.provision.access_owner', 0));
  if not exists(select from pg_roles where rolname='access_owner') then
    create role access_owner nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  if exists(select from pg_roles where rolname='access_owner' and (
    rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole
    or rolreplication or rolbypassrls or rolconnlimit <> -1
    or rolvaliduntil is not null or rolconfig is not null
  )) or exists(select from pg_db_role_setting where setrole='access_owner'::regrole)
    or exists(select from pg_auth_members where member='access_owner'::regrole)
    or exists(select from pg_auth_members where roleid='access_owner'::regrole
      and member <> 'migrator'::regrole) then
    raise exception 'Incompatible access_owner role' using errcode='42501';
  end if;
  if not exists(select from pg_auth_members where roleid='access_owner'::regrole
    and member='migrator'::regrole) then
    grant access_owner to migrator with admin false, inherit false, set true;
  end if;
  if exists(select from pg_auth_members where roleid='access_owner'::regrole
    and member='migrator'::regrole and (admin_option or inherit_option or not set_option)) then
    raise exception 'Incompatible access_owner membership' using errcode='42501';
  end if;
end $$;
