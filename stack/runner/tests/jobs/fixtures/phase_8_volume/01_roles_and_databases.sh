#!/usr/bin/env bash
# First start of the stack's Postgres: one login role per container and the
# live and isolated maintenance databases. The official image runs the files in
# /docker-entrypoint-initdb.d once, as the superuser, on an empty data
# directory; a restart does not run them again.
#
# The server's own POSTGRES_DB must be neither metrics_book nor warehouse,
# since this script creates both.
#
# Passwords reach psql through \getenv, so none is on a command line or in the
# SQL text psql echoes when a statement fails.
set -euo pipefail

for name in MIGRATOR_PASSWORD API_RW_PASSWORD AUDIT_WRITER_PASSWORD JOBS_RW_PASSWORD WAREHOUSE_PASSWORD WAREHOUSE_READER_PASSWORD WAREHOUSE_DIAGNOSTICS_PASSWORD BENCHMARK_OWNER_PASSWORD RESTORE_OWNER_PASSWORD BACKUP_READER_PASSWORD POSTGRES_EXPORTER_PASSWORD; do
  if [[ -z "${!name:-}" ]]; then
    echo "$name is not set" >&2
    exit 1
  fi
done

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" << 'SQL'
\getenv migrator_password MIGRATOR_PASSWORD
\getenv api_rw_password API_RW_PASSWORD
\getenv audit_writer_password AUDIT_WRITER_PASSWORD
\getenv jobs_rw_password JOBS_RW_PASSWORD
\getenv warehouse_password WAREHOUSE_PASSWORD
\getenv warehouse_reader_password WAREHOUSE_READER_PASSWORD
\getenv warehouse_diagnostics_password WAREHOUSE_DIAGNOSTICS_PASSWORD
\getenv benchmark_owner_password BENCHMARK_OWNER_PASSWORD
\getenv restore_owner_password RESTORE_OWNER_PASSWORD
\getenv backup_reader_password BACKUP_READER_PASSWORD
\getenv postgres_exporter_password POSTGRES_EXPORTER_PASSWORD
\getenv bootstrap_database POSTGRES_DB

create role migrator login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'migrator_password';
create role api_rw login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'api_rw_password';
create role audit_writer login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'audit_writer_password';
create role jobs_rw login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'jobs_rw_password';
create role warehouse login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'warehouse_password';

-- anfra and an operator's explain log in as warehouse_reader, which reads the
-- served marts and nothing else: publish grants it the views in schema marts,
-- which read their run's tables with the warehouse role's rights. It owns
-- nothing and is a member of no role, so it cannot take on the owner's rights.
create role warehouse_reader login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'warehouse_reader_password';

create role warehouse_diagnostics login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'warehouse_diagnostics_password';
create role benchmark_owner login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'benchmark_owner_password';
create role restore_admin nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role restore_sandbox_access nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role restore_owner login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'restore_owner_password';
create role backup_reader login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'backup_reader_password';
create role postgres_exporter login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'postgres_exporter_password';
-- pg_monitor can see activity text. Confine this trusted credential to the
-- stock exporter, whose query-text collectors must remain disabled.
grant pg_monitor to postgres_exporter;

-- The migrator owns the app database, so it owns every table the migrations
-- make; the other roles get only what the grants migration hands them.
create database metrics_book owner migrator;
create database warehouse owner warehouse;
create database warehouse_benchmark owner benchmark_owner;
create database restore_sandbox owner restore_admin;
grant restore_sandbox_access to restore_owner with inherit true, set false;

-- public holds connect and temporary on a new database by default. Taking all
-- of it back means a role reaches a database only when named here: the
-- warehouse role cannot open the app database, nor the app roles the
-- warehouse. An owner keeps every right on its own database.
revoke all on database metrics_book from public;
revoke all on database warehouse from public;
revoke all on database warehouse_benchmark from public;
revoke all on database restore_sandbox from public;
revoke all on database :"bootstrap_database", template1 from public;
grant connect on database metrics_book to api_rw, audit_writer, jobs_rw, backup_reader, postgres_exporter;
grant connect on database warehouse to warehouse_reader, warehouse_diagnostics;
-- The restore login owns restored objects only. Inherited group grants survive
-- DROP OWNED without permitting it to become the database or schema owner.
grant connect, create, temporary on database restore_sandbox to restore_sandbox_access;

-- The official entrypoint restarts Postgres after initialization, activating
-- the preload without a wrapper or a change to existing volumes.
alter system set shared_preload_libraries = 'pg_stat_statements';
SQL

# Postgres 15 and later no longer let public create in schema public; said
# again here so the rule does not rest on a default.
for database in metrics_book warehouse warehouse_benchmark restore_sandbox; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$database" \
    --command 'revoke create on schema public from public'
done

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname restore_sandbox \
  --command 'grant create on schema public to restore_sandbox_access'

# The catalog's search compares embeddings in Postgres. pgvector is not a
# trusted extension, so the migrator, who is no superuser, cannot create it:
# it is made here, once, and migration 0013 only checks for it. Existing
# volumes need reviewed operator provisioning in Phase 10, never a silent
# server-role migration or a reset of live data.
for database in metrics_book restore_sandbox; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$database" \
    --command 'create extension if not exists vector'
done

for database in metrics_book restore_sandbox; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$database" << 'SQL'
create extension pg_stat_statements;
-- These extension-owned views retain their superuser owner. No query text
-- or extension relation becomes a PUBLIC grant or a custom collector.
revoke all on public.pg_stat_statements, public.pg_stat_statements_info from public;
revoke execute on function public.pg_stat_statements(boolean), public.pg_stat_statements_info() from public;
SQL
done

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname metrics_book << 'SQL'
grant usage on schema public to backup_reader;
grant select on all tables in schema public to backup_reader;
-- pg_dump needs the app's relations, not extension-owned activity views.
revoke select on public.pg_stat_statements, public.pg_stat_statements_info from backup_reader;
grant select on all sequences in schema public to backup_reader;
alter default privileges for role migrator grant usage on schemas to backup_reader;
alter default privileges for role migrator grant select on tables to backup_reader;
alter default privileges for role migrator grant select on sequences to backup_reader;
SQL

# anfra and every operator's explain log in as warehouse_reader, and a role may
# signal and watch its own sessions. So in the warehouse public may not end,
# cancel or read another session, nor write WAL that a rollback cannot take
# back. Schema public is the owner's alone, as database owner: a function the
# owner leaves there, security definer or not, is out of the reader's reach.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname warehouse << 'SQL'
revoke execute on function pg_terminate_backend(integer, bigint) from public;
revoke execute on function pg_cancel_backend(integer) from public;
revoke execute on function pg_logical_emit_message(boolean, text, text, boolean) from public;
revoke execute on function pg_logical_emit_message(boolean, text, bytea, boolean) from public;
-- The view reads these two, and either alone shows a session's SQL.
revoke select on pg_stat_activity from public;
revoke execute on function pg_stat_get_activity(integer) from public;
revoke execute on function pg_stat_get_backend_activity(integer) from public;
revoke all on schema public from public;

-- dbt-postgres ends an interrupted run's queries with pg_terminate_backend.
-- The owner is a member of no other role, warehouse_reader included, so it
-- can signal its own sessions only.
grant execute on function pg_terminate_backend(integer, bigint) to warehouse;
grant execute on function pg_cancel_backend(integer) to warehouse;

-- Defaults apply only to objects made by the warehouse owner, including
-- future schemas; the marts-only warehouse_reader gains nothing here.
grant usage on schema public to warehouse_diagnostics;
grant select on all tables in schema public to warehouse_diagnostics;
alter default privileges for role warehouse grant usage on schemas to warehouse_diagnostics;
alter default privileges for role warehouse grant select on tables to warehouse_diagnostics;
SQL
