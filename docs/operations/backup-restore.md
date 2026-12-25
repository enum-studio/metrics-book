# Recover the app on a fresh Postgres server

This is an offline operator procedure. It authorizes no agent production writes.
Copy encrypted backups off the VM with [the offsite runbook](backup-offsite.md). Keep the API and
jobs stopped throughout recovery. Keep the public API route closed until credential replacement finishes. Keep the old
server and its data directory for evidence and rollback.

Jobs owns the backup directory as uid 1001, mode 0700, with mode-0600 members.
The installed age and pg_dump children use uid 1001 without capabilities.
Project steps use uid 1000 and cannot read, plant, replace or delete backups.
Restore runs no project code and uses uid 1001 with a read-only backup mount.
Dev uses its own named volume, initialized with that owner and mode by the image.

Before an existing deployment starts this core, stop jobs and restore, move the
backup directory and its existing members from uid 1000 to uid 1001, and keep
their 0700/0600 modes. Move jobs' age key and Infisical identity to uid 1001,
mode 0400, keeping their read-only mounts. Build stays uid 1000:1000.
The marts root automatically upgrades to 1001:1000, mode 2750, before any step;
its existing descendants keep their ownership. Build keeps group write and
setgid directories; the marts root keeps setgid and loses group write. Exclude the private
evidence at `BUILD_ARTIFACTS_URI` from that permission change: move it and its
members to uid 1001, preserving directory mode 0700 and file mode 0600.
Update generated compose.yml to this core's jobs startup and
capability settings, then rebuild. This is an operator ownership migration;
the runner changes only the explicitly configured marts root automatically,
never its descendants or backup files. Production installation is
operator-only; 0.1.0 assumes fresh volumes and ships no real format migration
(`docs/decisions/release.md`). Existing dev bind backups
are left intact when the dev overlay switches to its named volume.

## Planned cloud publication recovery

Snowflake and BigQuery remain in early access, not yet supported.
For the planned replay-based publication path, stop writers and restore Postgres
before the next publish or rollback flip.
The restored `run_step` rows are the only publication history; no `SERVED_RUN`
warehouse table recovers steps lost from Postgres.
The served marker still identifies the readable run.
If the restore lost that run's row or passed build, reconciliation records it with
no marts, so it cannot become a rollback target.
That orphaned run stays served until the next publish replaces it.
Before switching, publish records a reconciliation step when that marker differs
from the replay head, then can publish normally.
Rollback can offer only runs known to the restored history and refuses a target
whose run schema is missing.
Verify the served marker and business totals before resuming schedules.

BigQuery writes its served marker after replacing all views. Mixed views after
a crash stay readable until the next switch. A writer that loses its lock can
finish one flip. Retention is recorded after publish and cannot turn a landed
publish into a failed publication. History does not survive a Postgres restore
separately. Restore before the next flip; rollback refuses a missing run dataset.

## Test a backup in the isolated sandbox

`mb ops restore-test latest --url <api-url> --json` queues the Phase 7 restore
request. A person needs ops/rollback; a service account cannot request mutations.
The monthly schedule submits the same job with an empty body. The runner worker
and the remote ops CLI are implemented.

The test runs on its own Postgres, the `restore_sandbox` service, on a network it
shares with `restore` alone. Live Postgres holds no sandbox database or role. Its
first start reads `RESTORE_ADMIN_PASSWORD` and `RESTORE_OWNER_PASSWORD` from the
environment compose runs in, as `postgres` reads its own.

Only `restore` receives `BACKUP_AGE_IDENTITY`, `RESTORE_DATABASE_URL` and
`RESTORE_ADMIN_DATABASE_URL`. `RESTORE_DATABASE_URL` logs in to the sandbox server
as the non-elevated `restore_owner`, which owns restored objects but cannot own
the sandbox database. `RESTORE_ADMIN_DATABASE_URL` logs in as postgres to the same
server's postgres database, which holds no archive code. The worker refuses an
admin URI on any other server or database, and never sends archive SQL over it.
The NOLOGIN role `restore_admin` owns the database. The sole membership is
`restore_sandbox_access`, a NOLOGIN group inherited with SET and ADMIN disabled.
That group holds CONNECT and TEMP on the sandbox and CREATE on public and drizzle,
so cleanup cannot revoke the login's inherited restore privileges.
`RESTORE_REQUEST_DATABASE_URL` is the worker's jobs_rw control-plane login;
it reaches no archive helper. With Infisical, an operator supplies the host launch
identity and an independent MB_INFISICAL_DOMAIN host setting, then runs
`mb secrets start --container restore`. It authenticates once,
exports `/restore` once and checks that snapshot before Compose receives it.
The host must supply BACKUP_PATH for the external store jobs writes to.
BACKUP_URI, RESTORE_DISK_FLOOR_BYTES, RESTORE_DATA_CEILING_BYTES and
RESTORE_TIMEOUT_SECONDS also come only from the host, never the provider folder.
With env or sops, the operator's reviewed host startup maps the four declared
names to restore alone. Restore holds no provider identity or age key file.
Under sops, its encrypted file uses the host operator's key. Host access permits inspecting
the identity through Docker; the worker's non-dumpable state prevents its children
from reading its environment through procfs. Never place the backup identity in
jobs' folder or file.
Infisical email launches also require MB_ALERT_SMARTHOST as a reviewed literal outside the project,
exactly matching alert_email_smarthost. Never derive it from the checkout.

The worker reads local complete pairs from the read-only backups mount.
It checks the ciphertext checksum and age integrity, selects reviewed
app table labels and related TOC entries, and compares the migration hash, required
tables and exact sentinel counts. It streams plaintext through pipes and hands
the identity to age through an anonymous descriptor. Only metadata enters the
mode-0600 temporary TOC file. Cleanup removes restore_owner's objects under the
build lock, preserving public and its preinstalled vector extension. A forged
archive can put arbitrary SQL inside an accepted label. That SQL runs as
restore_owner on the sandbox server, whose role cannot reach server files or
programs, and whose server has no route to live Postgres.
Worker startup terminates abandoned restore_owner client sessions and refuses
another role's session, including one whose backend type is hidden. Cleanup does
the same, then removes restore_owner's objects. A worker killed midway needs no
reset: the next locked cleanup removes the tables it left. Cleanup refuses
persistent settings, grants, dependencies or user-created catalog objects
regardless of owner before another restore starts. It also refuses every large
object and temporary namespace left after DROP OWNED, including a caller-chosen
low OID, and a function, type or language ACL turned from NULL into its explicit
default. The non-owner login cannot transfer objects to pg_database_owner, comment
on the database or public schema, or change their settings and privileges.
Only initializer-owned vector and pg_stat_statements extensions, their members
and internal types are exempt. Catalog queries use a fixed search path. Public
belongs to pg_database_owner, whose rights come from restore_admin alone. Vector
and pg_stat_statements remain initializer-owned. Restore uses --no-owner,
--no-privileges and --no-comments. A role, setting or session change, or a sandbox
that is down at startup, leaves the worker up but unhealthy with one fixed log line
and no request taken. Each pass of its retry first ends restore_owner's sessions
through the admin login, so a killed worker's archive stops writing even when the
archive has moved its own role. It retries until the server is up and its checks
pass.

Other residue fails the next run, which decrypts nothing, in one of two ways. What
the cleanup's checks find is restore_target_refused. What makes DROP OWNED itself
fail is restore_sandbox_failed: a `CREATE CAST` on an owned type, or a table count
past the lock table, measured as passing at 2,000 tables and failing at 4,000. Both
take the reset below. What a forged archive can still leave behind is in
`docs/security/threat_model.md`.

A successful sandbox test supplies data recovery evidence, with privileges intentionally
omitted. It does not certify a full recovery's app grants or credential rotation.
The offline procedure below and its role queries verify those separately.
Nightly backup freshness and monthly restore success remain separate doctor checks.
A failure records evidence and never rolls back or mutates live warehouse data.
The sidecar and ciphertext come from jobs. A forged archive that leaves no
persistent changes can still report restore_verified, so that evidence is only
as trustworthy as jobs.

The sandbox has 384 MiB, 0.5 CPU and 64 processes. Autovacuum is off, temporary
files stop at 64 MiB per session, and WAL uses the minimal level with no senders
and a 64 MiB soft size target. Eight connections reserve three for the admin login;
restore_owner is limited to three. `max_locks_per_transaction` is 512, because
cleanup holds a lock per dropped object. Nothing here is settable by a non-superuser.
The archive cannot create schemas or trusted extensions: drizzle is pre-created,
and database CREATE is revoked. An archive that runs the server out of memory
restarts that server, not live Postgres.

The job always ends. Each statement the worker sends has a 10-second client-side
deadline, which SQL cannot change. `pg_restore` sends the archive's own statements
on its own connection, so they have no 10-second deadline, and the job deadline is
what stops them. The whole job has `RESTORE_TIMEOUT_SECONDS`, 600 by default, of
which the last 20 are for cleanup, and that deadline is what releases the build
lock. At a deadline or a disk breach a fresh admin login calls
`pg_terminate_backend`, because PL/pgSQL can trap a cancel and cannot trap
termination. Final cleanup uses a fresh owner login, because the archive may have
killed the worker's first one. Restoring needs that admin login: the worker
refuses to start an archive it could not stop.

Restore mounts the sandbox's volume read-only, with supplementary group 999 so it
can list the data directory. Before work and once a second, it reads `os.statvfs`
for the free bytes on that filesystem, then walks the volume for allocated bytes.
`RESTORE_DISK_FLOOR_BYTES` defaults to 2 GiB and `RESTORE_DATA_CEILING_BYTES` to
8 GiB. Live Postgres shares this disk, so the floor is what protects it. Work stops
1 GiB above the floor, so that a filling archive is stopped before it crosses the
floor, or above the ceiling, or past 100,000 files, or if the volume cannot be
measured. It fails as `restore_failed` with the field, the measured value, the rule
and a suggestion. These are samples, not a quota: other writers on the VM spend the
same margin. `docs/decisions/runner.md` has the measured write rate and margin.

Sandbox logs can hold raw bytes chosen by an archive, including control characters.
Treat them as untrusted when reading them in a terminal.

A failed cleanup names this reset in its refusal. Don't weaken a check or change a
live database to get past it. Don't keep a refused database online, either: a
superuser walking into it runs the archive's code.

Stop restore, then save the evidence: the run's `run_step` rows, and
`docker compose logs --no-color restore_sandbox` into a file. Then do one of two
things.

The first is to remove the sandbox's volume. Stop `restore_sandbox`, remove its
container and only its `restore_pgdata` volume, and start it: its first-start script
makes the roles and the database again.

The second keeps the server. Connect as the sandbox admin to the postgres database,
never to `restore_sandbox`, and run these. On a server that lost `restore_admin` or
`restore_sandbox_access`, create them first with `create role`, using the same
attributes. Revoke any other membership `restore_owner` has.

```sql reset-roles
alter role restore_owner login nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 3;
alter role restore_admin nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
alter role restore_sandbox_access nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
alter role restore_owner reset all;
alter role restore_sandbox_access reset all;
grant restore_sandbox_access to restore_owner with inherit true, set false, admin false;
```

Set `restore_owner`'s password back to `RESTORE_OWNER_PASSWORD` through your secret
provider, without printing it. Then drop the refused database and make a new one, as
the sandbox's first-start script does.

```sql reset-database
select pg_terminate_backend(pid) from pg_stat_activity where datname = 'restore_sandbox';
drop database restore_sandbox with (force);
create database restore_sandbox owner restore_admin;
revoke all on database restore_sandbox from public;
grant connect, temporary on database restore_sandbox to restore_sandbox_access;
```

Connect to the new database, which holds no archive code, still as the sandbox
admin.

```sql reset-schema
revoke create on schema public from public;
grant create on schema public to restore_sandbox_access;
create schema drizzle authorization restore_admin;
grant usage, create on schema drizzle to restore_sandbox_access;
create extension vector;
create extension pg_stat_statements;
revoke all on public.pg_stat_statements, public.pg_stat_statements_info from public;
revoke execute on function public.pg_stat_statements(boolean), public.pg_stat_statements_info() from public;
```

Close the admin session and start restore. It reports healthy once its checks pass.

A compromised `pg_restore` can read `age`'s memory, and so the backup identity, where
the kernel allows ptrace: both run as uid 1001. The worker's own non-dumpable state
does not cover its children. Before enabling off-VM backups, Martin runs the installed
`prove_host_unit.py` to check Yama `ptrace_scope >= 1` and retains the result in
`docs/decisions/evidence/host_unit_linux.md`. That proof is still owed.
The worker also holds a full jobs_rw queue login, which that
same flaw could reach in the parent; a dedicated queue role is follow-up work.

## Recover on a fresh server

1. Provision a new Postgres 18.7 server using the pinned pgvector image and
   `stack/postgres/init/` scripts. Give its empty data directory a new name,
   for example `metrics_book_recovery_20261103`, rather than reusing the old
   directory. Supply all initializer passwords through the operator's secret
   provider as environment variables. The init scripts create `metrics_book`,
   its roles, `vector` and `pg_stat_statements`. Do not apply migrations before
   the restore. This procedure targets that new server, never the old one.

   Set `RECOVERY_SERVER` to a new container name, `RECOVERY_DATA_NAME` to a new
   directory name such as `recovery_20261103`, `RECOVERY_PORT` to a free loopback port, and
   `POSTGRES_INIT_DIR` to this checkout's `stack/postgres/init`. Supply the
   initializer's password variables from the secret provider, without printing
   them. Run this block, then wait for `pg_isready --host=127.0.0.1` inside the
   new container to succeed. Docker creates a fresh anonymous volume; the new
   data directory lives inside it. This also preserves Postgres ownership on
   macOS, where a host bind directory can lose its container uid after init.
   The final filtered inspect prints only the new volume name for the recovery
   record, avoiding the container environment. Keep the recovery container. Neither the old container nor its volume is removed.

```bash create-target
set -euo pipefail
: "${RECOVERY_SERVER:?}" "${RECOVERY_DATA_NAME:?}" "${RECOVERY_PORT:?}"
: "${POSTGRES_INIT_DIR:?}"
docker run --detach --name "$RECOVERY_SERVER" \
  --publish="127.0.0.1:$RECOVERY_PORT:5432" \
  --mount="type=volume,target=/var/lib/postgresql" \
  --env="PGDATA=/var/lib/postgresql/18/$RECOVERY_DATA_NAME" \
  --mount="type=bind,source=$POSTGRES_INIT_DIR,target=/docker-entrypoint-initdb.d,readonly" \
  --env POSTGRES_PASSWORD --env MIGRATOR_PASSWORD --env API_RW_PASSWORD \
  --env AUDIT_WRITER_PASSWORD --env JOBS_RW_PASSWORD --env WAREHOUSE_PASSWORD \
  --env WAREHOUSE_READER_PASSWORD --env WAREHOUSE_DIAGNOSTICS_PASSWORD \
  --env WAREHOUSE_PUBLISHER_PASSWORD \
  --env BENCHMARK_OWNER_PASSWORD \
  --env BACKUP_READER_PASSWORD --env POSTGRES_EXPORTER_PASSWORD \
  pgvector/pgvector:pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782 \
  -c log_error_verbosity=terse -c log_min_error_statement=panic \
  -c hba_file=/docker-entrypoint-initdb.d/pg_hba.conf
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}' "$RECOVERY_SERVER"
```

2. List and verify complete pairs using the checkout's own Python environment.
   Copy candidate encrypted members into a new mode-0700 directory owned by
   the recovery operator on the isolated host. Keep the original directory intact.
   Set `BACKUP_ROOT` to that absolute directory, and optionally `BACKUP_ID` to an
   explicit id. Run as that directory's owner. This checks directory ownership
   and mode, member types, metadata and ciphertext hashes,
   and refuses future timestamps. It exits nonzero if any selected pair fails.
   A pair's authenticity cannot be proven: the sidecar and lost job results
   provide no independent evidence. Compare dates, migration version and counts
   with separately retained deployment records, monitoring history and known
   business totals where available. A checksum only detects corruption.

```bash list-backups
uv run python - <<'PYTHON'
import os
from pathlib import Path
from metrics_book_runner.backup import resolve_backup
root = Path(os.environ["BACKUP_ROOT"])
selected = os.environ.get("BACKUP_ID")
ids = [selected] if selected else sorted(p.name.removesuffix(".complete") for p in root.glob("*.complete"))
if len(ids) > 10000:
    raise SystemExit("too many pairs; select BACKUP_ID explicitly")
for backup_id in ids:
    archive = resolve_backup(root, backup_id)
    print(archive.id, archive.sha256, archive.schema_version, dict(archive.sentinels))
PYTHON
```

Trusted in-process jobs can forge or delete local backups with the public recipient.
Project step children cannot access the uid 1001 directory.
Age proves no sender. If a planted future pair blocks `latest`, use an explicit
verified id. With jobs stopped, move that id's `.dump.age`, `.json` and
`.complete` members into a separate mode-0700 quarantine directory, preserving
evidence. Do not edit timestamps or remove an unrelated file.

3. On an isolated recovery host with the pinned `age`, `pg_restore` and `psql`
   tools, have the operator mount the age identity at
   `$RECOVERY_DIR/identity.txt`, mode 0600 in a mode-0700 directory. The operator
   keeps the private identity outside the VM in their password manager or offline
   recovery store; `BACKUP_AGE_RECIPIENT` alone cannot decrypt anything. An agent
   must never read or print the identity. Supply its
   path as `AGE_IDENTITY_FILE`, the verified ciphertext path as `BACKUP_ARCHIVE`,
   and `RECOVERY_DIR` as an absolute path. The identity value never enters argv.
   The operator supplies `PGHOST`, `PGPORT`, `PGDATABASE=metrics_book`,
   `PGUSER=migrator`, `PGPASSWORD` and any required TLS `PG*` settings for the
   fresh server. Do not put a password or connection URI on a command line.
   Run this block with Bash. It decrypts directly into PostgreSQL, retaining
   app ownership, grants and function revocations. Four extension-owned ACL
   entries are omitted because init already set those restrictions. The deferred
   curation cap trigger is recreated after loading its rows.
   `--no-comments` avoids attempts to comment on superuser-owned extensions.
   The temporary table-of-contents files hold object names, never row data.
   The fresh server permits the dedicated function owners to receive their objects
   during this offline restore. Temporary schema grants are revoked on success
   or failure. Runtime roles receive no membership or schema grant.
   On current archives, the final literal grants restore exact ACLs for 36
   access_owner functions, 16 sync_owner functions and chain_owner's
   `request_chain`. Migration 0041 replaces
   the 11-argument enqueue with its 12-argument signature; retaining both would
   leave 17 functions. Archive ACL replay cannot assume migrator inherits an owner.

```bash restore-app
set -euo pipefail
umask 077
: "${PGHOST:?}" "${PGPORT:?}" "${PGPASSWORD:?}"
: "${BACKUP_ARCHIVE:?}" "${AGE_IDENTITY_FILE:?}" "${RECOVERY_DIR:?}"
test "$PGUSER" = migrator
test "$PGDATABASE" = metrics_book
# pg_restore stops at the end of the contents list. cat reads the rest, or age
# fails on the closed pipe and pipefail ends this block without a message.
age --decrypt --identity "$AGE_IDENTITY_FILE" "$BACKUP_ARCHIVE" |
  { pg_restore --list > "$RECOVERY_DIR/restore-toc.txt" && cat > /dev/null; }
awk '!/ ACL public (FUNCTION pg_stat_statements\(|FUNCTION pg_stat_statements_info\(|TABLE pg_stat_statements |TABLE pg_stat_statements_info )/ && !/ TRIGGER public team_home_item team_home_item_cap /' \
  "$RECOVERY_DIR/restore-toc.txt" > "$RECOVERY_DIR/restore-app-toc.txt"
trap 'psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname=metrics_book --command "REVOKE CREATE ON SCHEMA public FROM access_owner, sync_owner, chain_owner"' EXIT
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname=metrics_book \
  --command 'GRANT CREATE ON SCHEMA public TO access_owner, sync_owner, chain_owner'
# The archive restores defaults after table ACLs; inherited SELECT would undo revocations.
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname=metrics_book \
  --command 'ALTER DEFAULT PRIVILEGES FOR ROLE migrator REVOKE SELECT ON TABLES FROM backup_reader'
age --decrypt --identity "$AGE_IDENTITY_FILE" "$BACKUP_ARCHIVE" |
  pg_restore --exit-on-error --no-comments \
    --use-list="$RECOVERY_DIR/restore-app-toc.txt" --dbname=metrics_book
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname=metrics_book <<'SQL'
CREATE CONSTRAINT TRIGGER team_home_item_cap AFTER INSERT OR UPDATE ON public.team_home_item DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.curation_cap();
REVOKE ALL ON FUNCTION public.curation_valid_heading(text), public.curation_cap() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.curation_valid_heading(text) TO access_owner;
GRANT EXECUTE ON FUNCTION public.curation_snapshot(text) TO api_rw, access_owner;
GRANT SELECT ON TABLE public.team_home, public.team_home_item TO api_rw;
GRANT SELECT, INSERT, UPDATE ON TABLE public.team_home TO access_owner;
GRANT SELECT, INSERT, DELETE ON TABLE public.team_home_item TO access_owner;
REVOKE INSERT, UPDATE ON TABLE public.session FROM api_rw;
GRANT INSERT(id,user_id,token,expires_at,created_at,updated_at,ip_address,user_agent),
  UPDATE(expires_at,updated_at,ip_address,user_agent) ON TABLE public.session TO api_rw;
GRANT UPDATE(impersonated_by) ON TABLE public.session TO access_owner;
-- Replay migration 0036's boundary even when recovering an older archive.
REVOKE SELECT ON public.session, public.jwks, public.verification,
  public.oauth_access_token, public.oauth_refresh_token, public.device_code,
  public.access_impersonation, public.query_execution, public.query_result,
  public.query_result_row, public.query_result_link, public.report_preview,
  public.sync_caller FROM backup_reader;
GRANT MAINTAIN ON public.session, public.jwks, public.verification,
  public.oauth_access_token, public.oauth_refresh_token, public.device_code,
  public.access_impersonation, public.query_execution, public.query_result,
  public.query_result_row, public.query_result_link, public.report_preview,
  public.sync_caller TO backup_reader;
SQL
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname=metrics_book <<'SQL'
SET ROLE access_owner;
REVOKE ALL ON FUNCTION public.lock_access_state(), public.access_write_lock(),
  public.access_guard_admin(), public.access_assignment_guard(),
  public.access_local_claim(text,text,text,text),
  public.access_accept_local_claim(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_access_state() TO api_rw, migrator;
GRANT EXECUTE ON FUNCTION public.access_local_claim(text,text,text,text),
  public.access_accept_local_claim(uuid,text) TO migrator;
REVOKE ALL ON FUNCTION public.access_person(text),
  public.access_person(text,text,boolean,boolean,text[],boolean,boolean),
  public.access_event(text,text,text,text,uuid,text,text,text,text,jsonb,jsonb,text[]),
  public.access_refusal(text,text,text,text,uuid,text,text,text[],text),
  public.access_apply(text,text,text,text,uuid,jsonb),
  public.access_read(text,text,text,text,uuid,text),
  public.access_admit_person(text),public.access_preview(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.access_person(text),
  public.access_person(text,text,boolean,boolean,text[],boolean,boolean),
  public.access_refusal(text,text,text,text,uuid,text,text,text[],text),
  public.access_apply(text,text,text,text,uuid,jsonb),
  public.access_read(text,text,text,text,uuid,text),
  public.access_admit_person(text),public.access_preview(text) TO api_rw;
REVOKE ALL ON FUNCTION public.impersonation_event(uuid,uuid,jsonb),
  public.impersonation_start(text,text,uuid), public.impersonation_end(uuid,text,uuid),
  public.impersonation_record(text,uuid,jsonb), public.impersonation_refusal(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.impersonation_start(text,text,uuid),
  public.impersonation_end(uuid,text,uuid), public.impersonation_record(text,uuid,jsonb),
  public.impersonation_refusal(uuid,uuid,text) TO api_rw;
REVOKE ALL ON FUNCTION public.curation_apply(text,text,text,text,uuid,jsonb),
  public.curation_read(text,text,text,text,uuid,text),
  public.curation_refusal(text,text,text,text,uuid,text,text,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.curation_apply(text,text,text,text,uuid,jsonb),
  public.curation_read(text,text,text,text,uuid,text),
  public.curation_refusal(text,text,text,text,uuid,text,text,text[],text) TO api_rw;
REVOKE ALL ON FUNCTION public.metric_people_apply(text,text,text,text,uuid,jsonb),
  public.metric_people_read(text,text,text,text,uuid,text,boolean),
  public.metric_people_refusal(text,text,text,text,uuid,text,text,text[],text),
  public.metric_person_erased() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.metric_people_apply(text,text,text,text,uuid,jsonb),
  public.metric_people_read(text,text,text,text,uuid,text,boolean),
  public.metric_people_refusal(text,text,text,text,uuid,text,text,text[],text) TO api_rw;
RESET ROLE;
DO $$ BEGIN
  -- Migration 0077 creates the policy table and its writer together.
  IF pg_catalog.to_regclass('public.warehouse_resource_policy') IS NOT NULL
     OR EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at >= 1795781204140) THEN
    SET LOCAL ROLE access_owner;
    REVOKE ALL ON FUNCTION public.warehouse_resource_apply(text,text,text,text,uuid,text,bigint,jsonb)
      FROM PUBLIC,api_rw,jobs_rw,backup_reader;
    GRANT EXECUTE ON FUNCTION public.warehouse_resource_apply(text,text,text,text,uuid,text,bigint,jsonb)
      TO api_rw;
    RESET ROLE;
  END IF;
END $$;
DO $$ BEGIN
  -- The team alerts migration creates the editor table and its access_owner functions together.
  IF pg_catalog.to_regclass('public.team_alert_editor') IS NOT NULL THEN
    SET LOCAL ROLE access_owner;
    REVOKE ALL ON FUNCTION public.alert_editors_apply(text,text,text,text,uuid,jsonb),
      public.team_alert_editor_departure() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.alert_editors_apply(text,text,text,text,uuid,jsonb) TO api_rw;
    -- The migrator-owned delivery functions resolve current memberships.
    GRANT EXECUTE ON FUNCTION public.access_person(text) TO migrator;
    RESET ROLE;
  END IF;
END $$;
DO $$ BEGIN
  -- The password sign-in migration creates the link and credential tables and their access_owner functions together.
  IF pg_catalog.to_regclass('public.password_credential') IS NOT NULL THEN
    -- Like migration 0036's tables: pg_dump locks them, never reads a hash or link digest.
    REVOKE SELECT ON public.password_link, public.password_credential FROM backup_reader;
    GRANT MAINTAIN ON public.password_link, public.password_credential TO backup_reader;
    SET LOCAL ROLE access_owner;
    REVOKE ALL ON FUNCTION public.password_link_issue(text,text,text,text,uuid,text,bytea),
      public.password_link_issue_local(text,text,bytea), public.password_link_email(bytea),
      public.password_link_redeem(bytea,text,text,uuid), public.password_hash_of(text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.password_link_issue(text,text,text,text,uuid,text,bytea),
      public.password_link_email(bytea), public.password_link_redeem(bytea,text,text,uuid),
      public.password_hash_of(text) TO api_rw;
    GRANT EXECUTE ON FUNCTION public.password_link_issue_local(text,text,bytea) TO migrator;
    -- Migration 0156 adds this one. An older archive has none.
    IF pg_catalog.to_regprocedure('public.password_link_live(public.password_link)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION public.password_link_live(public.password_link) FROM PUBLIC;
    END IF;
    RESET ROLE;
  END IF;
END $$;
DO $$ BEGIN
  -- The Ask AI limits migration creates the limit table and its access_owner function together.
  IF pg_catalog.to_regclass('public.ask_in_search_limit') IS NOT NULL THEN
    SET LOCAL ROLE access_owner;
    REVOKE ALL ON FUNCTION public.ask_in_search_limit_apply(text,text,text,text,uuid,jsonb)
      FROM PUBLIC,api_rw,jobs_rw,backup_reader;
    GRANT EXECUTE ON FUNCTION public.ask_in_search_limit_apply(text,text,text,text,uuid,jsonb)
      TO api_rw;
    RESET ROLE;
  END IF;
END $$;
DO $$ BEGIN
  -- Migration 0165 creates the table and its writer together.
  IF pg_catalog.to_regclass('public.paused') IS NOT NULL THEN
    SET LOCAL ROLE access_owner;
    REVOKE ALL ON FUNCTION public.access_pause(text,text,text,text,uuid,text,text,boolean,text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.access_pause(text,text,text,text,uuid,text,text,boolean,text) TO api_rw;
    RESET ROLE;
  END IF;
END $$;
DO $$ BEGIN
  -- Migration 0167 creates the tables and their functions together.
  IF pg_catalog.to_regclass('public.sensitive_role') IS NOT NULL THEN
    -- The migrator's own: access_owner reads nothing of the audit but this one time.
    REVOKE ALL ON FUNCTION public.access_admin_suspended_since(text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.access_admin_suspended_since(text) TO access_owner;
    SET LOCAL ROLE access_owner;
    GRANT EXECUTE ON FUNCTION public.access_person(text,text,boolean,boolean,text[],boolean,boolean) TO migrator;
    REVOKE ALL ON FUNCTION public.access_apply_change(text,text,text,text,uuid,jsonb),
      public.access_other_admins(text), public.access_suspended_admins(text), public.access_change_people(jsonb),
      public.access_standing(text[],text), public.access_change_before(text,jsonb),
      public.access_sensitive_gained(text,jsonb,jsonb,jsonb),
      public.access_sensitive_record(text[]), public.access_sensitive_settle(text[],text,text),
      public.access_sensitive_tell(jsonb,text,text,text,text,text,uuid,text[]),
      public.access_sensitive_set(jsonb,boolean),
      public.access_sensitive_change(jsonb,text,text,text,text,uuid,jsonb,jsonb),
      public.access_apply_answered(text,text,text,text,uuid,jsonb,jsonb),
      public.access_change_standing(text,text,text,text,uuid,jsonb),
      public.access_change_preview(text,text,text,text,uuid,jsonb,jsonb,jsonb),
      public.access_sensitive_follow() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.access_other_admins(text), public.access_sensitive_set(jsonb,boolean),
      public.access_apply_answered(text,text,text,text,uuid,jsonb,jsonb),
      public.access_change_standing(text,text,text,text,uuid,jsonb),
      public.access_change_preview(text,text,text,text,uuid,jsonb,jsonb,jsonb) TO api_rw;
    RESET ROLE;
  END IF;
END $$;
SET ROLE sync_owner;
REVOKE ALL ON FUNCTION public.sync_verify(boolean,text,text,text,text,text,integer),
  public.sync_admit(text,uuid,uuid,text,integer,text,integer,integer,integer,integer,uuid),
  public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb,jsonb,jsonb,jsonb),
  public.sync_commit_guard(),
  public.sync_consume(uuid),
  public.sync_release_read(uuid),
  public.sync_result(uuid,text,integer,integer,integer),
  public.sync_revoke(uuid),
  public.sync_poll(uuid),
  public.sync_generation_leased(uuid),
  public.sync_quota_observation(text),
  public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text,boolean),
  public.sync_caller_for(uuid),
  public.sync_caller_decide(uuid,boolean,text[],text),
  public.sync_caller_prune(),
  public.sync_refusal(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sync_verify(boolean,text,text,text,text,text,integer) TO api_rw;
GRANT EXECUTE ON FUNCTION public.sync_admit(text,uuid,uuid,text,integer,text,integer,integer,integer,integer,uuid) TO jobs_rw,sync_grant_consumer;
GRANT EXECUTE ON FUNCTION public.sync_decide(uuid,boolean,text,text,text,text,text,text,text[],text,text,integer,jsonb,jsonb,jsonb,jsonb) TO api_rw;
GRANT EXECUTE ON FUNCTION public.sync_consume(uuid) TO sync_grant_consumer;
GRANT EXECUTE ON FUNCTION public.sync_release_read(uuid) TO sync_grant_consumer;
GRANT EXECUTE ON FUNCTION public.sync_result(uuid,text,integer,integer,integer) TO sync_result_writer;
GRANT EXECUTE ON FUNCTION public.sync_revoke(uuid) TO api_rw;
GRANT EXECUTE ON FUNCTION public.sync_poll(uuid) TO sync_grant_consumer;
GRANT EXECUTE ON FUNCTION public.sync_refusal(uuid) TO sync_grant_consumer;
GRANT EXECUTE ON FUNCTION public.sync_generation_leased(uuid) TO jobs_rw;
GRANT EXECUTE ON FUNCTION public.sync_quota_observation(text) TO jobs_rw;
GRANT EXECUTE ON FUNCTION public.sync_enqueue_manual(text,text,uuid,text,uuid,text,text,text,jsonb,text,text,boolean),
  public.sync_caller_for(uuid),
  public.sync_caller_decide(uuid,boolean,text[],text) TO api_rw;
GRANT EXECUTE ON FUNCTION public.sync_caller_prune() TO jobs_rw;
RESET ROLE;
-- Restore the archive's ACL order after the temporary CREATE grant.
REVOKE ALL ON SCHEMA public FROM sync_owner, chain_owner;
GRANT USAGE ON SCHEMA public TO sync_owner;
DO $$ BEGIN
  -- Migration 0151 creates the limit table and the chain_owner function together.
  IF pg_catalog.to_regclass('public.chain_limit') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA public TO chain_owner;
    SET LOCAL ROLE chain_owner;
    REVOKE ALL ON FUNCTION public.request_chain(uuid,text,uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.request_chain(uuid,text,uuid) TO api_rw;
    RESET ROLE;
  END IF;
END $$;
SQL
```

4. Provision a second isolated server using step 1 with a different name and
   port. This is a disposable grant reference, never the recovery target.
   On that reference only, apply fresh migrations from the exact same core
   version, using its `MIGRATOR_DATABASE_URL` in the environment. The
   migrator refuses hosts outside `DATABASE_ALLOWED_HOSTS`, so the block
   allows only that URL's host:

```bash migrate-reference
DATABASE_ALLOWED_HOSTS="$(node -e 'console.log(new URL(process.env.MIGRATOR_DATABASE_URL).hostname)')" \
  pnpm --filter @metrics-book/api db:migrate
```

Set `REFERENCE_SERVER` to the reference container's name and `RECOVERY_DIR` to
the private working directory. As `postgres` inside each container, this block
dumps the `metrics_book` schema with its database and per-role settings, and
every role with its memberships and settings. pg_dump clears `search_path`, so
no archived function runs. One random restrict key serves both dumps, so no
line is filtered. The psql query proves there is no large object, which the
schema dump omits. A difference stops recovery before any archived trigger fires.

```bash compare-schema
set -euo pipefail
umask 077
: "${REFERENCE_SERVER:?}" "${RECOVERY_SERVER:?}" "${RECOVERY_DIR:?}"
key=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
for side in REFERENCE RECOVERY; do
  server="${side}_SERVER"
  docker exec "${!server}" pg_dump --username=postgres --schema-only --no-comments \
    --create --restrict-key="$key" metrics_book > "$RECOVERY_DIR/$side-schema.sql"
  docker exec "${!server}" pg_dumpall --username=postgres --roles-only \
    --no-role-passwords --restrict-key="$key" > "$RECOVERY_DIR/$side-roles.sql"
  docker exec "${!server}" psql --username=postgres --no-psqlrc --tuples-only \
    --dbname=metrics_book --command="SELECT pg_catalog.format('large_objects=%s',
    pg_catalog.count(*)) FROM pg_catalog.pg_largeobject_metadata" >> "$RECOVERY_DIR/$side-schema.sql"
done
diff -u "$RECOVERY_DIR/REFERENCE-schema.sql" "$RECOVERY_DIR/RECOVERY-schema.sql"
diff -u "$RECOVERY_DIR/REFERENCE-roles.sql" "$RECOVERY_DIR/RECOVERY-roles.sql"
```

Then clear old logins and outbound authority as step 3's `migrator`, before
starting any API or sender:

```bash clear-logins
set -euo pipefail
psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname=metrics_book <<'SQL'
DO $$ BEGIN IF to_regclass('public.sync_grant') IS NOT NULL THEN
  IF greatest((SELECT max(expires_at) FROM public.sync_grant),
    (SELECT max(expires_at) FROM public.sync_verification)) >= clock_timestamp()
  THEN RAISE EXCEPTION 'Wait for sync expiry before restarting'; END IF;
END IF; END $$;
BEGIN;
DELETE FROM access_impersonation;
DELETE FROM oauth_access_token;
DELETE FROM oauth_refresh_token;
DELETE FROM device_code;
DELETE FROM verification;
DELETE FROM session;
DELETE FROM jwks;
-- restored-delivery-finalization:start
DELETE FROM public.action_send_grant;
UPDATE public.action_send
SET status='failed', reason='sender_failed',
    finished_at=greatest(clock_timestamp(),coalesce(started_at,requested_at))
WHERE status IN ('pending','waiting','sending');
UPDATE public.action_send SET continue_until=NULL WHERE continue_until IS NOT NULL;
UPDATE public.notification_delivery
SET status='failed', reason='sender_failed'
WHERE channel IN ('email','slack') AND status IN ('pending','sending');
UPDATE public.alert_message_event
SET status='failed', reason='sender_failed', review_pending=false, payload=null,
    outcome=coalesce(outcome,'send'), released_at=coalesce(released_at,clock_timestamp())
WHERE status IN ('pending','sending');
UPDATE public.alert_channel_event
SET status='failed', reason='sender_failed', review_pending=false, payload=null, not_before=null,
    released_at=coalesce(released_at,clock_timestamp())
WHERE status IN ('pending','sending');
-- restored-delivery-finalization:end
DELETE FROM public.change_record;
UPDATE public.change_horizon SET horizon = pg_current_xact_id();
COMMIT;
DO $$ BEGIN
IF EXISTS (SELECT FROM access_impersonation UNION ALL SELECT FROM oauth_access_token
  UNION ALL SELECT FROM oauth_refresh_token UNION ALL SELECT FROM device_code
  UNION ALL SELECT FROM verification UNION ALL SELECT FROM session UNION ALL SELECT FROM jwks)
THEN RAISE EXCEPTION 'a cleared login table holds rows'; END IF; END $$;
DO $$ BEGIN
IF EXISTS (SELECT FROM public.action_send_grant
  UNION ALL SELECT FROM public.action_send
    WHERE status IN ('pending','waiting','sending')
  UNION ALL SELECT FROM public.notification_delivery
    WHERE channel IN ('email','slack') AND status IN ('pending','sending')
  UNION ALL SELECT FROM public.alert_message_event WHERE status IN ('pending','sending')
  UNION ALL SELECT FROM public.alert_channel_event WHERE status IN ('pending','sending'))
THEN RAISE EXCEPTION 'restored outbound authority remains'; END IF; END $$;
SQL
```

Older archives may contain credentials excluded by current backups. This cleanup
expires every login and impersonation lease before traffic can resume. It keeps
people, bans, assignments, audit history and the initialized access state.
The compared schema holds the access guards and no archived trigger.
Curation homes, ordering, revisions and audit share the access snapshot; later
edits are lost. After fresh sign-in, targets resolve against served definitions.
Missing or hidden targets disappear from home and remain unavailable editor slots.
It also deletes the change records an older archive may hold and writes each
change horizon row anew, so no cached catalog or credential check from before
the restore holds (`docs/decisions/change_marks.md`).
The full-recovery test executes these blocks in this order.

An action or external notification pending in the archive may already have been
delivered after that backup. Recovery removes all restored action grants and
marks pending, waiting or sending actions and email/Slack deliveries as `sender_failed`.
Here that reason means the delivery outcome is uncertain, not that the
destination received nothing. Completed and failed history, payloads, audit
events and inbox deliveries remain intact. Do not requeue these rows. After
checking the destination, a person must make a new explicit request if another
delivery is needed. This step belongs only to recovery; ordinary configuration
reconciliation must not discard valid work.

The running totals of actions (`totals`) come back as they were at the backup. What was
pressed since then is not in them, so until the longest `within` has passed a person may do
more than their limit: up to what was done since the backup, once more. Where that matters,
take the action's roles away until then, or lower the limit in its policy.

What a waiting action kept for its next look (`action_send_wait`) is in no backup, so none is
woken after a restore: the sender ends one it finds as `sender_failed`. The same table holds what
an action kept for its Continue, so no send from before the backup can be continued after it.

Taking migration 0178 down drops what waits for people's answers (`assistant_request`) and ends
each send they approved for an assistant that has not left yet. What was sent stays.

Taking migration 0177 down drops what people let their assistants do (`assistant_choice`) and takes
the scope `apps:use` from every connected app. Each connection stays, without tools.

Taking migration 0175 down deletes what an open demo's guests sent, with its grants, also what was
on its way. What people sent stays.

Taking migration 0174 down closes the apps to an open demo's guests. The audit rows of their visits
stay until the nightly cleanup of anonymous history.

Taking migration 0173 down takes Continue away: what was kept for it goes, and a send that goes on
from another and has not ended does so, as `sender_failed` where a call may have changed something,
else as `connection_changed`. A running total then counts each send of such a chain, so a limit is
reached sooner until its `within` has passed.

Taking migration 0172 down drops the visits of apps (`app_visit`). The older api writes one audit
row for each token again. The audit rows stay.

Taking migration 0171 down ends every action that waits, since the older sender knows no wait: as
`sender_failed` where a call may have changed something, else as `connection_changed`.

Taking migration 0170 down drops the steps of every send, also of those that were sent. What
each send did stays.

Taking migration 0161 down and up again resets every total to nothing, since down drops the table
that holds them. Until the longest `within` has passed a person may do their whole limit once more.
The advice is the same: take the action's roles away until then, or lower the limit in its policy.

5. Rotate `AUTH_SECRET` through the configured secrets provider before API
   startup. Set `RECOVERY_API_IMAGE` to the reviewed project image of the exact
   backed-up core and project version. Inject its `DATABASE_URL` (`api_rw`) and
   `AUDIT_DATABASE_URL` (`audit_writer`) through the provider with host `postgres`,
   port `5432`, database `metrics_book`, using the recovery server's passwords.
   Supply `AUTH_SECRET`, `PUBLIC_BASE_URL`, `TRUSTED_PROXIES`, `GIT_SHA` and the
   project's sign-in provider variables the same way. No secret value goes in
   argv. Set unique `RECOVERY_NETWORK` and `RECOVERY_API` names and a free
   loopback `RECOVERY_API_PORT`. Set `BACKUP_SIDECAR` to the verified JSON sidecar.
   Set `RECOVERY_CERBOS_IMAGE` to the project's Cerbos image of the same version
   (the one `mb build` makes, with the project's policies and the shipped
   config) and a unique `RECOVERY_CERBOS` name.
   The first block creates a dedicated recovery bridge and prints its ID.
   Docker chooses the subnet by default. If the daemon's address pools are
   exhausted, set `RECOVERY_NETWORK_SUBNET` to a free, non-overlapping subnet
   in CIDR notation. Run the second block in the same shell, or set
   `RECOVERY_NETWORK_ID` to the printed ID in a new shell.
   The second block starts Cerbos from the project's policies as `stack/compose.yml`
   does, waits until it is healthy, then starts the recovered API, which refuses
   to start when Cerbos cannot decide. It uses no compose dependencies and
   opens no public listener. Its bridge permits outbound provider discovery.
   The old Postgres service and its volume remain stopped. The API makes
   a new issuer key before listening. The connection probe runs inside that API
   container using its configured connection, and compares all three counts
   before any verification writes. The API records each pass in which it
   compiles its pages ahead: `pages:closed_trends` once after a start,
   `pages:boot` once too when it reaches anfra, and `pages:midnight` once in the
   last 15 minutes before 00:00 UTC. The probe leaves those three out, at most
   one of each, recognised by every field that says who wrote them and by a time
   after this container started. Any other new row fails the comparison, a second
   one of the same pass included. One failure does not mean a bad restore: a
   backup taken while an alert check was pending. The recovered API finishes that
   check and writes an `alert_check_recipient` row for each recipient. Read the
   new `audit_event` rows before you discard a restore.
   The next block compares the migration hash.
   A healthy empty database cannot pass these checks.

```bash create-recovery-network
set -euo pipefail
: "${RECOVERY_NETWORK:?}"
RECOVERY_NETWORK_ID=$(docker network create ${RECOVERY_NETWORK_SUBNET:+"--subnet=$RECOVERY_NETWORK_SUBNET"} "$RECOVERY_NETWORK")
printf '%s\n' "$RECOVERY_NETWORK_ID"
```

```bash start-api
set -euo pipefail
: "${RECOVERY_NETWORK_ID:?}" "${RECOVERY_SERVER:?}" "${RECOVERY_API:?}"
: "${RECOVERY_API_IMAGE:?}" "${RECOVERY_API_PORT:?}" "${BACKUP_SIDECAR:?}"
: "${RECOVERY_CERBOS:?}" "${RECOVERY_CERBOS_IMAGE:?}"
docker network connect --alias postgres "$RECOVERY_NETWORK_ID" "$RECOVERY_SERVER"
docker run --detach --name "$RECOVERY_CERBOS" --network "$RECOVERY_NETWORK_ID" \
  --network-alias recovery-cerbos --user=10001:10001 \
  --read-only --tmpfs=/tmp:size=16m --tmpfs=/.cache:size=16m --cap-drop=ALL \
  --pids-limit=512 --init --security-opt=no-new-privileges --memory=256m --cpus=0.5 \
  "$RECOVERY_CERBOS_IMAGE"
for attempt in {1..60}; do
  test "$(docker inspect --format '{{.State.Running}}' "$RECOVERY_CERBOS")" = true
  if docker exec "$RECOVERY_CERBOS" /cerbos healthcheck --config=/config/config.yaml --kind=http; then break; fi
  sleep 1
done
docker run --detach --name "$RECOVERY_API" --network "$RECOVERY_NETWORK_ID" \
  --publish="127.0.0.1:$RECOVERY_API_PORT:3000" --user=10001:10001 \
  --read-only --tmpfs=/tmp:size=64m --cap-drop=ALL --pids-limit=512 --init \
  --security-opt=no-new-privileges --memory=512m --cpus=1 \
  --env DATABASE_URL --env AUDIT_DATABASE_URL --env AUTH_SECRET \
  --env PUBLIC_BASE_URL --env TRUSTED_PROXIES --env GIT_SHA \
  --env OIDC_ISSUER --env OIDC_PROVIDER_ID --env OIDC_CLIENT_ID --env OIDC_CLIENT_SECRET \
  --env MICROSOFT_TENANT_ID --env MICROSOFT_CLIENT_ID --env MICROSOFT_CLIENT_SECRET \
  --env GOOGLE_CLIENT_ID --env GOOGLE_CLIENT_SECRET \
  --env APP_ORIGINS --env CONNECTION_ORIGINS \
  --env PROJECT_ROOT=/project --env LOG_LEVEL=info \
  --env ANFRA_URL=http://anfra:7878 --env CERBOS_URL=http://recovery-cerbos:3592 \
  --entrypoint=node "$RECOVERY_API_IMAGE" dist/main.js
for attempt in {1..60}; do
  test "$(docker inspect --format '{{.State.Running}}' "$RECOVERY_API")" = true
  if docker exec "$RECOVERY_API" node -e 'fetch("http://127.0.0.1:3000/health").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'; then break; fi
  sleep 1
done
RECOVERY_API_STARTED=$(docker inspect --format '{{.State.StartedAt}}' "$RECOVERY_API")
export RECOVERY_API_STARTED
docker exec -i --env RECOVERY_API_STARTED "$RECOVERY_API" node --input-type=module -e '
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { readDatabaseUrl } from "./dist/config.js";
const expected = JSON.parse(readFileSync(0, "utf8"));
const pool = new pg.Pool({connectionString: readDatabaseUrl(process.env, "DATABASE_URL")});
try {
  // The rows this API wrote about its own start, each pass counted once.
  const own = [process.env.RECOVERY_API_STARTED, "service_account", "compile_ahead", "api", "compiled_sql", "allow", ["pages:boot", "pages:closed_trends", "pages:midnight"], []];
  const {rows} = await pool.query(`select (select count(*) from public.run)::text as "public.run", (select count(*) - count(distinct resource_id) filter (where at >= $1 and principal_kind = $2 and principal_id = $3 and via = $4 and client_id is null and session_id is null and action = $3 and resource_kind = $5 and decision = $6 and resource_id = any($7) and roles = $8::text[]) from public.audit_event)::text as "public.audit_event", (select count(*) from public.catalog_node)::text as "public.catalog_node"`, own);
  assert.deepEqual(Object.fromEntries(Object.entries(rows[0]).map(([k,v])=>[k,Number(v)])), expected.sentinels, "API connection sentinel counts differ");
  const identity = await pool.query("select current_database() as database, current_user as role");
  assert.deepEqual(identity.rows, [{database: "metrics_book", role: "api_rw"}]);
} finally { await pool.end(); }
' < "$BACKUP_SIDECAR"
```

Set normal `PG*` variables to the restored server as `migrator`. Supply the
three role password variables from the provider for the live role probes.
The audit probe fails unless its insert reports one row.
Each write is rolled back. The test runs this exact block.

```bash verify-restore
set -euo pipefail
actual_version=$(psql -X --set=ON_ERROR_STOP=1 --tuples-only --no-align --command='SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1')
expected_version=$(uv run python -c 'import json,os; print(json.load(open(os.environ["BACKUP_SIDECAR"]))["schema_version"])')
test "$actual_version" = "$expected_version"
test "$(psql -X --set=ON_ERROR_STOP=1 --tuples-only --no-align --command='SELECT count(*) FROM jwks')" = 1
PGUSER=api_rw PGPASSWORD="$API_RW_PASSWORD" psql -X --set=ON_ERROR_STOP=1 --command='SELECT count(*) FROM "user"'
PGUSER=audit_writer PGPASSWORD="$AUDIT_WRITER_PASSWORD" psql -X --set=ON_ERROR_STOP=1 <<'SQL'
BEGIN;
INSERT INTO audit_event(request_id,principal_kind,principal_id,action,resource_kind,resource_id,decision,status,reason,via)
VALUES(gen_random_uuid(),'person','recovery_probe','read','dataset','recovery','allow','ok','policy','api');
\if :ROW_COUNT
\else
DO $$ BEGIN RAISE EXCEPTION 'audit probe row did not land'; END $$;
\endif
ROLLBACK;
SQL
PGUSER=jobs_rw PGPASSWORD="$JOBS_RW_PASSWORD" psql -X --set=ON_ERROR_STOP=1 <<'SQL'
BEGIN;
INSERT INTO run(job,trigger,git_sha,status) VALUES('noop','manual',repeat('a',40),'running');
SELECT expire_query_results();
ROLLBACK;
SQL
```

An isolated `restore_sandbox` uses `restore_owner` and additionally passes
`pg_restore --no-privileges`. Never use that flag for app recovery or use
`--clean` against the existing app database.

6. Keep public routing closed. Connect the recovered API to the project's
   existing `app`, `query` and `edge` networks by their full Docker names with
   `docker network connect "$PROJECT_APP_NETWORK" "$RECOVERY_API"` (repeat for
   `PROJECT_QUERY_NETWORK` and `PROJECT_EDGE_NETWORK`). This lets it reach
   anfra and the sign-in provider, while the dedicated recovery network still
   resolves `postgres` to the recovery server. Keep the old Postgres stopped so
   it cannot advertise that alias. Use a loopback connection or operator tunnel
   for sign-in. Reassess user access against the current project rules. Everyone
   signs in again; token-free `account` subjects still find the original user.

   Sign in as an administrator on that isolated URL. A deployment that signs
   in with passwords has none after a restore: `password_credential` and
   `password_link` are never in an archive. There, the operator runs
   `mb access recover-admin --email ADDRESS --provider password --reason TEXT
   --json` locally through the recovery migrator environment, with
   `PUBLIC_BASE_URL` set to the isolated URL, and opens the printed
   `set_password_link` (or `set_password_path` on that URL) to set the admin's
   password and sign in. Once signed in, the admin issues
   `mb access password-link ADDRESS --url "$RECOVERY_URL" --json` for every
   other password person and hands each link over: every password person needs
   a new link after a restore. Until another administrator has set a password
   again, they do not count as "another administrator": an administrator can then
   give a `sensitive` permission of an app to themselves. It is recorded, and the
   app's owner is told. List connections with
   `mb connections list --url "$RECOVERY_URL" --json`, then revoke each old
   connection/consent using `mb connections revoke "$CONNECTION_ID" --url
"$RECOVERY_URL" --json`. For every declared service account, revoke each old
   public signing key with `mb sa revoke "$SERVICE_ACCOUNT" --kid "$KID" --url
"$RECOVERY_URL" --json` and each API key with `mb sa api-key revoke
"$SERVICE_ACCOUNT" --id "$API_KEY_ID" --url "$RECOVERY_URL" --json`. Inventory
   public key ids from the restored key tables and the service account declarations.
   Revoke and reissue all service account keys and consents. Rotate all OAuth
   client secrets at their registration owners and at the configured sign-in
   providers before enabling them again. API key digests are plain SHA-256:
   rotating `AUTH_SECRET` does not invalidate API keys or public-key client
   credentials. Lost revocation records cannot be replayed from the lost database.

   The `warehouse` database is empty: this app backup contains no warehouse
   data. Rebuild it from the reviewed project's sources by running the declared
   load and transform jobs through `mbr run <job>` in the recovered jobs image,
   then its declared publish job. Reconcile business totals before opening
   traffic. Check what is paused with `mb access pauses --url "$RECOVERY_URL" --json`:
   an app or a connection paused after the backup was made runs again. Pause it
   again before you open traffic or start a sender. Verify provider sign-in,
   audit writes and a recorded job, then direct the reverse proxy to the recovered
   loopback API and resume scheduled jobs. The recovered `jobs` needs the api's
   `APP_ORIGINS` and `CONNECTION_ORIGINS`: with other values no action is sent, and with
   neither set anywhere a restored staging sends to production.

The dump excludes `action_send_result`, `action_send_row`, `action_send_wait`, `app_visit`,
`assistant_choice`, `assistant_request`, `query_execution`, all three `query_result*` tables,
`report_preview`, `session`, `verification`, `oauth_access_token`,
`oauth_refresh_token`, `device_code`, `jwks`, `access_impersonation`,
`sync_caller`, `password_credential` and `password_link` data.
`access_assignment` and `access_state` data remain for operator review.
The sandbox skips archived access function bodies and triggers. It installs
the five access CHECK helpers from trusted core literals before table restore.
`account` rows remain,
with passwords and access, refresh and ID tokens prohibited by a database constraint.

Live explain detail payloads expire after 30 days in batches of 1,000. A backup
can retain earlier plans until that backup expires. `job_request.args` still
holds SQL literals pending issue 15. `run_step.log_tail` and `run.error` also
survive retention and enter backups. Seven proven valid newest pairs are
protected; missing backups or failed cleanup can extend retention past 30 days.
Expiry hashes newest first and stops hashing after seven valid pairs. Its hash
budget scales with up to seven candidate ciphertext sizes at a floor of 16 MiB/s,
plus 30 seconds for metadata, within the backup job's 600-second wall limit. A bound
or read error fails the job visibly after recording its result. Inspect
`corrupt_found`, deletion counts, `future_rejected`, `unsafe_rejected`,
`unchecked_ids`, `expiry_validation_incomplete` and deferred work.

The worker is non-dumpable and uid 1000 steps cannot read its uid 1001 process
or provider files. Trusted in-process jobs still hold its credentials.
Confirm the generated monitoring profile
has `metrics_book_job_deadline_missed`, absent-series checks,
`metrics_book_job_schedule_stale` and a Gatus heartbeat before relying on missed
backup alerts. `job_last_success_timestamp_seconds` alone does not alert when
no request ran; static exit-code alerts only catch recorded failures.
