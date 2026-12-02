\getenv restore_owner_password RESTORE_OWNER_PASSWORD
create role restore_admin nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role restore_sandbox_access nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role restore_owner login nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 3 password :'restore_owner_password';
create database restore_sandbox owner restore_admin;
revoke all on database restore_sandbox, postgres, template1 from public;
grant restore_sandbox_access to restore_owner with inherit true, set false;
grant connect, temporary on database restore_sandbox to restore_sandbox_access;
\connect restore_sandbox

revoke create on schema public from public;
grant create on schema public to restore_sandbox_access;
create schema drizzle authorization restore_admin;
grant usage, create on schema drizzle to restore_sandbox_access;
create extension vector;
create extension pg_stat_statements;
revoke all on public.pg_stat_statements, public.pg_stat_statements_info from public;
revoke execute on function public.pg_stat_statements(boolean), public.pg_stat_statements_info() from public;
