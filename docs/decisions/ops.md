# Inspect evidence and queue bounded operations through the API

Phase 7 ops shares the API's credentials, Cerbos decisions and audit log.
Definitions and budgets change in git. No ops adapter edits them.
`mb help ops` links every registered leaf to its command reference.
`docs/build/phase-7-contracts.md` defines the wire reports and queue bodies.

## Reads, acceptance and uncertainty

Ops routes authenticate for the API audience before parsing. MCP-audience
tokens are refused and no ops tool is exposed through MCP. Cerbos decides
before work; failure to record a decision or result refuses work or its answer.
Read reports, request inspection and queue writes have separate small pools.
They do not borrow credential-check connections.
`ops_run` also returns the run's own `started_at` from the `run` row, so
`mb verify` can tell a rollback from a forward publish.

All queue requests require a person. Explain and disk need `ops/queue`;
bench, rollback and manual restore-test need `ops/rollback`; a run of the whole
chain needs `ops/run`. Bearers also need
the one-hour, nonrefreshable CLI `ops:write` grant. Browser sessions retain
their origin and Cerbos checks. The runner independently schedules the monthly
restore-test. Production agents remain read-only.

A person whose role holds `ops/run` starts the whole chain (`ops_start_chain`,
`docs/specs/2026-12-18-run-now.md`). The database is the authority: a guard
refuses `api_rw` every direct insert into `job_request` but the seven jobs the API
queues, and `request_chain`, owned by `chain_owner`, sets the job, its empty
arguments and its trigger itself. It holds one transaction lock while it checks
an open rollback, a served one and the day's limit, which the build worker wrote
to `chain_limit` and the API may only read. It refuses a caller whose transaction
is not read committed, and counts by the clock, so neither an old snapshot nor a
transaction held open overnight gets past the limit. What the API reads first only
words the refusal. The `chain_start` allowance is 5 an hour for a person, a constant: the
day's limit is the one a project has a reason to change. Its first refusal in a
window is audited and later ones are not, so a flood cannot grow the log. Who
started a run is read from the audit's decision row, never from `requested_by`,
which the jobs lane writes as it likes, and only for `admin/read_access`. The
same row keeps what the person confirmed.
This stops being right when a run needs arguments, or a source can load alone.

HTTP 202 means accepted. `queued` and `running` are not completion.
A passed request needs exactly one bounded, typed `ops/result` step with the
run's SHA and the job's report kind. Failed/skipped runs expose fixed metadata,
never `run.error` or `log_tail`. The API trusts the runner's scalar strings;
redaction belongs to the result writer. It does not scrub them a second time.

Read admission holds `ops_job_admission`, with 20 pending globally and five per
principal. Mutation jobs use database unique indexes for one pending request
per kind. Neither Cerbos nor audit waits inside the admission transaction.
The runner's schedule inserts do not use that read-admission lock.
`ops_write_uncertain` means commit or result-audit acknowledgement was lost.
Inspect the known id; never replay the POST, including after a 404.

The CLI preserves `ApiClient.call`, `execute_read`, `WireReply` and Result.
Credentials from the environment remain bound to `MB_URL`. Options belong on
the leaf; remote text goes through `cell()`. JSON stdout is one Result with
all measurements and structured refusals. Exit codes are 0/1/2 for completed
action, refusal/failed check and misuse. Enqueue `--wait 0` completes only the
submission. Offline `--dry-run` sends nothing and leaves authorization unchecked.

Top returns at most 100 ranked measurements and 100 prune notices. The wire
contract covers both groups. When more than 100 prune notices exist, `checks`
carries `prune_notices_dropped` with the number cut (`passed: false`, `value`
the count). No ops report pages (`next_cursor` is always null), so top counts
the cut instead of adding a cursor; the check needs no schema change and the
CLI already prints and returns checks. `top` does not fail on checks, so the
exit code stays 0.

## SQL and budget evidence

Every query answer carries its server audit id as `request_id`, and `explain
query:<request_id>` accepts it. It is not the `X-Request-Id` header, which names
the HTTP request: one request can run several queries (an MCP batch), so each
query gets its own id.

`query_execution` stores API-selected compiled SQL under the server's audit id,
with a database byte bound of 262144 and 30-day read expiry. It can hold filter
literals. `api_rw` inserts and reads; `jobs_rw` reads and deletes; `backup_reader`
can read but dumps exclude the rows. A jobs credential can erase recent evidence,
while audit stays append-only. A trace means execution may have happened, not
that an answer reached the caller.

SQL and plans require current dataset query permission at enqueue and every
inspection as well as ops permission. An allowed reader can see another person's
literals, except in a query whose caller saw a policy tag in the clear that this
reader sees masked: its SQL, hash and plan are withheld, as for a dataset with
row rules (`apps/api/src/services/clear-evidence.ts`). Hidden query evidence is indistinguishable from missing evidence.
`mb ops queries` lists ten statements, each by its slowest run. The answer
warm-up runs every page's SQL after a publish and waits behind readers, so its
SQL takes only the places readers' SQL leaves free, and a reader's run stands
for a statement both ran. That run may be a kept answer, so the row also gives
the warm-up's slowest run (`warm_up_ms`) and ranks by the slower of the two.
`warm_up_only` marks SQL no reader ran, and `--slow` keeps SQL that either ran
slowly. Both times include the wait for a free engine slot, and the warm-up
waits behind every reader, so its time can overstate what the SQL costs.
Model inspection checks the latest passed catalog SHA first. With a stale
catalog, an exact hidden model request id can return 409 with the sync id where
a random request id returns 404; it still requires `ops/read`.

Plans now use plain EXPLAIN. DuckDB compressed materialization is disabled to
avoid statistics minima in plans. Earlier EXPLAIN ANALYZE exposed runtime join
filter values. Any future execution/profiling surface needs a raw-data right,
audit and authorization tests before exposure. Build artifacts and model plans
remain raw build data, never generic top/run/diff evidence.

Budgets are reviewed `perf/budgets.yml`, loaded once from a regular, confined
file at startup. Missing means no limits; malformed stops startup. The loader
bounds the file to 256 KiB, 100 entries and 100 aliases, refuses duplicate keys,
and uses the generated schema with integer maximums up to 2^53-1.
Checks read one read-only repeatable-read snapshot with 5-second statements.
The unauthenticated `measure(now)` helper must remain behind an authorized caller.
Quiet query evidence passes with `no_evidence`, null value and exit 0.
Missing required evidence and stale/failed transforms fail. Unknowns remain
null; embedding budgets and usage are integer micro-dollars.

## Isolated benchmark and recovery

Bench permits finite `0 < scale <= 10` and 900 seconds, including bounded
cleanup. It runs bundled sample pipelines under the build/run locks with no
paid embeddings. Scratch is a separate DuckDB file or Postgres database with
one `benchmark_owner`, which must not connect to live databases. Live readers
exclude `trigger=bench`. Failed cleanup preserves its claim for operator recovery.
`docs/operations/benchmark-recovery.md` is the person's recovery procedure.

Nightly backup streams local PostgreSQL 18.7 custom pg_dump into age 1.3.2.
`BACKUP_URI` is worker-private, uid 1001, directory 0700 and members 0600.
It contains app state, audit and run history, password hashes and persistent
credential records, but excludes issuer keys, sessions, reusable OAuth tokens,
query-result rows and SQL traces. Plans in older run steps can enter backups.
The caches of compiled SQL (`compiled_sql`) and of warehouse answers
(`kept_answer`) are left out too, rows and backup_reader's SELECT: they hold
warehouse data, masked but still data, and readers rebuild them.
The containers' reports on their secrets (`secret_report`, `secret_report_item`)
are left out the same way: each container reports again after a restore.

The street map (`map_tile_set`, `map_tile`) is left out too, rows only: it is
public data, and the `map_tiles` job fetches it again after a restore.
Retention removes old recognized artifacts after 30 days, protecting seven
valid newest pairs. Missing backups or failed expiry can extend retention.

Age and the sidecar checksum detect corruption, not the sender. There is no
signed manifest or signing key. Trusted in-process jobs can forge archives;
uid 1000 steps cannot access the backup directory. The monthly test runs in
`restore` against its own capped `restore_sandbox`, never live Postgres.
It checks migration hash and sentinels, without claiming authenticity.
Full recovery requires a person, fresh infrastructure, grant verification,
AUTH_SECRET rotation and credential revocations in
`docs/operations/backup-restore.md`. The app archive contains no warehouse data.

## Operator prerequisites on existing volumes

First-start scripts run only on an empty data directory. Restarting an existing
volume does not provision roles or extensions. Never remove/reset live data
to make a migration pass. A person reviews the existing catalog and a
provisioning change against `stack/postgres/init/01_roles_and_databases.sh`.
Apply it in a maintenance window with the stack stopped and a verified backup.
This is operator work, not an agent production action or a shipped upgrader.

Supply the bootstrap administrator through libpq's named `PGHOST`, `PGPORT`,
`PGDATABASE`, `PGUSER` and `PGPASSWORD` inputs from the person's provider.
Do not put credentials in argv, SQL files, shell history or logs. The initializer
uses psql `\getenv` and quoted variables rather than interpolating passwords.
Review existing roles before CREATE/ALTER; do not blindly rerun the initializer.

| Named password input | Required role boundary |
|---|---|
| `MIGRATOR_PASSWORD`, `API_RW_PASSWORD`, `AUDIT_WRITER_PASSWORD`, `JOBS_RW_PASSWORD` | Existing non-superuser app roles and their migration-owned column grants. |
| `WAREHOUSE_PASSWORD`, `WAREHOUSE_READER_PASSWORD` | Warehouse owner and separate marts-only reader. |
| `WAREHOUSE_DIAGNOSTICS_PASSWORD` | Read raw/build tables and future warehouse-owner objects, no write or owner role. |
| `WAREHOUSE_PUBLISHER_PASSWORD` | Seal and prune published generations in the warehouse database only; no role membership either way, and no step receives it. |
| `BENCHMARK_OWNER_PASSWORD` | Own warehouse_benchmark only; no CONNECT to live databases or other memberships. |
| `BACKUP_READER_PASSWORD` | Read app tables/sequences, including future migrator objects, with activity views revoked. |
| `POSTGRES_EXPORTER_PASSWORD` | LOGIN plus stock pg_monitor; exporter-only DATA_SOURCE_NAME. |

The publisher login needs operator setup on a volume made before it existed.
The healthcheck's replay of `04_publication.sql` creates `warehouse_publisher`
there without LOGIN, so a seal or prune refuses with
`publisher_login_unavailable` until a person runs these steps. The VM guide defines `dc` in
[step 3](../../apps/docs/src/content/docs/deploy/vm.md#step-3):

Run `mb secrets provision --host-env /etc/metrics-book/<stack>.env` (replace `<stack>`
with the deployment's name; with provider env add `--compose-override
/etc/metrics-book/<stack>.override.yml`; add `--postgres-host <host>` if the warehouse
host is not postgres; with infisical, which provision refuses, set
WAREHOUSE_PUBLISHER_PASSWORD in the host env file and
WAREHOUSE_PUBLISHER_DATABASE_URL in its jobs folder with user warehouse_publisher
on the warehouse URL's host, port and database, using the host file's
WAREHOUSE_PUBLISHER_PASSWORD). Use `dc` from the VM guide, step 3, with this deployment's project
name, host env file and overrides. Recreate both with `dc up -d --wait --force-recreate
postgres jobs`. On a volume made before this login existed, run `dc exec postgres psql
--username=postgres --dbname=metrics_book --no-psqlrc`, then `\getenv publisher_password
WAREHOUSE_PUBLISHER_PASSWORD` and `alter role warehouse_publisher login password
:'publisher_password';`. Keep values off command lines and out of history.

The psql session connects as the superuser over the container's socket, to
`metrics_book`. The project login owns `warehouse`, whose defaults could change
the session. The value stays in the container's environment. psql history holds
only the variable reference, and the server disables password statement logging.

A `publisher_role` refusal with value `user` or `server` needs this URL repair:

Remove the wrong URL before provisioning again. With sops, run `mb secrets remove
WAREHOUSE_PUBLISHER_DATABASE_URL --container jobs`. With provider env, delete the
JOBS_WAREHOUSE_PUBLISHER_DATABASE_URL line from the host env file. Run `mb secrets
provision --host-env /etc/metrics-book/<stack>.env` (replace `<stack>` with the
deployment's name; with provider env add `--compose-override
/etc/metrics-book/<stack>.override.yml`; add `--postgres-host <host>` if the warehouse
host is not postgres; with infisical, which provision refuses, set
WAREHOUSE_PUBLISHER_PASSWORD in the host env file and
WAREHOUSE_PUBLISHER_DATABASE_URL in its jobs folder with user warehouse_publisher
on the warehouse URL's host, port and database, using the host file's
WAREHOUSE_PUBLISHER_PASSWORD). Use `dc` from the VM guide, step 3, with this
deployment's project name, host env file and overrides. Recreate jobs with `dc up -d
--wait --force-recreate jobs`. Keep values off command lines and out of history.

Use the pinned pgvector Postgres 18 image. A bootstrap superuser installs vector
and pg_stat_statements in metrics_book before app migrations. Preserve other
preloads when adding pg_stat_statements; a preload change requires a planned
server restart. Keep utility tracking off before role/password statements, and
keep error verbosity terse with statement logging disabled for SQL evidence.
Existing captured password statements require an operator to reset statistics
and rotate affected passwords. Revoke PUBLIC activity-view/function grants as
in the initializer. Apply the real Drizzle migrations as migrator afterwards.

Provision restore_sandbox from its separate initializer, never inside live
Postgres. It uses a NOLOGIN database owner and a non-owner restore login with
only inherited CONNECT/TEMP and schema CREATE, not database CREATE.
Runtime inputs are BACKUP_DATABASE_URL/BACKUP_AGE_RECIPIENT for jobs and
RESTORE_REQUEST_DATABASE_URL, RESTORE_DATABASE_URL, RESTORE_ADMIN_DATABASE_URL
and BACKUP_AGE_IDENTITY for restore. The host supplies these without revealing
values. Existing roles, memberships, extension ownership, CONNECT isolation and
grant matrix must be checked on a throwaway copy before live provisioning.
The operator installs this procedure on the VM; that production check is still owed.

This decision stops being right when ops must accept unreviewed SQL, project
jobs become untrusted in-process code, or recovery needs authenticated archives.
Those cases need new boundaries and a security review. The API serves the laptop
VictoriaMetrics ops/read proxy. `mb verify-baseline` and `mb verify` read production
as `agent_readonly`; operators install the host unit and offsite backup timer.
Linux installation evidence is still owed in `docs/decisions/evidence/host_unit_linux.md`.
