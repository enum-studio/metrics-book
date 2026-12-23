-- Cluster administration only. App grants belong to the app grant migration.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '5s';

do $$
begin
  if not (select rolsuper from pg_roles where rolname = current_user) then
    raise exception 'Sync roles require reviewed cluster administration' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('metrics_book.provision.sync_roles', 0));

  if not exists(select from pg_roles where rolname='sync_owner') then
    create role sync_owner nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  if exists(select from pg_roles where rolname='sync_owner' and (
    rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole
    or rolreplication or rolbypassrls or rolconnlimit <> -1
    or rolvaliduntil is not null or rolconfig is not null
  )) or exists(select from pg_db_role_setting where setrole='sync_owner'::regrole)
    or exists(select from pg_auth_members where member='sync_owner'::regrole)
    or exists(select from pg_auth_members where roleid='sync_owner'::regrole
      and member <> 'migrator'::regrole) then
    raise exception 'Incompatible sync_owner role' using errcode='42501';
  end if;
  if not exists(select from pg_auth_members where roleid='sync_owner'::regrole
    and member='migrator'::regrole) then
    grant sync_owner to migrator with admin false, inherit false, set true;
  end if;
  if exists(select from pg_auth_members where roleid='sync_owner'::regrole
    and member='migrator'::regrole and (admin_option or inherit_option or not set_option)) then
    raise exception 'Incompatible sync_owner membership' using errcode='42501';
  end if;

  -- The owner of request_chain, the one way the API starts a chain
  -- (docs/specs/2026-12-18-run-now.md, S5), under the same rules as sync_owner.
  if not exists(select from pg_roles where rolname='chain_owner') then
    create role chain_owner nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  if exists(select from pg_roles where rolname='chain_owner' and (
    rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole
    or rolreplication or rolbypassrls or rolconnlimit <> -1
    or rolvaliduntil is not null or rolconfig is not null
  )) or exists(select from pg_db_role_setting where setrole='chain_owner'::regrole)
    or exists(select from pg_auth_members where member='chain_owner'::regrole)
    or exists(select from pg_auth_members where roleid='chain_owner'::regrole
      and member <> 'migrator'::regrole) then
    raise exception 'Incompatible chain_owner role' using errcode='42501';
  end if;
  if not exists(select from pg_auth_members where roleid='chain_owner'::regrole
    and member='migrator'::regrole) then
    grant chain_owner to migrator with admin false, inherit false, set true;
  end if;
  if exists(select from pg_auth_members where roleid='chain_owner'::regrole
    and member='migrator'::regrole and (admin_option or inherit_option or not set_option)) then
    raise exception 'Incompatible chain_owner membership' using errcode='42501';
  end if;

  if not exists (select from pg_roles where rolname = 'sync_grant_consumer') then
    create role sync_grant_consumer nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  if not exists (select from pg_roles where rolname = 'sync_result_writer') then
    create role sync_result_writer nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  -- Nothing logs in as this role and it reads nothing. Migration
  -- 0038_reverse_etl.sql, which never changes, refuses to run without it.
  if not exists (select from pg_roles where rolname = 'warehouse_export_reader') then
    create role warehouse_export_reader nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  -- A volume from before the postgres warehouse was removed holds a login and a
  -- password for it. Both go on the next start.
  if exists (
    select from pg_authid where rolname = 'warehouse_export_reader'
      and (rolcanlogin or rolpassword is not null)
  ) then
    alter role warehouse_export_reader nologin password null;
  end if;

  -- LOGIN and passwords of the sync roles are operator-owned. Never reset them on
  -- an upgrade.
  -- Memberships in either direction could bypass the separate-identity boundary.
  if exists (
    select from pg_roles
    where rolname in ('sync_grant_consumer', 'sync_result_writer', 'warehouse_export_reader')
      and (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls or rolinherit or rolconfig is not null)
  ) or exists (
    select from pg_db_role_setting
    where setrole in (select oid from pg_roles where rolname in ('sync_grant_consumer', 'sync_result_writer', 'warehouse_export_reader'))
  ) or exists (
    select from pg_auth_members
    where member in (select oid from pg_roles where rolname in ('sync_grant_consumer', 'sync_result_writer', 'warehouse_export_reader'))
       or roleid in (select oid from pg_roles where rolname in ('sync_grant_consumer', 'sync_result_writer', 'warehouse_export_reader'))
  ) or exists (
    select from pg_shdepend
    where refclassid = 'pg_authid'::regclass and deptype = 'o'
      and refobjid in (select oid from pg_roles where rolname in ('sync_grant_consumer', 'sync_result_writer', 'warehouse_export_reader'))
  ) then
    raise exception 'Incompatible sync role attributes, memberships or object ownership' using errcode = '42501';
  end if;
end $$;

do $$ begin
  if not has_database_privilege('sync_grant_consumer', 'metrics_book', 'CONNECT') then
    grant connect on database metrics_book to sync_grant_consumer;
  end if;
  if not has_database_privilege('sync_result_writer', 'metrics_book', 'CONNECT') then
    grant connect on database metrics_book to sync_result_writer;
  end if;
end $$;
commit;
