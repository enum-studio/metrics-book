# Monitoring and operations contracts

Unpublished or lost DuckDB catalogs give no grouped rows, but totals can be null
or zero. The example has 12 zero totals among 115 metrics on anfra 0.13.3.
Lost published catalogs raise a log warning and a monitoring alert, not an API warning.

These interfaces are fixed for every consumer. The design is in the spec's
Phase 7 sections. Pins, binaries and health paths are in the spec's Versions
table and `stack/monitoring/pins.json`. Migrations `0017_ops_evidence` and
`0019_embedding_causes` belong to these contracts; `0018_metric_edges`
belongs to metric links. If numbering changes, rename SQL and snapshot paths
together.

## Reports and refusals

`services/ops-contracts.ts` defines the shared types.
`ops/components.ts` supplies the named response/body components `OpsScalar`,
`OpsItem`, `OpsCheck`, `OpsReport`, `OpsRequest` and `OpsEnqueueBody`.
Query parameters stay inline for the fixed Phase 6 decoder.
No client SDK generator is added.

An `OpsReport` has UTC `as_of`, `git_sha`, at most 100 `items`, `checks` and
nullable `next_cursor`. Each item has `kind`, `name` and a scalar `values` table.
Each check has `code`, `field`, scalar `value`, `rule`, boolean `passed`,
`suggestion` and `evidence`. Scalars are strings, finite safe-range JSON numbers,
booleans or null. Larger integer aggregates are decimal strings.
Null means unmeasured. Producers choose deterministic row and column order.
An empty query window is `evidence=no_evidence`, `passed=true`, `value=null`.
Required `missing`, `stale` or `failed` evidence has `passed=false`.
SQL and plans never enter generic work reports or `log_tail`.
Restricted explain results require current dataset query permission at every poll.

An `OpsRequest` has `request_id`, nullable `run_id`, status in
`queued,running,passed,failed,skipped` and nullable `result`.
Queued/running is acceptance, not completion. Terminal success needs its result.
Every service refusal uses the existing `{error,message,field,value,rule,suggestion}`
envelope. Preserve all five refusal fields through the remote Result adapter.
Codes added by 02 are `ops_invalid_input`, `ops_not_found`, `ops_pending`,
`ops_no_evidence`, `ops_budget_exceeded`, `ops_stale_plan`, `ops_unsupported`,
`ops_request_failed`, `ops_busy` and `ops_write_uncertain`.
Hidden and missing resources answer identically without a requested-resource value.
`ops_not_found` uses the existing fixed-text `notFound()` factory and null value.
Audit failure refuses work or its answer. Never replay an uncertain POST.

## Enqueue and recorded results

| Job | Closed public body | Limits |
| --- | --- | --- |
| `ops_explain` | `{target}` | `query:<canonical lowercase UUID>` or `model:<dbt unique_id>`, at most 256 characters |
| `ops_disk` | `{}` | No public arguments |
| `bench` | `{scale}` | Finite JSON number, excluding booleans, `0 < scale <= 10` |
| `rollback` | `{expected_run_id}` | A non-null, non-nil run UUID naming the run to undo or confirm |
| `restore_test` | `{backup_id}` | `latest` or `YYYYMMDDTHHMMSSZ` timestamp followed by `-<canonical UUID>`, at most 80 characters |

A model target looks like `model:model.project.orders`.
A backup id looks like `20261028T120000Z-50f0d235-7495-4000-8000-000000000002`.
Backup ids are never paths. SQL, dataset, argv, URL and path are not public fields.
The ops service selects `opsJobBodies[job]` to check pairing after charging the
allowance, checking permission and auditing the decision.
Stored query explain args contain only `target` and the API-selected `dataset`.
The runner resolves SQL by audit UUID from `query_execution`; missing or expired 30-day evidence fails with fixed text.

Read jobs share an advisory admission lock, a global cap of 20 and a per-principal cap of 5.
`bench`, `rollback` and `restore_test` bypass that lock and both read caps.
Partial unique indexes permit one non-terminal request each for `bench`, `rollback`
and `restore_test`, maintained from the linked run. Migration 0017 backfills terminal
history before adding these indexes. It closes incompatible rows and duplicate
pending requests, keeping a valid running request first and otherwise the newest.
Closed requests link to skipped runs and are marked taken, so later updates cannot
reopen them. Only the migrator can set the legacy exemption marker; new completed
requests still need valid arguments. Explain inspection always requires a target.
Workers also exclude completed requests with a missing legacy taken_at.
Duplicates return `ops_busy` with the pending id and inspection guidance.
Every job starting under the build lock clears orphaned runs. Queue `mb ops disk`
to trigger cleanup after a runner loses its session. A live process that loses its
session also counts as orphaned; session locks cannot fence a warehouse switch
already inside `warehouse.rollback()`. Workers take rollback ahead of queued reads.
A queued request must finish before its slot clears.
Uncertain commit or audit results return `ops_write_uncertain` with the known id.
Inspect that id with `mb ops request <id> --watch --json --url <origin>`.
Do not submit again, even after a 404. Ask an administrator to reconcile the
request with audit evidence from the POST time.

Model explain requires the latest passed `catalog_sync.git_sha` to match the API
image at enqueue and every poll. `ops_stale_plan` names that sync and directs the
caller to run `mbr run catalog`. Revisiting an image or a failed deploy sync can
leave no automatic catalog request to wait for. All model datasets require current
`query` permission in one batch; models in no dataset answer `ops_not_found`.
Read-only jobs require `ops/queue`, allowed only to people with `ops_reader` or
`admin`. Service accounts may inspect with `ops/read` but cannot enqueue any job.
Mutation jobs still require person-only `ops/rollback`. Enqueue audit rows use
action `request`; inspection uses `read`. Both name the job
in `reason`. Dataset decisions use `ops_plan_query`, including `deny/unavailable`
when Cerbos cannot answer. A failed audit write refuses work or its answer.

Catalog insertion and worker startup use separate statements taking the same
transaction advisory lock. They require no table-level UPDATE grant on `job_request`.
`jobs_rw` may update only lifecycle columns, never job arguments or attribution.
`api_rw` may insert only id, job, args, trigger and requested_by; a taken request
requires a run. Polling uses its own per-principal bucket of 120 per minute.
Queue attempts consume the `ops_request` allowance before a refusal can write an
audit row. Only a rollback that passed permission checks is exempt; refused
rollbacks are charged before their deny row. Database admission bounds pending jobs.

`ops/contracts.py` defines `ResultRecorder.__call__(context: JobContext,
items: Sequence[Mapping[str, object]], *, checks: Sequence[Mapping[str, object]] = ()) -> None`.
`validate_result(items, checks) -> None` checks scalar tables and a 1 MiB serialized
UTF-8 items/checks bound without logging the payload.
Issue 17 implements `ops/results.py record_result` after migration 0017 and before
bench, diagnostics and backups. It writes one `kind=ops` step named `result`, with
`detail={"result": OpsReport}`, context SHA, UTC time, redaction and the final
1 MiB envelope bound. No writer or future database step kind is introduced in 02.
Readers accept only their job's item kind: explain `plan`, disk `storage`, bench `benchmark`,
rollback `rollback`, restore-test `restore`. Invalid, oversized or ambiguous results fail closed.
The writer has no dependency on diagnostics. Issues 17/18 test locks and redaction.

`load_warehouse(config: WarehouseConfig)` remains the only warehouse selector.
Jobs use `context.warehouse` and expose `run(context: JobContext) -> None`.
They never type-check warehouses or import implementations.
`explain(sql)` reads served data; `explain_model(sql)` reads build data.
Both receive reviewed compiled SQL, never caller SQL.
DuckDB attaches build data read-only under the existing build lock.
`benchmark_environment(run_id)` returns an isolated environment context manager.
The 2 November 2026 decision replaces source proofs with explicit git entries.
`PrunePlan` holds one `DropEntry`, exact actual relation names, diagnostic quoted
RESTRICT statements, safe exclusions, the current blocker manifest and active
pipelines. Never log the manifest or compiled SQL. `plan_prune(entry, current,
active_pipelines)` and `apply_prune(plan)` stay in warehouses. They can only drop
objects in the reviewed `warehouse_drops.yml` entry's schemas and relations.
Inside a listed raw schema, tables named by dlt's `_dlt_version` are dropped too;
other tables block the entry. dlt metadata never authorizes another schema.
Applied entry IDs are one shot.
Existing `QueryPlan`, `StorageReport`, selectors and Phase 6 signatures stay intact.

## Routes and commands

Each route authenticates for the API audience before parsing or lookup.
Cerbos decides before work and audit records decisions and results.
No ops route or tool writes definitions. Ops is absent from MCP.
All paths below start with `/api/v1`; JSON replies use `OpsReport` or `OpsRequest`.

| Method and path | Operation id | CLI leaf | Permission / reply |
| --- | --- | --- | --- |
| GET `/ops/top` | `ops_top` | `ops top --since 24h --sort wall` | ops/read, report |
| GET `/ops/runs/{id}` | `ops_run` | `ops run <id>` | ops/read, report |
| GET `/ops/queries` | `ops_queries` | `ops queries --since 24h --slow` | ops/read plus dataset/query for SQL, report |
| GET `/ops/diff/{sha}` | `ops_diff` | `ops diff <sha>` | ops/read, report |
| GET `/ops/doctor` | `ops_doctor` | `ops doctor` | ops/read, report |
| GET `/ops/check` | `ops_check` | `ops check` | ops/read, report including failed checks with HTTP 200 |
| GET `/ops/disk/{request_id}` | `ops_disk_report` | `ops disk` after completion | ops/read, report |
| POST `/ops/jobs/{job}` | `ops_enqueue_job` | `ops explain`, `ops disk`, `ops bench`, `ops rollback`, `ops restore-test` | person-only queue for explain/disk; person-only rollback for bench/rollback/restore-test; HTTP 202 request |
| GET `/ops/rollback/current` | `ops_rollback_current` | `ops rollback` without `--expect` | ops/read and audit; nullable confirmed run id; queues nothing |
| GET `/ops/chain` | `ops_chain` | `ops refresh-status` | ops/read and audit; the chain that is going, or else the last one that ran, and what a start needs confirmed |
| POST `/ops/chain` | `ops_start_chain` | `ops refresh` | person-only ops/run; HTTP 202 request id and counts |
| GET `/ops/requests/{id}` | `ops_request` | `ops request <id> --watch --wait 60` | ops/read plus dataset/query for query plans, request |
| GET `/ops/metrics` | `ops_metrics` | None | ops/read, Prometheus text |
| GET `/admin/audit` | `read_audit` | `ops audit` | Person plus admin/read_audit, existing AuditPage |

Restore-test can also run from the monthly schedule inside the runner.
All CLI leaves have `--url` and `--json`; enqueue leaves have `--dry-run` and
`--wait` (default 60 seconds, range 0-300). No prompt or SSH.
Use the fixed Phase 6 `ApiClient.call`, `execute_read`, `WireReply` and `Result`.
Environment credentials remain bound to MB_URL. Escape remote text with `cell()`.
JSON stdout is one Result containing every measurement. Exit 0 means done,
1 means refusal or failed check, 2 means misuse. Empty query evidence exits 0.
A wait of zero reports acceptance; an expired wait is `ops_pending`, not success.
Offline dry-run changes no credentials or files and states authorization unchecked.

## Doctor checks

`mb ops doctor` checks Postgres, anfra, catalog sync, deployment, the first job,
schedules, host inventory, containers, budgets, secret rotation, backup and restore.
The `containers` check requires api, postgres, anfra, cerbos and jobs.
It reports every missing required service and every unhealthy listed service.
The `alert_checks` check fails while an alert check has waited more than an hour,
or one failed all its tries in the last 24 hours.
Healthy containers and running containers without a health check count as healthy.
Missing health metrics, health samples or host inventory older than 120 seconds fail the check.
Paused and restarting containers fail even without a health check.
Only a value of 1 passes; the query keeps the minimum health and source timestamp.
A failed collector reports failed evidence for both host inventory and containers.

## Metric catalogue

Each row is the complete metric name and label set. No other labels are allowed.
Unknown measurements omit samples, never manufacture zero.
No HTTP counter table exists. Auth counters live in the single API process;
Prometheus `increase()` handles resets.

| Metric | Unit | Owner | Closed labels |
| --- | --- | --- | --- |
| `metrics_book_budget_value` | Budget unit | API | name |
| `metrics_book_budget_limit` | Budget unit | API | name |
| `metrics_book_budget_evidence` | 1 | API | name,state |
| `metrics_book_budget_failed` | 0/1 | API | name |
| `metrics_book_queue_oldest_seconds` | seconds | API | None |
| `metrics_book_query_duration_ms` | milliseconds | API | dataset,quantile |
| `metrics_book_step_peak_rss_bytes` | bytes | API | kind |
| `metrics_book_embedding_month_micro_usd` | integer micro-dollars | API | None |
| `metrics_book_audit_events_total` | events | API | event |
| `metrics_book_auth_failures_total` | failures | API | route |
| `metrics_book_credential_expiry_timestamp_seconds` | Unix seconds | API | account |
| `metrics_book_anfra_processes_down` | anfra processes that should run and do not answer | API | None |
| `metrics_book_anfra_out_of_memory_total` | queries anfra had no memory for since the API started: `retried` were sent to a second process, `refused` were answered as too busy | API | outcome |
| `metrics_book_event_loop_delay_ms` | milliseconds late past the 10 ms sampling tick, the API's last whole minute; quantile 1 is the maximum | API | quantile |
| `metrics_book_event_loop_delay_window_end_timestamp_seconds` | Unix seconds when that minute closed | API | None |
| `metrics_book_disk_free_ratio` | ratio | vmalert recording rule | instance,mountpoint |
| `metrics_book_disk_days_until_full` | days | vmalert recording rule | instance,mountpoint |
| `job_duration_seconds` | seconds | Runner push | job |
| `job_exit_code` | exit code | Runner push | job |
| `job_last_success_timestamp_seconds` | Unix seconds | Runner push | job |
| `job_next_deadline_timestamp_seconds` | Unix seconds | Runner scheduler push | job |
| `job_schedule_observed_timestamp_seconds` | Unix seconds | Runner scheduler push | job |
| `metrics_book_job_step_wall_seconds` | seconds | Runner push | job,kind |
| `metrics_book_job_step_cpu_seconds` | seconds | Runner push | job,kind |
| `metrics_book_job_step_peak_rss_bytes` | bytes | Runner push | job,kind |
| `metrics_book_job_step_rows` | rows | Runner push | job,kind |
| `metrics_book_image_size_bytes` | bytes | Read-only host timer | image_id |
| `metrics_book_images_logical_bytes` | bytes | Read-only host timer | None |
| `metrics_book_host_inventory_timestamp_seconds` | Unix seconds | Read-only host timer | None |
| `metrics_book_container_healthy` | 0/1, the lowest of the service's containers | Read-only host timer | service |
| `metrics_book_container_health_observed_timestamp_seconds` | Unix seconds | API query projection | instance,service,observation |
| `metrics_book_container_info` | 1 | Read-only host timer | container_id,service |
| `metrics_book_container_start_time_seconds` | Unix seconds, the latest of the service's containers | Read-only host timer | service |

Budget units are `ms`, `bytes` or `micro_usd`, from declarations.
`name` comes from declared budgets plus the fixed `transform_freshness` check.
`state` is exactly `measured,no_evidence,missing,stale,failed`.
Each budget emits exactly one evidence state with value 1.
Absent actuals omit `budget_value`. `budget_failed` is 0 for empty query evidence,
1 for required missing/stale/failed evidence or exceedance.
The API never exports job deadlines; vmalert owns both disk recording metrics.

`dataset` comes from the reviewed dataset catalogue; `quantile` is `0.5` or `0.95`.
`event` is `deny,key_created,admin_action`, counted once per relevant event;
scrape reads do not create security events.
`route` is `/api/auth/dev/sign-in`, `/api/auth/sign-in/social`,
`/api/auth/callback/*`, `/api/auth/oauth2/token`, `/api/auth/device/code`,
`/sign-in` or `/device`. Wildcard callback is one literal label.
`account` comes only from service-account declarations.
Undeclared accounts and revoked credentials are excluded.
`job` comes from reviewed job modules/effective schedules with `unknown` fallback:
`chain,load,transform,publish,rollback,catalog,noop,ops_explain,ops_disk,bench,
restore_test,backup,retention`. Project-declared jobs extend that closed inventory.
`kind` is `dlt_pipeline,dlt_resource,dbt_build,dbt_model,publish,rollback,
prepare_serving,lineage,embed`; result/metadata steps are excluded.
`instance,mountpoint` come from configured node_exporter targets and mount allowlists.
`image_id,container_id` are canonical inventory ids, never tags.
`service` comes from bounded reviewed Compose service labels, never environments.
No run, request or principal ids, SQL, query text or URLs label a metric.

## Selected monitoring profile

The merged evidence selects `restarts_only`: six services, no cAdvisor service,
flags or mounts. Container CPU and memory metrics are unavailable, never zero.
Alerts use host `metrics_book_container_start_time_seconds` changes and restart
signals, with host inventory freshness. No cgroup relabel or cAdvisor scrape runs.
Both collection modes lacked passing layout evidence; production systemd was
unavailable here. Enabling cAdvisor requires passing Linux systemd host evidence
from Phase 10's VM, followed by review, never extrapolation from fixtures.
The spec freezes restore paths and the four proven Alertmanager file-secret fields.

## Security handoff to issue 36

02 adds contracts only. B8/B9 cover release provenance and untrusted Docker output.
B10 includes the host timer: Docker-group membership grants host authority
even though this program makes bounded read calls only.
B1/B2 define future authenticated, authorized ops reads;
B4/B5 define future result writes, isolation and proof-based pruning.
No credential checks, routes, network paths, database grants or containers change.
The approved future monitoring egress/health and host timer boundaries are in the
spec; issue 36 must reconcile the threat model against their implementations.
Real credential/Cerbos/Postgres tests belong to the route/service issues.
These pure shape tests establish no authorization claim.


### Rollback expectation

A person runs `mb ops rollback --json` to read the confirmed serving run. It
refuses with `ops.expected_run_required`, queues nothing and spends no approval.
A person decides which run to undo, then uses
`mb ops rollback --expect <run_id> --json`. With `--expect`, the CLI skips the
read and sends `expected_run_id`. A preview sends nothing; without an expectation
it refuses without reading. Null and nil UUIDs are refused.

Do not automatically retry a rollback or replace its expectation. Do not resubmit
an uncertain POST, even after inspection returns 404. Follow its inspection and
audit guidance. A person must inspect the outcome before deciding on any new
request, including recovery of a completed `rollback_switch_uncertain` failure.
Under the build lock, the worker compares with the warehouse and never reads the
stamp. A saved intent only tells it whether a switch between distinct runs
landed. If it landed without a record, the baseline is the intent's original run
and confirmation records the saved target without another switch. Otherwise the
baseline is the served run: the worker chooses a fresh previous run and saves a
new intent, including after a pre-switch failure. It also checks the current run
returned by target selection against the expectation. A mismatch fails
`rollback_run_changed` and switches nothing. Inspect the refusal and pass its
`value` with `--expect` after deciding again; a new approval may be needed.
A forged or stale stamp cannot move what is served. The stamp only supplies the
API display and no-flag discovery value, so that first expectation may be refused.
Missing recorded steps do not block rollback of physically published runs.
A malformed intent refuses with `rollback_intent` as a deliberate alarm; a
recorded live publish clears it.

Accepted residual: a forged passed live `rollback` row closes a landed intent.
A later request naming the served run with `--expect` can then undo that run.
The caller still explicitly names the run that moves.

Named residual: ABA with an unexecuted request. A delayed POST can become valid
if a publish and rollback restore its expected run UUID within the write token's
one-hour life. An earlier retained run and a valid ops:write bearer are also
needed. A run UUID is not a generation counter.

`GET /api/v1/ops/rollback/current` has operationId `ops_rollback_current`, an API
audience credential, ops/read authorization and audit. Its only response field
is nullable `run_id`. This stamp supplies API display and CLI discovery only;
the worker never reads it, even as an availability gate.
Under the build lock, the worker reads the warehouse and parses any open intent
before checking the expectation. A later passed live rollback or live publish
closes an older intent; benchmark steps do not. Only a landed switch reuses an
intent. Every other valid expectation selects a fresh warehouse target.

`mbr request rollback --expect <run_id>` queues the same argument. Trusted direct
execution uses `mbr run rollback --args '{"expected_run_id":"<run_id>"}'`.
