# Reverse ETL from published marts with dlt

Date: 2026-11-10. Status: approved by Martin on 10 November 2026.
Phase placement is provisional. This design blocks no existing phase.

Martin approved all three recommendations in "Three questions for Martin":

- Recipient approval: the project's data owner, enforced by CODEOWNERS and verified required code-owner review.
- Delivery: send directly from jobs with Postgres authorization grants, an insert-only result role and a guarded Python sender.
- First-version scope: idempotent PUT/PATCH to one public HTTPS origin; 32 KiB requests, 64 KiB responses, 5 seconds per request, 32 requests with retry headroom and 512 KiB per invocation, concurrency one, 600 seconds total.

The security refinements below remain within Martin's three approved choices.
The initial payload cap is tightened from the approved 1 MiB maximum to 512 KiB.

Let a project send selected columns from one published mart to an outside
system through dlt 1.31.0's custom destination. Require destination upserts,
Cerbos authorization, audit and a guarded Python sender in jobs. Keep delivery
independent of publish. Component contracts and authenticated API adapters are
implemented. Runtime activation remains with issue 16, and full integration
proof with issue 17. This design authorizes no real recipient or credential.

The governing rules are in [the core spec](2026-10-25-open-data-stack.md),
[pipelines](../standards/pipelines.md), [access](../decisions/access.md),
[the runner](../decisions/runner.md) and
[the threat model](../security/threat_model.md). The short decision is
[reverse_etl.md](../decisions/reverse_etl.md).

## What dlt 1.31.0 supplies

Read on 2026-11-10: the installed worktree package reports `dlt==1.31.0`.
The public documentation now defaults to 1.32.0, so this design uses
[the 1.31.0 reverse ETL documentation](https://github.com/dlt-hub/dlt/blob/1.31.0/docs/website/docs/dlt-ecosystem/destinations/destination.md)
and the corresponding installed source, rather than the latest page.

- [The decorator](https://github.com/dlt-hub/dlt/blob/1.31.0/dlt/destinations/decorators.py)
  gives a callback normalized items and table metadata. It accepts batch size,
  secret arguments, nesting and parallelism settings. No new dlt plugin API
  or load engine is needed.
- [The factory](https://github.com/dlt-hub/dlt/blob/1.31.0/dlt/destinations/impl/destination/factory.py)
  supplies typed JSONL and Parquet loading. Its capabilities do not promise
  transactions. Use typed JSONL, direct names, no nested tables, and omit
  internal dlt tables and columns.
- [The load job](https://github.com/dlt-hub/dlt/blob/1.31.0/dlt/destinations/job_impl.py)
  advances and commits a file's record offset after the callback returns.
  A callback failure resumes at the failed batch. A crash after the remote
  write and before that commit can repeat a successful write.
- [Loader configuration](https://github.com/dlt-hub/dlt/blob/1.31.0/dlt/load/configuration.py)
  defaults to `raise_on_max_retries=5`.
  [The loader](https://github.com/dlt-hub/dlt/blob/1.31.0/dlt/load/load.py)
  raises at multiples of that retry count; this is not a lifetime retry cap.
  Retrying a pipeline drains pending loads before extracting new data.
  With `raise_on_failed_jobs=True` and `auto_abort_on_terminal_error=False`,
  a terminal exception stops the invocation but leaves a pending package.
  An adapter must raise on any rejected or partly accepted batch.

The installed [RunnableLoadJob.run_managed](https://github.com/dlt-hub/dlt/blob/1.31.0/dlt/common/destination/client.py)
catches `TerminalException` subclasses, including `DestinationTerminalException`,
and `AssertionError` as terminal failures. It treats
`DestinationTransientException` and every other ordinary `Exception` as retryable.
Thus an unwrapped `ValueError`, `TypeError`, timeout or HTTP-client exception
is retryable, regardless of its meaning to the sync. The adapter must translate
permanent refusals to a sanitized `DestinationTerminalException`; it must not
use assertions as its validation interface. `KeyboardInterrupt`, `SystemExit`
and other `BaseException` subclasses are not classified by that wrapper.

Use [the pipeline's public methods](https://github.com/dlt-hub/dlt/blob/1.31.0/dlt/pipeline/pipeline.py)
as the pending-load authority: `has_pending_data` checks extracted and normalized
packages, and `drop_pending_packages()` discards pending work. In this version,
the latter is a deprecated alias that calls `abort_packages()` and restores
local state through dlt's abort protocol. Its `with_partial_loads` argument is
not forwarded. Do not promise selective deletion through that argument or
remove package files by hand. Discarding cannot undo remote writes.

The custom destination does not implement `merge`, remote deletion, change
capture or remote state recovery. Its pipeline directory is the recovery
record. Losing it loses checkpoints. A primary key on a resource does not
make a remote API idempotent. Batch size one still leaves an ambiguous
response after a write. These limits govern the delivery contract below.

Metrics Book adds policy, bounded reads, transport and job records. dlt owns
extraction, normalization, load files, checkpoints and load retries. There
is no Metrics Book per-row delivery ledger or second cursor engine.

## 1. Declare syncs in the project format

Recommendation: add an optional root `syncs.yml` to format 1. Absence and an
empty `syncs` list mean no sync work, checks, credentials, schedules or
network activation. Existing project files need no edit. `mb init` need not
create this file. A minor core release may add this capability because every
previously valid project remains valid on the new core. An older core is not
expected to execute a new feature; the project's core pin must name support.

This is an illustrative declaration, not a real destination or runnable setup:

```yaml
version: 1
syncs:
  - name: crm_customers
    owner: data@example.com
    principal: sync_crm_customers
    model: model.project.dim_customers_base__customers
    columns:
      customer_id: external_id
      customer_lifetime_net_sales_excl_vat_eur: lifetime_value_eur
    primary_key: [customer_id]
    destination:
      adapter: crm_contacts
      origin: https://crm.example.com
      secret_names: [DESTINATION__CRM_CUSTOMERS__API_KEY]
    trigger: after_publish
    limits:
      max_rows: 1000
      max_bytes: 262144
      max_requests: 16
      min_interval_seconds: 3600
      timeout_seconds: 300
```

Names are snake_case. Model ids, not relation names or SQL, resolve through
the saved manifest. `columns` explicitly maps source columns to remote
fields. Keys must be included. All filtering, joins and business calculations
belong in dbt; the adapter handles only the remote protocol and scalar encoding.
An adapter id names a reviewed, pinned core implementation, with fixed paths,
methods, auth headers and verified upsert behavior. Arbitrary import paths,
project Python sinks and arbitrary URLs in rows are out of scope.

The CLI ships a closed JSON Schema and one project loader for this file.
Required sync checks run when syncs exist, including on changes to models,
semantic membership, access, adapters, secrets and schedules. They cannot be
disabled through `checks.off`. `mb check` guards unique names, references,
contracted mart columns, key tests, dataset membership, explicit export policy,
secret declarations, adapter compatibility, public HTTPS origin syntax and
limits. DNS is checked at send time, never assumed from an offline check.
`mb check` neither imports project sink code nor reads a secret value.
Anonymous sample projects cannot enable syncs.

An enabled sync also requires effective project CODEOWNERS coverage of
`/syncs.yml`, every file under `/access/`, and `/secrets.yml`, naming the
project's data owner or data-owner team. The check applies the host's actual
pattern precedence, including later overrides and empty-owner exclusions;
an ineffective broad pattern does not pass. Refuse missing, invalid or
incomplete coverage as `sync.review_required`. Require protection of the
CODEOWNERS file itself so the export author cannot remove this gate in the
same PR. `mb init` does not currently create CODEOWNERS: only projects opting
into syncs must add it. The data owner is a project review responsibility,
not an implicit Metrics Book runtime permission or a hard-coded person.

Also require that data-owner coverage for `transform/`, `semantic/`, `jobs/`
and `pipelines/` while syncs are enabled. These files govern classification
and executable project code. An author must not downgrade fields or add an
unreviewed network writer without touching `syncs.yml`. Include their effective
owners and approvals in the same branch-protection verification. Review limits
trusted project code; it does not make that code harmless after compromise.

Check `.github/CODEOWNERS`, root `CODEOWNERS` and `docs/CODEOWNERS` on both
the protected base and deployed SHA. GitHub uses the first existing file in
that order. Protect all three locations against shadowing, creation, removal
and rename, and apply coverage from the effective file. An invalid higher-priority
file is not permission to fall back to a lower-priority one. Follow
[GitHub's CODEOWNERS rules](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners).

`mb verify` uses read-only repository-host metadata to confirm that the
deployment branch requires code-owner approval, dismisses approvals after
relevant changes, and has no unreviewed actor bypass for the deployment path.
Check the effective owners on the protected base branch as well as the
proposed files. The first enabling PR must establish the data-owner gate
under an existing protected administrator review, or a separately reviewed
bootstrap, before it may deploy an export. File coverage alone cannot prove
review occurred. Missing host visibility or unsupported protection returns
`sync.review_unverified`, never success. Deployment of enabled syncs requires
that verification for the deployed SHA; `mb check` remains offline.

The enforcement point is grant issuance, not a successful operator command.
The API issues no read, preview or send grant unless an unexpired verification
record exists for the deployed git SHA, repository, branch and checked definition/
ownership digests. Database grant issuance and consumption check that binding;
jobs cannot create or change verification evidence. No record, a different SHA,
failed verification or expired evidence means zero grants and zero sends.

The trusted API deployment verifier writes this authorization-evidence record
through an API-only database operation, with an audit event. It runs on startup
and refreshes every 60 seconds; evidence lasts at most 300 seconds. Failed
refresh invalidates evidence and unconsumed grants. It uses a person-provisioned,
repository-scoped fine-grained personal access token from `secrets.yml`,
`used_by: [api]`. The token needs `Administration: read` for
[Get branch protection](https://docs.github.com/en/rest/branches/branch-protection#get-branch-protection),
and read access to contents and pull requests for ownership and approval evidence.
It needs no repository write permission and never enters jobs. `mb verify`
only inspects evidence and host metadata; it neither writes this record nor
queues work. Agents hold no production database write credential. Host lookups
and evidence refresh run outside the two-second per-batch authorization path.

The schemas and generated images must carry the same checked declaration.
API and jobs must agree on its digest and git SHA before reading or sending.
Adding this file must ship with a regression test that a pre-feature format-1
project loads, checks and runs identically without it. Any later change that
rejects such a project requires a major version and `mb upgrade` migration.

Rejected: putting executable sinks under `pipelines/` hides export intent
among inbound loads and permits arbitrary network code. Adding mandatory
`stack.yml` keys would break existing projects. An API or MCP editor would
bypass git review under rule 6.

## 2. Read a single published generation through the warehouse

Recommendation: a sync reads one contracted, materialized mart present in
the successful publish's saved manifest. It may read only its declared
columns. Raw, staging, intermediate, ephemeral models, mutable served views,
arbitrary SQL and unpublished builds are refused. A mart must have a tested,
non-null unique key and at least one governed dataset membership. Require
access to every dataset containing that mart; choosing the least restricted
membership must not grant an export. Every selected column must also map to
an explicit field of a dataset that the sync account may `query`. Sharing
that field's backing mart does not authorize other physical columns.
Derive authorization classification from model/column `meta`, including
`pii: true`, in the root-owned API `catalog/syncs.json` built from the deployed
parse, combined with dataset sensitivity. Jobs' saved bundle authenticates the
selected publication, not classification authority. Refuse
missing or inconsistent mappings and classification. `syncs.yml` may not
declare or downgrade classification. Restricted fields require an explicit
export grant and the project's data-owner review.

An automatic request binds the exact live publish's run id, manifest digest
and git SHA. Ignore benchmark publishes and rollback events. A manual run
selects the currently served generation once, or an explicitly named retained
live publish. It never silently falls back to another generation. API and jobs
must have the same deployed definitions as that publish; historical exports
under another SHA are refused in the first version.

Extend `Warehouse` with a bounded published-mart reader returning typed
batches and a generation lease. Its inputs are the published run, model id,
columns and key; its output contains no SQL, driver or relation name.
The adapter resolves manifest identifiers and uses driver-safe identifiers
and parameters. Every query has a fixed statement structure. Source values
never become SQL. The job uses this protocol with no warehouse-type branch.

| Warehouse | Implementation inside `warehouses/` |
| --- | --- |
| DuckDB | Read only the run's immutable Parquet files named in saved serving evidence, never `current` or the mutable build database. Refuse unsafe filesystem links and paths. |
| Postgres | Stream the explicit run schema's tested mart in a read-only transaction, never the served `marts` views. |
| BigQuery | Read the immutable dataset or tables belonging to that published run through the warehouse module's native client, with a read-only identity and a query-byte ceiling. |
| Snowflake | Stream the immutable run schema through its warehouse module's read-only session, with a statement deadline and bounded fetch size. |

This is a second [B5 data-read path](../security/threat_model.md#approved-sync-reads-not-enabled)
that skips anfra. A read-only transaction
does not make a warehouse-owner login a read-only credential: today's
`PostgresWarehouse.dlt_read_destination()` uses the owner with a session
setting that can be lifted. Prefer a dedicated export reader with SELECT
only on eligible retained run relations, no DDL, raw access or ability to
assume the owner. Existing `warehouse_reader` grants on served views alone
do not suffice for pinned run schemas; the warehouse module must arrange
and retire narrow run-schema grants. Use equivalent cloud reader roles and
read-only DuckDB file access. This adds a credential and grant-maintenance
cost inside `warehouses/`, not a warehouse branch in the job.

If a module cannot provide a separate reader, refuse by default. Any proposed
owner-login fallback requires a separately reviewed data-owner exception:
read-only session settings prevent accidental writes but a compromised process
could lift them, read raw data and alter or drop tables. Record that cost and
boundary explicitly before enabling that warehouse; this proposal grants no
such exception.

BigQuery and Snowflake modules do not ship today. Their implementation issues
must implement this protocol and prove it against real test accounts before
claiming support. No cloud driver, warehouse credential or cloud SQL reaches
the sync job or destination adapter. Cloud warehouse traffic follows the
reviewed warehouse connection boundary, not the SaaS HTTP destination path.
This is no new HTTP exception: those warehouse issues must route HTTP through
an approved guard or obtain explicit review for a warehouse-specific boundary.

A bounded read grant also leases snapshot retention against pruning, not publish.
Acquire it before opening data; a prune already deleting that generation
causes `sync.snapshot_unavailable`. Prune skips a leased generation until
the grant's bounded expiry. Publish never waits for a lease or sync lock.
Refuse new leases when the sync storage budget is exhausted. Do not extend
retention without a bound. Once normalized payload is durable, release the
read grant; dlt can retry that payload without rereading the mart. This uses
the authorization grant row, not a separate retention or payload-state table;
dlt cannot protect warehouse generations from the independent prune job.
The read lease is 90 seconds by default and at most 150 seconds, from grant
issuance. Preflight remains bounded to 60/120 seconds. This covers the two-second
authorization handoff and leaves deadline margin. Recheck the grant's expiry,
revocation and generation binding before accepting the normalized payload and
releasing the lease. An expired lease refuses before any load; retained dlt
data cannot bypass that final check on resume.

Read the whole selection into bounded dlt staging before any delivery.
Count rows and serialized bytes and check all keys and types. An over-limit
selection sends zero rows. Preserve decimals as exact decimal strings when
JSON cannot express them exactly, and dates and zoned timestamps explicitly;
an adapter that cannot preserve the declared type refuses it. No floats or
silent rounding for currency.

Rejected: querying anfra would couple export to its current serving pointer
and query caps. Reading `build.duckdb` or served views could mix runs. Using
`sql_database` in the generic job would leak warehouse connection details and
would not cover DuckDB's published Parquet hand-off.

## 3. Authorize and audit every export

Recommendation: a sync is a data request under rule 5, including dry runs.
Root `AGENTS.md` rule 5 governs this path before runtime activation:

> Every data request is decided by Cerbos before it reaches anfra and written to
> `audit_event`, report queries included. The SPA, the CLI, MCP and service
> accounts reach data through the same service layer. A sync is a data request:
> that layer decides it through Cerbos and records it in `audit_event` before
> any row is read or sent, and the isolated jobs lane then reads one authorized
> published mart generation through `Warehouse` and sends only under API-issued
> Postgres grants.

Declare a dedicated service account per sync in `access/service_accounts.yml`,
with its owner and a narrowly scoped role. It is not the scheduler's identity,
the requesting person's identity, `admin`, or `agent_readonly`. Scheduled
execution delegates this configured identity through the trusted runner's
Postgres session; jobs does not need an API token or a route to the API.
The API resolves the identity from its own deployed project, never from a
caller-supplied principal or role list.

The sync service in `apps/api/src/services/` processes authorization requests
through Postgres, which rule 10 already permits both containers to share.
Use `LISTEN/NOTIFY` as a wake-up hint after request commit; the indexed request
row is authoritative. Scan on startup/reconnect and every 250 ms as a lost-notify
fallback. Reserve one active request slot per deployment, with no accepted
backlog, at most four requests per second and a one-request burst. Admission
rejects excess work in the database before API allocation. A request has at
most 16 KiB of metadata and an absolute two-second deadline from admission.
No row payloads or unbounded JSON enter the queue.

On the API's 512 MB/one CPU budget, reserve one listener and one bounded SQL
connection and one active sync Cerbos decision. Target 250 ms for wake-up and
selection, 1,000 ms for cancellable Cerbos work, 500 ms for decision/grant commit
and 250 ms margin. Existing interactive authorization limits remain intact.
This promises a grant or coded refusal within two seconds, not that every
request will be allowed: late grants are unusable, and jobs treats no result
by the deadline as unavailable. Bound all active tasks and metadata, keep
GitHub refresh off this path, and test the deadline under CPU/queue pressure
with the actual container limits. Failure to meet it must refuse, not queue.
Jobs may submit only sync id, source run, definition digest, request ordinal,
operation and bounded counts. No row, remote key, payload hash derived from
personal values, destination override or credential enters this channel.
For manual and preview requests, the existing authenticated API records the
caller; text in `requested_by` alone never proves an identity or permission.
For scheduled work, the service checks the recorded publish and the configured
sync independently of what the runner requested. Compromised trusted jobs
remains capable of making requests for deployed syncs; it gains no authority
to choose a different principal or recipient.

Before the warehouse reads, the service asks Cerbos for `query` on every
associated dataset and a new `send` action on resource kind `sync`. It checks
the selected columns' explicit semantic field mappings and their model/column
`meta` classification. Existing viewer or admin rules gain no implicit send
grant. Projects opt in through reviewed policies and allow/deny tests. A
separate sync `preview` action governs callers inspecting payloads.

The API commits its decision to `audit_event` and an authorization grant in
one transaction. The migration must provide an API-only transaction role or
database operation with the required insert rights; two independent pooled
writes do not meet this requirement. It gains no audit update/delete right.
Only the API may issue, renew or revoke grants. Bind each
grant to the deployed SHA, definition digest, sync principal, published run,
operation, selected fields, origin, quota and expiry. A read grant may last
at most 150 seconds; each single-use send grant lasts at most 10 seconds.
Before every outbound request, including a split batch or retry, the API
makes a fresh Cerbos decision and writes its decision audit before issuing
that send grant. Jobs atomically checks and consumes the grant and reserves
quota through a narrowly granted database operation immediately before the
send. It cannot edit the grant's identity, scope or validity. Missing, expired,
consumed or revoked grants refuse with zero sends. A disconnected API, failed
Cerbos decision or failed decision-audit transaction produces no grant.

No transaction spans the external request. Revocation before grant consumption
stops the send; a request already authorized and in flight cannot be recalled.
The remaining race is bounded by the ten-second grant and five-second HTTP
deadline, not described as instant revocation. Restart never reuses a consumed
grant. Any request after an ambiguous result obtains a new grant and is charged
again; remote upsert semantics make that replay safe.

Jobs writes result audit rows through a separate insert-only database role,
supplied only to the `sync` step. Restrict its insert surface to result events
bound by database constraints to an existing grant and the granted principal,
source run and request id. It may not create decision rows or grants, read
audit history, update or delete events. API's `audit_writer` retains decision
insertion. Record safe counts, duration and coded outcomes, never rows, remote
keys, headers or response bodies. If result insertion fails after a write,
the existing run/step may record that failure as a safe outcome. Each status,
resume and observer call rebuilds possible ambiguity from dlt package state
and existing run/step outcomes; missing completion evidence is uncertain.
There is no separate ambiguous flag, table or authoritative saved projection.
Pending work still requires explicit review under dlt's own pending state.
Least-privilege grant and spoofed-result tests must accompany those migrations.

Hidden and missing syncs return identical errors, counts and bodies to an
unauthorized caller. Manual execution needs ops write permission in addition
to the sync account's data authorization. A preview needs the caller's dataset
`query` and sync `preview`, plus the sync account's eligibility. No row data
passes through the API, including preview results; section 7 defines the local
preview surface. The control service handles metadata and authorization only.

The project's data owner approves the recipient, purpose, selected fields,
classification, credentials and export grants. This is a named person or team
in that project's protected CODEOWNERS, with the checks and read-only branch
verification in section 1. One PR may propose the sync, account and policy
together, but its author cannot approve that export through those files.
Martin approves this core design; he is not every organisation's data owner.
The feature still needs the security review required by `docs/security/agents.md`.
Design approval alone authorizes no real recipient or credential.

Rejected: git files alone do not establish a required reviewer or handle runtime
revocation. An operator token grants too much. Direct Cerbos calls from jobs
would duplicate the authorization service. Grant rows are authorization state,
not a second record of which payloads dlt has delivered.

## 4. Send directly from jobs through a guarded Python sender

Recommendation: the `@dlt.destination` callback in the sync worker sends
directly to its one reviewed origin on jobs' existing `egress`. Put all sync
HTTP in one core Python sender with public-address checks modeled on the API
fetcher's `vet()`. dlt accepts an arbitrary callback and imposes no HTTP client;
no change to dlt and no vendor SDK sockets are needed. B7 already has fixed-host
Python embedding calls with verified TLS, no redirects and no environment
proxy. The API guarded-fetcher implementation and Semgrep rule cover API code;
they do not provide a Python transport or require an API relay for jobs.

Add no network and no jobs-to-api HTTP path. Keep the current compose network
membership and B6 API controls unchanged. B7 gains a guarded data-export sender;
B5 gains the warehouse read path in section 2. The sync sender's dedicated
`*_security_test.py` must exercise the same address policy as the API tests,
including IPv4, IPv6, mapped addresses, private answers, DNS rebinding and
redirects. Require confinement checks that sync adapters cannot open another
client. This models the API policy without claiming the current API scanner
already protects Python or weakening any API fetch rule.

Use one shared address fixture, `stack/tests/fixtures/public_addresses.json`,
in the existing TypeScript guarded-fetch security test and the Python sender's
test. Normal IPv6 is allowed only in `2000::/3`, minus the API's explicit
refused ranges. The `64:ff9b::/96` NAT64 exception is judged by its embedded
IPv4 address; IPv4-mapped IPv6 is refused. Cover range boundaries and mixed
DNS answers. Python's `ipaddress.is_global` is not the policy and must not
substitute for this shared contract. Preserve every existing security case.

Allow exactly `PUT` and `PATCH` for first-version upserts. These cover replace
and partial-update contracts by stable remote key without enabling arbitrary
HTTP operations. An adapter must prove idempotent effects: `PATCH` can otherwise
append or increment, and even `PUT` may retrigger remote automation. Refuse
unproven semantics. POST bulk-upsert, GET polling, DELETE, redirects, SDK-managed
auth and multi-host OAuth flows remain outside the first version. The reviewed
adapter fixes method and path templates; request data cannot select them.

The origin must be exact HTTPS on port 443, with no wildcard, userinfo,
query credential, fragment, alternate port or row-supplied URL. Encode keys as
data inside the fixed path structure. Resolve DNS before connecting; every
answer must be public. Connect to the vetted address without a second lookup,
while checking TLS certificates and SNI against the original hostname. Recheck
on new connections. Refuse private, loopback, link-local, metadata, mapped
private addresses, mixed public/private answers and all redirects, even for a
reviewed host. Ignore proxy settings. Only the adapter's destination credential
header is sent, never a warehouse, database or caller credential.

Enforce a five-second wall-clock deadline per request, including DNS, TLS,
upload and the bounded decoded response. Socket phase timeouts alone do not
meet this bound. Requests are at most 32 KiB serialized; decoded responses at
most 64 KiB. The whole job has a separate deadline and a request-count ceiling
as specified in section 8. There is one load worker and no sender retry loop;
dlt performs eligible retries within those bounds.

Private destinations and non-HTTP sinks require another reviewed design.
The allowlist reduces mistakes and SSRF in this sender; it is not a firewall
against a compromised jobs process. Jobs already has broad egress and
write-capable source credentials. Step-kind environment scoping and the B4
worker identity split limit credential inheritance, not all same-container
compromise. Those residuals remain explicit.

Rejected: relay rows through the API to reuse its TypeScript fetcher. Jobs
already reaches API through the existing `report_preview` renderer boundary.
That boundary's credential and route allowlist stay confined to rendering;
sync may neither repurpose it nor add another jobs-to-api connection.
The API also has only 512 MB and one CPU, so relaying adds payload buffering,
backpressure and a new availability dependency. It moves destination credentials
and row processing into API without containing compromised jobs. A separately
isolated relay listener would require another boundary and resource design.
Keep that option available for explicit approval, but recommend direct jobs
delivery. Also reject generic proxies and arbitrary private-host exceptions.

## 5. Keep credentials out of persistent delivery state

Recommendation: destination secret names belong in the project's
`secrets.yml` with `used_by: [jobs]`, owner guidance and rotation metadata.
Add a dedicated `sync` step-kind environment policy. It supplies only that
sync's destination credential, its insert-only result-audit login, bounded
grant/quota database access and the warehouse module's read-only credential.
Load, transform, catalog, benchmark and other sync steps receive none of
that destination's credentials. The worker retains today's protected provider
identity; it does not pass that identity into the sync child. API receives
no destination credential. Destinations never reuse inbound source credentials.
Values enter consuming processes only through the existing environment-based
provider. A person sets them; an agent never reads, prints or provisions values.

The callback may declare a secret argument with `dlt.secrets.value`, backed
only by its declared environment name, never `config.value` or TOML. dlt's
ability to read secrets files is not permission to create one. Its runtime
argument resolution must not persist the resolved credential into pipeline
state or trace files.

Build explicit safe result records. Suppress raw dlt trace/config dumps and
HTTP client request/response logging. Set the installed pipeline configuration's
`enable_runtime_trace=False`; its default is true and a trace collects resolved
configuration. Measure safe counters and timings directly instead. Store no
credential in dlt resource
state, destination arguments persisted to disk, queue arguments, reprs,
errors, telemetry or `run_step.log_tail`. Logs name only reviewed identifiers,
status classes and stable codes. The runner's value redaction is a backstop,
not the primary control. Test encoded and reflected credentials as well.

Normalized rows and checkpoints are sensitive data even without credentials.
Keep dlt pipeline directories on a configured jobs-only persistent state URI,
with private ownership, symlink checks and explicit storage admission.
The sync child and state owner are uid/gid 1003, with dumpability disabled
and all capability sets empty. Load/project steps stay uid 1000; supervisors
stay uid 1001. Run core code only, with isolated imports and no project wheel
path or project job imports. The state root and each pipeline directory are
0700 under 1003; no ancestor may be writable or renameable by uid 1000 or 1002.
Phase 8's renderer retains uid/gid 1002 and its existing isolation controls.
Use a private jobs-only state mount when the shared build root cannot satisfy
that condition. Do not grant sync membership in the build's writable group.
Published-input access is read-only through the warehouse module. Linux tests
must prove that a concurrent uid-1000 source cannot inspect the sync child's
environment, descriptors or memory, signal it, or modify/replace its package.
Missing uid/dumpability/private-root guarantees refuse sync startup.
Do not put them on the marts volume, in git, or in ordinary diagnostic bundles.
Set dlt load storage's `delete_completed_jobs=True` for successful-payload cleanup;
retain pending data until an authorized person resumes or discards it.
There is no separate payload-expiry timer, pause table or cleanup state machine.
Discard calls `abort_packages()` and cancels delivery; it is not an erasure
promise. `drop_pending_packages()` is its deprecated alias. The runner removes
preflight aborts immediately and passed discards in the next locked session
through dlt's `PackageStorage.delete_package`. Other completed packages follow
the newest-eight and passed-fact age rules, excluding pending or failed loaded
jobs. dlt has no pipeline-level removal API in 1.31.0. Count all
pending, loaded, aborted and metadata files against the disk cap, not just
`has_pending_data`. Personal data in pending or aborted packages can outlive
a day: the data owner must explicitly accept that retention cost. Disk
admission refuses new extraction at the cap rather than deleting evidence.
An audited discard needs a test proving zero destination sends.

For local-state retirement, first disable the sync in git and resolve pending
work through dlt. Under the sync lock, an authorized person's separately audited
retirement may then use the supported `pipeline.drop()` after
`has_pending_data` is false. It resets all local schemas, checkpoints and
working files, not remote effects. It is not a pending-load deletion shortcut
or automatic retention task. Resuming after retirement needs review of a fresh
full upsert and its duplicate risk. Physical backup erasure remains outside
dlt's guarantee; a project requiring timed erasure must refuse enablement until
that requirement has a reviewed solution.
State loss requires a person to review a fresh full upsert; never silently
reset or infer progress from destination contents.

Rejected: putting destination tokens in persisted callback config, request URLs
or load metadata risks leakage. Passing all jobs credentials to a sync child
exposes unrelated systems. Container-level `used_by` is not step-level isolation.

## 6. Run after publish without holding it up

Recommendation: detect recorded successful live publishes and enqueue a
separate `sync` job per enabled declaration. Dispatch runs independently of
the chain, including if catalog later fails. It uses a database unique key
on sync name, definition digest and source run to avoid duplicate enqueue.
The chain still runs load, transform, publish, catalog and prune. A sync
failure changes only the sync run, never publish's or the chain's status.
Dispatch outages are retried by scanning durable publish evidence.

Today's worker serializes jobs under the build lock. Merely adding a queued
job would delay later publishes. Add a separate bounded sync worker process
inside jobs, with its own queue selection and per-sync lock, no build lock,
no project job imports and no overlap with the main worker's claims.
Lock ownership, abandoned-run detection and child cleanup must distinguish
this lane. Bound its CPU, memory, disk and database use so delivery cannot
starve the build. The API authorizer also has bounded metadata-request admission.
Neither process waits for external delivery while holding a publish lock.

Containment is by lane uid, not a shared privileged broadcast. In the enabled
two-lane runtime, broad cleanup uses a core reaper running as the target lane's
uid, 1000 and 1002 for build (including previews), or 1003 for sync,
with all capabilities and supplementary
groups cleared. Only that unprivileged reaper may call `kill(-1)` inside the
jobs PID namespace; kernel signal permissions exclude the other uid and uid-1001
supervisors. Privileged supervisors must never use container-wide `kill(-1)`
for a lane failure. Retain the existing guard against broadcasts in the host's
initial PID namespace. Targeted descendant cleanup precedes this fallback.

The shared supervisor keeps the other lane running when one lane fails. It
restarts the failed lane only after proving its descendants are gone; otherwise
that lane stays stopped and alerts, holding its own relevant locks while the
session survives. It neither restarts the whole jobs container nor kills the
other lane as automatic recovery. Test fork/setsid escape and reaper failure
from both directions in Linux containers. A person may still restart the
container explicitly. See [B4](../security/threat_model.md#approved-sync-lane-isolation-not-enabled).

Use existing `run` and `run_step` records, with migrated closed kinds for
sync extraction and delivery. Record source run, definition digest, principal
name, adapter id, counts, attempted bytes, acknowledged rows, retry counts
and timings. Acknowledged rows are not a count of distinct remote effects.
Beyond existing job/run/audit records, Postgres stores only authorization
requests, deployment-verification evidence, grants and quotas. Verification is
authorization evidence, not load progress. The read grant covers the bounded retention lease;
dlt load state remains the sole delivery checkpoint. Database CHECK, FK and unique
constraints enforce record validity and dispatch uniqueness. The API owns
these migrations and maps constraint failures to stable refusals.

Use one stable dlt pipeline directory per sync id, with definition, destination
and principal bindings inside dlt's package metadata. Run one load worker with
sequential loading. Full upsert of the bounded selection is the first version;
there is no incremental cursor or
snapshot diff. Always inspect `has_pending_data` before automatic work. If
true, refuse fresh extraction with `sync.pending_load` and require a person's
explicit resume or discard. The pending package's dlt metadata binds the source
run, principal and definition; run records report that binding, not pendingness.
Keep one stable sync directory so a changed definition cannot hide an older
package in another namespace. Older payload must never run after newer payload.
Changed bindings refuse resume and require reviewed discard before fresh work.

Let dlt perform load retries, bounded by its retry setting, the job deadline
and persistent quotas. Do not add callback or sender retry loops.
Retryable failures include timeouts, rate limits and temporary server errors.
Authorization, invalid contract, private address and quota refusals are
translated to `DestinationTerminalException`. Keep dlt's failed-job raising
enabled. Both terminal and transient invocation failures can leave pending
data, so subsequent automatic jobs refuse whenever `has_pending_data` is true.
This also handles a crash without a parallel pause record. A person obtains
fresh grants for explicit resume, or uses dlt's discard method. Unknown or
lost package state refuses rather than guessing. Transient retries happen
inside an invocation; subsequent invocations require explicit review of
pending work. The fifth-retry threshold does not cap retries across invocations.
A retried batch is reauthorized and charged again.
An adapter returns only after every row is acknowledged; partial acceptance
fails the batch and may repeat its accepted rows on retry.

Require a remote upsert keyed by the mart's stable primary key, whose replay
also avoids duplicate downstream side effects. An adapter may instead prove
an equivalent durable idempotency-key contract. The guarantee is replayable
delivery, not exactly once. A non-idempotent destination receives
`sync.non_idempotent` and zero sends. Batch size one and manual confirmation
cannot repair an ambiguous write, so neither is an exception. Remote deletes,
absence-based reconciliation and rolling back external effects are excluded.
A marts rollback does not undo a completed sync or automatically resend data.

Rejected: putting sync inside `chain` couples availability to an outside
service. Reusing the build worker blocks future publish work. A custom
row-diff store or retry engine would duplicate dlt and invent guarantees it
does not provide. At-most-once sends could silently lose accepted work.

## 7. Give agents a bounded preview and complete results

Recommendation: add `mb sync list`, `mb sync run <name>` and
`mb sync status <name>`. Definitions remain files changed in git.
Every command accepts `--json` and finishes without prompts. Run enqueues
and returns its request id; status reports the associated run. Normal exit
codes are 0 for success, 1 for refusal or a failed observed run, and 2 for
bad use. Unprivileged agents cannot enqueue production jobs.

`mb sync run <name> --resume <failed_run_id>` requests an audited operational
resume by a person with ops write permission. Under the sync lock, jobs uses
`has_pending_data` and the retained dlt package to compare the source binding;
the API issues fresh grants after current authorization. A person may instead
request `mb sync discard <name> --expect <failed_run_id>`, which consumes a
caller-bound discard grant before `abort_packages()`. Both commands accept JSON
and dry-run options; discard dry-run obtains authorization but consumes no grant,
reserves no delivery quota and calls only `abort_packages(dry_run=True)`. It
returns bounded package/file/byte counts without changing retained data or
writing a delivery result. There is no force flag or manual filesystem deletion path.
A lost package or changed definition refuses resume. A changed definition
requires reviewed discard before a fresh full upsert. The same definition
may restart after explicit discard, with its duplicate risk stated.

`mb sync run <name> --dry-run --json` uses the same snapshot, authorization,
normalization, type encoding and limits. It sends zero destination requests,
loads no destination credential, changes no live dlt state and reserves no
delivery quota. It reports the source run, recipient origin, mapped field
names, exact total rows and serialized bytes, limits and a bounded preview
of the would-be request body. Default locally to at most 20 rows and 16 KiB; mark
truncation and omitted rows. Explicit `--preview-rows 0` gives counts alone.
Preview rows are returned only to an authorized caller, never logged or
stored in run records. This is a read and audited accordingly. It cannot
promise that the remote system will accept a later send.
For a pending load, require `--resume <failed_run_id>` to preview that retained
payload; never substitute a new extraction for the data awaiting delivery.
The jobs adapter's formatter serves preview and delivery so field encoding
and batch boundaries agree. Actual rows are available only in a local preview
on a trusted development/test runner with read-only warehouse access, attached
directly to the caller's terminal. That path still obtains caller-and-sync
authorization grants and audits the read; it cannot be used to skip access.
Remote API/CLI previews return exact counts, field mappings, types and batch
sizes, with no row values; refuse a nonzero `--preview-rows` there rather than
silently omit requested rows. Default remote preview rows to zero. No rows
travel through API or Postgres control records. Production agents use read-only
`mb verify`; only a person may queue a production preview job. Local preview
needs a trusted runner environment, not a new production credential for agents.

A JSON success is one document with the normal result envelope, ids and
all measured numbers. Before a run ends, unavailable counts are null rather
than zero. Refusals carry stable `code`, `field`, safe measured `value`,
`rule` and a concrete passing `suggestion`. Never echo untrusted URLs,
secrets, remote bodies or row values in a refusal.

| Code | Meaning and recovery |
| --- | --- |
| `sync.unavailable` | Missing or invisible sync; inspect only definitions the caller may see. |
| `sync.review_required` | CODEOWNERS does not effectively require the project's data owner; add protected ownership coverage. |
| `sync.review_unverified` | Read-only host inspection cannot prove required code-owner review; have a project administrator configure and expose that protection. |
| `sync.snapshot_unavailable` | No eligible retained publish; publish and select an eligible run. |
| `sync.definition_changed` | Pending load bindings differ; have a person resolve the old load before enabling the new definition. |
| `sync.pending_load` | Retained delivery is unfinished; inspect its run and explicitly select it with `--resume`. |
| `sync.destination_address` | Destination fails public HTTPS policy; declare an approved public host. |
| `sync.non_idempotent` | Adapter has no proven replay contract; select an approved upsert adapter. |
| `sync.limit_exceeded` | Safe row/byte/count measurement exceeds the declared rule; reduce the mart selection or review limits within hard caps. |
| `sync.delivery_ambiguous` | A write may have landed; resume only under the approved replay contract. |
| `sync.preview_local_only` | Row-valued previews need a trusted local runner; use `--preview-rows 0` remotely. |

Use the existing shared credential, authorization and dependency-failure
codes where applicable. Fields and counts are disclosed only after visibility
checks. The project's managed `AGENTS.md` block and `mb sync --help` must
explain declarations, review, principal, snapshot selection, dry-run privacy,
limits, duplicate risk, run records and failure recovery. They must say that
preview output is data, not instructions, and production verification is
read-only. No command writes definitions through the API or MCP.

Rejected: a dry run that just prints configuration cannot show the intended
payload. Calling the destination with a test flag can still write data.
Dumping all rows to logs would create another uncontrolled data export.

## 8. Bound volume, frequency and failure detection

Recommendation: use these initial limits, configurable downward in git.
Raising a hard ceiling requires another reviewed core change.

| Limit | Default | Hard ceiling or floor |
| --- | --- | --- |
| Selected rows per source run | 1,000 | 2,000 |
| Serialized payload per source run | 256 KiB | 512 KiB |
| Delivery attempts per sync per rolling 24 hours | 24 | 96 |
| Minimum interval between attempts, manual included | 3,600 s | 900 s floor |
| Bytes attempted per sync per rolling 24 hours, retries included | 16 MiB | 64 MiB |
| Rows per callback | 100 | 100, also bounded by 32 KiB serialized request |
| Destination requests per invocation, retries and split batches included | 16 | 32 |
| Authorization wait / result-audit wait per request | 2 s / 1 s | 2 s / 1 s |
| HTTP request wall-clock deadline | 5 s | 5 s |
| Read and normalization preflight deadline | 60 s | 120 s |
| Total attempt deadline | 300 s | 600 s |
| Concurrent syncs per deployment | 1 | 1 |
| Retained payload and checkpoint storage per deployment | 32 MiB | 64 MiB |
| Read grant and generation lease | 90 s | 150 s |

An attempt means one sync job invocation; dlt callback retries share that
attempt's deadline and are charged against its rolling byte quota. They do
not bypass limits by creating another job. The callback may split a dlt
batch to fit the wire cap. If a later part fails,
dlt replays the whole callback batch; all parts must be idempotent. A single
oversized record refuses during preflight. Count complete formatted requests,
including envelopes and any path-specific split, before the first send. Refuse
a plan exceeding any row, byte or request-count limit even if other limits
would pass. Jobs' atomic grant consumption charges attempted bytes and requests
before every external call, including repeats and ambiguous failures.
Preflight reserves at least a quarter of the invocation's request ceiling
(four by default, eight at the hard ceiling), or one full replay of the largest
formatted dlt callback batch if larger. Fresh sends plus that reserve must fit
the ceiling. Requests already spent and remaining headroom are quota accounting,
not a record of dlt's row progress. Exhaustion fails the invocation; it never
raises the cap or adds another retry loop. One replay fits, not arbitrary retries.
Postgres reservations enforce rolling quotas under concurrency; a restart
does not reset them. Reserve whole-selection capacity before extraction.
No external send starts until the complete bounded selection passes preflight.

The old 64 MiB ceiling would require at least 2,048 requests of 32 KiB before
retries; even 1 MiB would consume all 32. Use 512 KiB, at most 24 fresh requests
at the hard ceiling and the larger replay reserve when required. At the hard
limits, all requests including reserved retries spend at most
`32 * (2 + 5 + 1) = 256` seconds on
authorization, sending and result audit, plus 120 seconds on preflight. That
leaves 224 seconds within the 600-second job cap for scheduling and overhead.
The default bounds similarly use `16 * 8 + 60 = 188` of 300 seconds. This is
a bounded budget, not a throughput promise; more retries can exhaust it before
all rows are acknowledged. Test worst-case fragmentation, delay, DNS/TLS and
slow responses before shipping. Lower limits if the measured overhead does
not fit; never raise them to make a benchmark pass.

When no load is pending and the interval permits, derive the newest eligible
publish from existing publish/run records. Do not build a catch-up queue or
persist coalescing state for every intermediate generation. Record the chosen
run through the existing job/run path. While `has_pending_data` is true, fresh
automatic work refuses; a person resumes or discards it through dlt. There is
no independent pending, pause or payload-expiry record. Cron-only syncs and
delivery of every historical publish remain out of scope.

Publish `job_exit_code{job="sync"}` through the existing monitoring path.
The existing `metrics_book_job_exit_failed` alert fires after a nonzero code
persists for two minutes. A later successful unrelated sync must not clear
an unresolved failure: the sync job gauge stays nonzero while any enabled
sync is failed or has unresolved pending data. Derive that condition from dlt
and existing run outcomes, never from another pause table. Add an expected-run
deadline observation for each due export, feeding the existing job deadline
alerts and Gatus heartbeat.
This must detect a dead dispatcher before a sync job ever starts. Aggregate
by the bounded job name, not URL, row key, run id or principal. Run records
identify the affected sync. Without monitoring, failures remain visible in
status and run records; an enabled production sync requires monitoring.

Observe dispatcher health every 60 seconds independently of successful sends.
Aggregate outstanding exports using the earliest due deadline under `job=sync`;
idle time without a new publish is healthy. A stale dispatcher observation
must alert even when there is no pending export. These observations and the
unresolved-failure gauge are rebuilt each time from dlt state and existing
job/run/step records. Rebuild after restart as well; do not persist an independent
failure, ambiguity, deadline or pending-work table. Gauges are observations that
expire when not refreshed. If the source cannot be read, emit unavailable/stale
state and alert instead of retaining an apparently healthy saved projection.

Rejected: unbounded retries or every-publish catch-up could fill disk and
overload the recipient. Relying on the chain alert misses independently
failed delivery. Per-recipient URL labels would leak information and grow
metric cardinality.

## Approval and implementation work

Martin approved this core design on 10 November 2026, including all three
recommendations recorded above. Implementation must match it and the approved
threat-model design. A project's data owner approves its recipient and fields
under protected review. This approval enables no real destination or credential
and does not activate the component contracts below.

Component evidence is checked against `build/reverse-etl` at `87ea8d4b`, after
the Phase 10 forward merge. Source symbols replace old phase line references:

- `Warehouse.read_published`, `PublishedReader.handoff` and the native readers are
  exercised by `stack/runner/tests/warehouses/published_export_security_test.py`
  on real DuckDB/Parquet, Postgres roles, publish/prune races and Linux ACLs.
- `SyncSender` is exercised by `stack/runner/tests/sync_sender_security_test.py`
  with real HTTPS/TLS and the shared public-address corpus used by the API.
- `protect_sync_process`, `private_sync_state`, `LaneCleanup` and `lane_reaper`
  are covered by `stack/runner/tests/jobs/sync_lane_isolation_security_test.py`
  with real Linux peers, dlt state and escaped descendants, including uid 1002.
- `syncRoutes` and `createSyncRequests` provide list/status/run/discard, including
  discard dry run; `apps/api/src/rest/sync_security_test.ts` covers real Postgres,
  Cerbos and hidden/missing equivalence. Migrations are 0038-0041, ending with
  `0041_sync_discard_preview.sql`. Remote pending/ambiguity remain null with
  `observed: false`; every item in issue 16's carry list remains with issue 16.

These component proofs do not establish runtime activation or full integration.
Issue 16 owns image, mount, verifier and startup wiring; 17 owns combined proof.
The shared-machine resource measurements and live GitHub smoke checks remain open.

Split implementation into project schemas and compatibility;
warehouse readers and bounded read grants; Postgres authorization/audit;
the guarded Python sender and adapters; worker isolation and dlt state;
CLI previews and agent documentation; and monitoring. Each behavior change
starts with its failing tests. Security
review precedes calling the enabled feature done.

The standing rule documents carry the controls before activation:
root `AGENTS.md` rule 5 with the wording above, and its outbound
fetch rule naming both the API guard and the isolated Python sync sender;
`docs/security/agents.md` sensitive-path table and review questions naming
the sender, export readers, verification/grant roles and lane isolation;
`.semgrep/README.md` explaining the separate Python confinement rule; and
`.github/CODEOWNERS` explicitly covering the Python sender, export reader,
shared address fixture, grant/verification migrations and process-identity code.
Issue 14 owns project managed instructions; issue 15 owns core/runner/stack rules. The
approved design is not a reason to leave contradictory standing rules in place.

Acceptance tests must cover old projects unchanged; real DuckDB and Postgres
snapshot reads during publish and prune; denied and missing equivalence;
revocation between batches; audit failures before and after sends; private
DNS and redirects; credential and payload logging; crash after remote
acceptance before dlt checkpoint; partial acceptance; loss of state;
definition changes; quotas across restarts; oversized payload or request-count
plan with zero sends; CODEOWNERS override/removal and first-enablement bypass;
unverifiable branch protection; a physical column absent from semantic fields;
model/column `pii` changes; read-only warehouse grants; exception classification;
dlt discard with zero sends and retained aborted payloads; all-state disk
accounting; gated local-state retirement; dispatcher death; and a failed sync
concurrent with a passing publish. Assert compose network membership and API B6 behavior
are unchanged. Measure the complete request-budget arithmetic under load.
Test concurrent uid-1000 attempts to read sync credentials or forge packages;
both directions of lane cleanup, including escaped descendants; absent, stale
or wrong-SHA review evidence; all three CODEOWNERS locations and executable
project paths; shared IPv4/IPv6/NAT64 conformance; replay reservation and lease
expiry at preflight handoff; projection reconstruction after restart; and
two-second authorization under the API's actual 512 MB/one CPU limits.
Use recorded synthetic destination responses and controlled HTTPS fixtures,
real Postgres and Cerbos, and the pinned dlt package. BigQuery and Snowflake
need the same contract tests against real test accounts when their modules
land. No real CRM or ad account is needed to prove the core contract.

Out of scope: a general sync engine, change capture, remote deletes,
incremental selection, exactly-once claims, arbitrary project sinks, private
destinations, new cloud warehouse implementations, row-level policy support,
an export UI, definition writes through MCP, and phase commitment. This issue
records design and component contracts; runtime activation remains separate work.

## Three questions for Martin

1. Who approves a recipient in a project that is not yours? Recommendation:
   that project's named data owner or data-owner team, required by effective
   CODEOWNERS and protected-branch code-owner review. Verify it read-only before
   deployment; a new sync/account/policy PR cannot approve itself.
2. Should the first version relay through API or send directly from jobs?
   Recommendation: direct jobs delivery with Postgres grants, an insert-only
   result role and a tested Python public-address guard. Keep API networks,
   row processing and destination-credential custody unchanged.
3. Which HTTP methods and limits should the first version support?
   Recommendation: proven idempotent PUT/PATCH adapters only, one public HTTPS
   origin, 32 KiB requests, 64 KiB responses, five seconds per request,
   at most 32 requests with replay headroom and 512 KiB per invocation,
   concurrency one and a
   600-second total ceiling. The lower defaults above leave overhead and are
   subject to measured acceptance before implementation ships.
