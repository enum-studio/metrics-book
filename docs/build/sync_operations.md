# Call constrained sync operations

Issues 07, 08, 09 and 11 consume migration 0038/0039 through these operations.
The TypeScript entry points are `apps/api/src/db/sync-grants.ts` and
`sync-verification.ts`. They require a branded `DeadlinedPool` from `deadlinedPool`, allocate
no listener or worker, and activate no delivery path. The factory sets statement
and client deadlines. The sync caller must set a finite maxWaiting when creating
its pool. The shared factory preserves waiting behavior for other callers.

Each mutation is one parameterized SELECT in its own implicit transaction.
The promise resolves only after PostgreSQL's deferred commit checks succeed.
Decision and verification audit insertion happens inside the same database
operation. Do not add a separate decision audit write. Do not hold a database
transaction across Cerbos, GitHub, warehouse reads or HTTP sends.
Failed verification (`valid: false`) and revocation retry sync.busy and
admission refusals (sync.unavailable before acquiring a connection), with
waits of 100 ms, 200 ms, 400 ms, 800 ms, then at most 1 s, for up to 30 s total.
Each attempt owns a new implicit transaction and releases its connection before
waiting. A caller still holding sync.busy after that must retry before the next
scheduled refresh. Issuance, consumption and every other failure never retry.
Tests may lower the cap with the options argument retryDeadlineMs, never an
environment variable. A zero, negative or NaN cap disables retries. An optional
signal stops retries and returns the last refusal. The SQL helper accepts only
the SYNC_SQL literal union.

Python calls the same literal SQL with psycopg `%s` placeholders. UUIDs are
UUID/string parameters, text arrays are lists of strings, quotas are JSONB,
and timestamps are timezone-aware datetimes. TypeScript returns `Date` values.
All names below match exported snake_case parameter/result shapes.
Use psycopg autocommit for these operations. A returned grant or deadline is
authority only after commit succeeds, including deferred constraint checks.

| Operation | Role | Positional parameters | Scalar result |
| --- | --- | --- | --- |
| `sync_verify` / `verifySync` | api_rw | valid, repository, branch, git_sha, definition_digest, ownership_digest, lifetime_seconds | evidence UUID |
| `sync_admit` / `admitSync` | jobs_rw or sync_grant_consumer | sync_name, source_run_id, invocation_run_id, definition_digest, ordinal, operation, rows, bytes, requests, callback_requests, request_id | request UUID |
| `sync_decide` / `decideSync` | api_rw | request_id, allowed, repository, branch, git_sha, definition_digest, ownership_digest, principal, fields, origin, manifest_digest, lease_seconds, quotas, column masks, masking decision | grant UUID or null for deny |
| `sync_poll` / `pollSync` | sync_grant_consumer | request_id | grant composite; absent means no usable grant |
| `sync_consume` / `consumeSync` | sync_grant_consumer | grant_id | absolute handoff deadline |
| `sync_release_read` / `releaseSyncRead` | sync_grant_consumer | grant_id | void |
| `sync_revoke` / `revokeSync` | api_rw | grant_id | void |
| `sync_result` / `writeSyncResult` | sync_result_writer | grant_id, outcome, acknowledged_rows, attempted_bytes, elapsed_ms | void |

For a scheduled invocation or a served caller, `sync_decide` refuses a source
that is not the live publish, and the API checks the catalog's `after_publish`
trigger, which the database does not store.

`pendingSync` is an API-only SELECT of one incomplete, unexpired admission,
returning `SyncRequest` or null. `pollSync` projects `SyncGrant` from
`sync_poll`: id, request_id, principal, fields, origin, manifest_digest,
limits, issued_at and expires_at. The database's composite additionally has
internal audit/evidence and consumption fields. It returns a null composite
when unavailable; filter `id is not null` to get zero rows. No worker history
read is needed.

Operations are read, preview, send or discard. A discard admits with rows,
bytes, requests and callback_requests all 0. `sync_decide` grants it only to a
person's discard caller bound to an unscheduled invocation, and that
invocation gets no other grant. Jobs consumes the discard grant with
`sync_consume` before it calls `drop_pending_packages()`, then records the
outcome with `sync_result` and 0 rows and bytes. `sync_consume` refuses it with
`Sync busy` while the same sync has an active quota row. `sync_release_read`
refuses it, and with no read reservation no send can follow. A preview job
request may carry `failed_run_id` to preview that run's retained package;
resume and discard require it and run forbids it. `sync_decide` grants nothing
unless that id names a failed sync run of the same sync. Jobs must bind that
run's dlt package and never substitute a fresh extraction.

Result outcomes are ok, failed, ambiguous
or refused. Quotas are optional overrides of the database defaults, with keys
max_rows, max_bytes, max_requests, max_attempts_24h, min_interval_seconds,
max_bytes_24h and timeout_seconds. PostgreSQL owns every validity and quota check.
Result identity and request attribution come from the consumed grant, never
from caller-supplied principal, source, request id or arbitrary audit JSON.

Consumers must reject an expired handoff after commit and before sending.
The returned deadline is the earliest admission, grant, evidence or invocation
deadline. Admission lasts exactly two seconds. Reconnect/poll never extends it.
Missing poll results do not distinguish pending, denied, revoked or absent work.
Never retry a send using a consumed grant, including after an uncertain commit.

Safe refusal codes are:

| Code | Meaning |
| --- | --- |
| sync.unavailable | Pool refusal or admission failure before dispatch; P0002, permissions, foreign keys, duplicates or other definitive database failures. |
| sync.uncertain | Client timeout, connection loss after dispatch, or result parse failure. The database may have committed. Reconcile by the existing request id and never blindly replay a grant consumption or send. |
| sync.busy | 55P03. Only the two invalidating writes retry it. |
| sync.invalid | Known metadata, scope, evidence or result CHECK constraints, 23502 or class 22 parameter errors. |
| sync.quota_exceeded | Selection, reservation or consumption quota constraints. |

Only code, constraint and routine from a database failure enter the existing
logger. No database message, detail, parameter or error cause is exposed.
Python consumers must use the same mapping and transaction ownership.

The security tests exercise real logins and SQL. Machine timing, load and
resource-budget measurements are deferred while the machine is shared.
