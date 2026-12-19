# Provision sync database identities

`stack/postgres/init/03_sync_roles.sql` provisions three worker identities.
It also provisions NOLOGIN `sync_owner`, with only migrator allowed to assume
it explicitly, without inheritance or membership administration. App migration
0039 grants its required DML and transfers the sync security-definer functions.
NOLOGIN `chain_owner` is provisioned under the same rules. App migration 0151
gives it the few column rights `request_chain` needs and makes it that
function's owner. Provision it before that migration, on every project.
The worker identities receive CONNECT only. The script creates no tables,
functions, worker or delivery path.
Projects without syncs, connection actions or enabled notification channels need
no new secret and keep these roles NOLOGIN.

| Role | Database | Later grant owner |
| --- | --- | --- |
| `sync_grant_consumer` | `metrics_book` | The app grant migration grants bounded grant-consumption operations, never grant issuance. |
| `sync_result_writer` | `metrics_book` | The app grant migration grants only constrained result-event insertion, never decision insertion or audit-history reads. |
| `warehouse_export_reader` | `warehouse` | The retained-run grant lifecycle grants SELECT on eligible retained run relations and retires those grants. |

The three worker roles start NOLOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB,
NOCREATEROLE, NOREPLICATION and NOBYPASSRLS, without passwords or memberships.
CONNECT exposes no app tables, audit history or source schemas.
The export reader is distinct from `warehouse_reader`, which reads served views.
It receives no raw access, DDL, writes or ability to assume the warehouse owner.
No owner-login fallback is approved.

The script is transactional. Its advisory lock serializes calls in the same
database. First start connects to `POSTGRES_DB`; the operator step connects to
`metrics_book`, so those calls do not share a lock. A cross-database race to
create a role fails closed at `CREATE ROLE` and rolls back; retry the script.
Reruns preserve compatible roles, passwords, LOGIN settings and memberships.
A worker role with elevated attributes, INHERIT, global or per database settings,
memberships in either direction or object ownership causes a refusal.
The script does not repair that state or reset any existing identity.
A person must review unexpected privileges before retrying.
The cluster script does not certify existing object ACLs. Before activation,
the app grant migration and retained-run grant lifecycle must verify those ACLs
through their security tests.

## Fresh volumes

The official Postgres entrypoint runs the init directory in filename order.
`01_roles_and_databases.sh` creates the databases and removes public CONNECT;
`02_access_owner.sql` provisions access ownership; `03_sync_roles.sql` adds
these inert identities. No sync password is required for first start.
`sync_assets.py` copies the whole directory into the CLI and example.

## Existing volumes

The Postgres health check replays both owner scripts every 5 seconds in production.
Review the core upgrade before restarting. CONNECT returns at the next health check.
Stop a worker with NOLOGIN or pg_hba.conf, never REVOKE CONNECT. For manual provisioning,
verify the mounted script matches the reviewed version and run it as the local
cluster administrator before applying sync app migrations:

```bash
docker exec <project-postgres-container> psql \
  --no-psqlrc --no-password --username=postgres --dbname=metrics_book \
  --set=ON_ERROR_STOP=1 \
  --file=/docker-entrypoint-initdb.d/03_sync_roles.sql
```

Use the deployment's approved administrator connection if local socket access
is unavailable. Keep credentials off command lines and out of saved output.
Never rerun `01_roles_and_databases.sh` against an existing volume.
Never grant CREATEROLE, superuser or any role membership to runtime roles.
Migrator holds only the script's restricted sync_owner and chain_owner memberships.

Missing provisioning fails closed: authentication cannot use a missing role,
and app GRANT statements naming it fail with SQLSTATE 42704.
The app grant migration must require these identities before installing sync
privileges. Migrator cannot create them. Do not catch that
failure and continue or substitute `jobs_rw`, `audit_writer` or a warehouse owner.
Apply migration 0039 after provisioning sync_owner, including on no-sync projects.

Enabling syncs later requires separate person-provisioned login credentials
under declared secret names, scoped to the consuming sync step.
Declare those names through the approved feature's secret contract before use.
Only a person enables LOGIN and sets or rotates passwords through the approved
operator workflow. This script never enables LOGIN or reads a password.
Production `pg_hba.conf` refuses these identities by default. The explicit
delivery workflow below installs only the selected role/database SCRAM rules.
Required credentials and grants must fail closed when absent; this document
does not authorize activation or introduce undeclared environment variables.

## Connection actions and notifications

Action-only and notification-only images enable the isolated jobs sender without
enabling the API's reverse-ETL approval workflow. Their jobs catalog needs no
sync owner or CODEOWNERS file. Startup requires `SYNC_GRANT_DATABASE_URL` for
`sync_grant_consumer`; it does not require `SYNC_RESULT_WRITER_DATABASE_URL` or a
warehouse export reader when there are no syncs. Existing identity, credential
size, definition digest, monitoring and private-state checks still apply.

After reviewing the project and this sensitive-path change, a person runs:

```bash
mb secrets provision --host-env /etc/metrics-book/NAME.env \
  --compose-override /etc/metrics-book/NAME.override.yml \
  --enable-delivery --dry-run --json
```

The dry run lists names, roles and paths only. The same command without
`--dry-run` prepares missing passwords and jobs URLs; it never contacts Postgres.
The override is required for both env and sops. Infisical retains its existing
manual operator setup. Connection actions and notifications select only
`sync_grant_consumer`. Actual sync declarations also select `sync_result_writer`;
only Postgres syncs select `warehouse_export_reader`. The API receives none of
these credentials. Existing URL/password pairs are preserved; a URL without its
matching host password refuses before writing.

Recreate the Postgres service with the usual deployment environment and generated
override. `05_sender_hba.sh` admits only selected roles to their one database,
using SCRAM, through a generated names-only HBA include. The include lives in
the data directory, `/var/lib/postgresql/18/docker/metrics-book-sender-hba.conf`,
which only postgres and root can write. Default installations
have an empty include and all three roles remain NOLOGIN. Then the person runs
the returned `activation_command`, which invokes
`bash /docker-entrypoint-initdb.d/activate_sender` as postgres in that container.
This extensionless script is deliberately not an automatic init script. It
validates role attributes, settings, ownership and memberships transactionally,
then enables only the selected logins using environment-held passwords. It does
not grant data privileges or substitute another role. SQL statement logging is
disabled before password statements. Afterward, restart jobs for release preflight.

Neither init replay nor a healthcheck enables LOGIN or changes passwords. An
operator can stop a role with NOLOGIN and it stays stopped across those replays
and restarts. To close its authentication rules too, remove the opt-in mapping
and recreate Postgres. Keep `--enable-delivery` on later provisioning calls while
the host file retains that opt-in; dropping it accidentally is refused.
No implementation task or test run authorizes production activation or reading
its credential. Formal security review remains required before deployment.

## Evidence and review

`apps/api/src/db/sync-roles_security_test.ts` uses the real init chain and
synthetic login credentials. It checks role attributes, memberships, reruns,
password preservation inside Postgres, database isolation, denied data access,
owner-assumption refusals and migrator's inability to provision missing roles.
Its temporary credentials are removed after the file finishes.

The security review covers B4 database identities and B5 least privilege.
The operator opt-in adds narrowly scoped authentication for the isolated sender.
Default installations remain disabled. App authorization, guarded delivery and
the retained-run grant lifecycle keep their own security reviews.
