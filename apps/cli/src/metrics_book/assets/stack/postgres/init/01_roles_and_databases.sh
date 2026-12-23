#!/usr/bin/env bash
# First start of the stack's Postgres: one login role per container and the
# live maintenance databases. The official image runs the files in
# /docker-entrypoint-initdb.d once, as the superuser, on an empty data
# directory; a restart does not run them again.
#
# The server's own POSTGRES_DB must not be metrics_book, since this script
# creates it.
#
# Passwords reach psql through \getenv, so none is on a command line or in the
# SQL text psql echoes when a statement fails.
set -euo pipefail

for name in MIGRATOR_PASSWORD API_RW_PASSWORD AUDIT_WRITER_PASSWORD JOBS_RW_PASSWORD BACKUP_READER_PASSWORD POSTGRES_EXPORTER_PASSWORD; do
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
\getenv backup_reader_password BACKUP_READER_PASSWORD
\getenv postgres_exporter_password POSTGRES_EXPORTER_PASSWORD
\getenv bootstrap_database POSTGRES_DB

create role migrator login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'migrator_password';
create role access_owner nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
-- Migrations can install the narrowly owned functions; runtime roles cannot.
grant access_owner to migrator with inherit false, set true;
create role api_rw login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'api_rw_password';
create role audit_writer login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'audit_writer_password';
create role jobs_rw login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'jobs_rw_password';
create role backup_reader login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'backup_reader_password';
create role postgres_exporter login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'postgres_exporter_password';
-- pg_monitor can see activity text. Confine this trusted credential to the
-- stock exporter, whose query-text collectors must remain disabled.
grant pg_monitor to postgres_exporter;

-- The migrator owns the app database, so it owns every table the migrations
-- make; the other roles get only what the grants migration hands them.
create database metrics_book owner migrator;

-- public holds connect and temporary on a new database by default. Taking all
-- of it back means a role reaches a database only when named here. An owner
-- keeps every right on its own database.
revoke all on database metrics_book from public;
revoke all on database :"bootstrap_database", template1 from public;
grant connect on database metrics_book to api_rw, audit_writer, jobs_rw, backup_reader, postgres_exporter;

-- The official entrypoint restarts Postgres after initialization, activating
-- the preload without a wrapper or a change to existing volumes.
alter system set shared_preload_libraries = 'pg_stat_statements';
SQL

# Postgres 15 and later no longer let public create in schema public; said
# again here so the rule does not rest on a default.
# shellcheck disable=SC2043 # one database today; a second is one more word
for database in metrics_book; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$database" \
    --command 'revoke create on schema public from public'
done

# The catalog's search compares embeddings in Postgres. pgvector is not a
# trusted extension, so the migrator, who is no superuser, cannot create it:
# it is made here, once, and migration 0013 only checks for it. Existing
# volumes need reviewed operator provisioning in Phase 10, never a silent
# server-role migration or a reset of live data.
# shellcheck disable=SC2043 # one database today; a second is one more word
for database in metrics_book; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$database" \
    --command 'create extension if not exists vector'
done

# shellcheck disable=SC2043 # one database today; a second is one more word
for database in metrics_book; do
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
