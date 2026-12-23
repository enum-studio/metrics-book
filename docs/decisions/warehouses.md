# Keep cloud adapters in optional jobs images

Optional extras keep the default jobs image small and pin each cloud adapter's dependencies.
Image selection reads the runner manifest, bundled into CLI wheels for release builds.
BigQuery and Snowflake are in early access, not yet supported. The modules exist, and no run has passed against a real account.

Martin chose the name "early access" for this status on 1 December 2026. It replaces "planned" in the docs, the site and the SQL standard.
It means we set up the first projects on each warehouse with the people who want one and check every number together.
It changes no evidence rule: a support claim still needs a recorded real-account run for that warehouse.
The threat model, the specs and the records written before that day still say "planned"; they mean this status.
It stops being right for a warehouse when its real-account run is recorded here.

`docker image inspect --format '{{.Size}}'` measured these bytes on 2026-11-03 (`linux/arm64`).

| Jobs image | Bytes |
| --- | ---: |
| Plain at base `732a5bae` | 1,057,226,743 |
| Plain | 1,057,000,935 |
| BigQuery extra | 1,756,691,065 |
| Snowflake extra | 1,135,587,168 |

The plain image shrank by 225,808 bytes (0.0214%) from the independently rebuilt base, within the 1% guard.
Revisit separate images if dependency changes make their size differences negligible.

## Replay publication history from recorded steps

The planned cloud adapters use Postgres `run_step` as their only publication history.
Snowflake and BigQuery share the same replay.
Passed non-bench publish and rollback steps replay in step ID order.
Publish detail records `run_id`, `marts` and `empty`.
A republish moves one unique run to the front; rollback discards newer entries.
Legacy publish rows without marts are not rollback targets.

The served marker remains authoritative for what readers see.
Before switching, publish reconciles a disagreeing marker with a passed step marked
`reconciled: true`, closing any saved rollback intent.
An older known marker records rollback.
An unknown marker records publish with marts from its relations only when its
run row has a latest passed, non-bench build; otherwise it records `marts: []`.
A forged marker for a real, passed, never-published run can select planted marts.
A planted `SECRET` can serve on rollback, while a missing name can refuse the
only target until the next publish.
The warehouse owner key already has that reach.
A reconcile row's `published_at` is reconcile time.
Connector error number 2003 can mean "not authorized" as well as a missing
object, so a lost privilege can receive rename advice.
Retention follows the recorded publish as its own step, so a failed drop cannot
turn a landed publish into a failed publication.
DuckDB and Postgres keep their current behavior apart from richer publish detail.

This removes the independent warehouse ledger and its validation surface.
Restore Postgres before the next flip after recovery.
Rollback can use only restored history and refuses missing run schemas.
A writer can still finish one flip after losing its lock.
Revisit this choice if independently recoverable publication history becomes a requirement.
SWAP atomicity and reader grant transfer still require a real-account run.

BigQuery replaces each mart view and drops extras, then writes `_MB_SERVED_RUN`
last, after rechecking the lock. A query during the flip can read two runs.
Mixed views after a crash or API error remain until the next switch.
The failed run is the signal; the worker does not retry the failed request.
With monitoring configured, the failure is reported and alerts after two minutes.
The next scheduled or manually requested publish replaces the views.
A stale view statement already in flight can leave a dangling view if the next
holder's retention drops its source. The marker recheck cannot fence an in-flight
statement. Reconcile records no recoverable marts when the marker's source is gone.
No warehouse ledger or view-definition parser remains.
Dataset labels and the configured owner ACL gate deletion. Neither protects
against a principal that can rewrite both. Real IAM must restrict those writers.
BigQuery replacement behavior, persisted ACLs, reader denial, switch-window
duration, server deadlines and byte-cap refusals need a real-account run.

## Retain schemas when pruning Snowflake

Martin approved this decision on 6 November 2026: planned Snowflake prune drops
reviewed tables and views only. `warehouse_drops.yml`'s raw schemas scope table authorization through
dlt metadata; they do not authorize dropping their containers on this warehouse.
The plan and applied outcome report `retained_schemas` and advice for a person to
inspect and drop them manually. An emptied schema costs nothing.

[DROP SCHEMA RESTRICT](https://docs.snowflake.com/en/sql-reference/sql/drop-schema)
guards foreign key references, not schema contents. SHOW cannot prove emptiness:
it lists only objects visible to the role, and tables and views are not every
object a schema can contain. Prune leaves stages, pipes, sequences, file formats,
policies and any concurrently created or hidden objects intact.

There is no prune transaction. A failed drop leaves earlier drops done.
The next run replans what remains. `_dlt_version` is dropped last among tables
so its metadata still authorizes a retry after a partial drop.
An apply replans once at its start. It uses the shared nontransactional planner,
metadata-last ordering and durable checkpoints. A retry may only narrow the latest
recorded remainder and retains the first attempt's warehouse-clock cutoff.
Snowflake reads that clock with `SELECT CURRENT_TIMESTAMP()` and object creation
times from SHOW's `created_on`. Missing, naive or newer creation times refuse.
Creation time and the lock are checked before each drop. A cutoff later than the
warehouse clock refuses with `prune_future_cutoff`. Stateless pre-drop refusals
leave the previous checkpoint intact. Missing, malformed or in-flight checkpoints
block retry rather than guessing which drops landed.
Those checks cannot fence a replacement after its metadata read or a drop already
in flight after lock loss. Schemas are named as retained only when visible in SHOW.

Unreadable view definitions and unresolved dependent kinds block an entry.
A SHOW error also blocks it, including insufficient privilege.
[SHOW's row limit](https://docs.snowflake.com/en/sql-reference/sql/show-objects)
is handled by refusing any result with at least 10,000 rows rather than paging.
This does not detect permission-limited results: an empty result can mark an entry
applied while hidden objects remain. A successful entry is one shot by ID, including
an empty plan; it does not replan forever because a schema was retained.
Real-account SHOW output and objects in other databases remain unproven.

Revisit retaining schemas only when deletion can prove that no unreviewed object
will be removed, including concurrent creation and objects hidden from the role.

## Build each run separately, then switch readers

BigQuery builds marts in a dataset per run. Snowflake builds in a schema per run.
Both use `marts__<first 12 UUID hex>` so a failed build cannot replace served data.
`serving` holds serving state; `marts` holds the stable reader relations.
Publication refuses a foreign `marts`. Use a dedicated project or database.
The stable names keep AML and callers independent of the run identifier.
Snowflake stages views and swaps the staged schema with `MARTS`.
BigQuery has no equivalent multi-view atomic switch, so it replaces views one by one.
Revisit this design if schemas become too numerous or readers need stronger isolation than the platform offers.

## Roll back from the served marker and recorded evidence

Both modules expose `current_run` and `rollback_target` through the shared protocol.
Rollback picks the newest retained non-empty run other than current.
It refuses a missing dataset or schema and legacy history without saved marts.
Snowflake recreates the selected views in a staged schema and swaps it into service.
The intended contract is one atomic schema change with reader grants transferred.
BigQuery changes views separately and writes the served marker last.
During either publish or rollback, a BigQuery query can read two runs.
A crash can leave mixed views until the next switch; monitoring does not repair them.
Revisit Snowflake SWAP if the real-account run disproves atomicity or grant transfer.
Revisit BigQuery if any report needs a consistent snapshot across the switch window.

## Keep recovery targets, and treat cleanup as separate work

Retention keeps the last three recorded runs plus the newest non-empty run.
On DuckDB a saved target's run replaces the run it was built on, so the three are three chains (`budgets.md`).
It also protects the served marker's run and the run just published.
Ownership checks gate deletion; cleanup failures are recorded after the passed publication.
Prune examines dependencies only inside the configured project or database.
Dependents in other projects or databases are invisible. Drops are not transactional.
A later drop can fail after earlier drops landed. These are residual risks.
No backup covers the cloud warehouse; reloading cannot recover rows a source has lost.
Revisit retention when three runs cannot meet recovery needs or retained storage costs too much.
Revisit prune when cross-project dependencies require a complete dependency inventory or atomic deletion.

## What remains unproven

These are what the warehouse work could not prove, plus the limits recorded above.
Stand-ins, hand-written artifacts and offline compilation cannot close them.

Both warehouses:
- That the contract forms run on a real warehouse, and that contract type names match what each warehouse reports.
- That anfra answers on real BigQuery or Snowflake with this spelling. The tier 3 run proves duckdb and postgres.
- A real reader login through anfra's credential renderer, `stack/secrets/anfra_render.sh`.
- A whole real query through the warehouse gateway, gRPC to `bigquerystorage`, stage downloads, and whether any host is missing from the list.
- The real `catalog.json` of each dbt adapter. The fixture is hand-written from dbt's documented shape.
- Compiled SQL's answers. `PERCENTILE_CONT` on BigQuery is analytic only, and one or more golden queries that use it may fail on the real account.

BigQuery:
- Real IAM (authorized dataset and reader refused on run datasets), real non-atomic window length, real `maximum_bytes_billed` refusal.
- Real login, dlt load, dbt build, and location handling by anfra.

Snowflake:
- SHOW output on a real account, and objects in other databases.
- SWAP on a real account and its grants; quoted lower-case columns against unquoted `marts.<name>` (fakesnow is case-insensitive); timing.
- Key-pair login, dlt's stage load, dbt build, session parameters on a real warehouse, stage hostnames.
- That dependents in other databases are invisible to pruning, and real `DROP SCHEMA ... RESTRICT`.

Only a maintainer runs the real-account harness because it requires a real account and spends money.
After a passing run, the reviewer records a section headed `Real account run: <name>` at level two.
It must contain `Date: YYYY-MM-DD`, `Commit: <git sha>` and a fenced JSON object with `result: "passed"` from the run.
The status guard requires that evidence separately for each warehouse before accepting a support claim.
No such section is written in Phase 12.

## Refuse syncs on the cloud warehouses and keep three hooks silent

BigQuery and Snowflake are in early access, not yet supported, and syncs are not available on them. No real account has run any of this.
Reverse ETL added four hooks to the warehouse protocol after these modules were written.
- `read_published` refuses with `sync_warehouse_unsupported`, suggesting "Remove the sync from syncs.yml."
- `mb check` gives the same refusal before any run: `publish_materialization.json` declares `"unsupported"` for both, and a warehouse with no entry is refused too.
- `publish` accepts `export_models` and ignores it, because no export is read here and marts must still be served.
- `prune_published` returns no generations, because no export generation can exist here and a refusal would fail every prune job.
- `remove_stale_staging` returns 0 without a connection: BigQuery stages nothing, and Snowflake removes stale staging in its next write session.
Revisit these when a cloud warehouse implements `read_published` and its real-account contract test passes.

## Turn JIT off on the stack's Postgres, and index the stock table's day

The stack's Postgres runs with `jit=off`, and `fct_ecommerce_high_level__variant_days` has a Postgres-only index on `calendar_date`.
Together they took the inventory report's six queries from 43.9 s to 11.3 s of wall time per load.
DuckDB answers the same queries in about 2.5 s.

Measured on 22 November 2026 on `stack/e2e/volume_previews_security_test.py[postgres]` at scale 1: Postgres 18.7, one CPU and 1 GiB, 2 parallel workers, and 2,512,809 stock rows (420 MB).
- The totals query compiles to 39 CTEs and reads the stock table 31 times: each first-day or last-day measure finds the date, then sums that day's rows.
- JIT compiled each parallel worker's code on the one CPU. In the totals query it took 10.8 s of 15.8 s.
- JIT off alone: 28.4 s. The index alone: 25.3 s. Both: 11.3 s.
- Turning parallel query off as well saved another 2.1 s. Parallel stays on, because `shm_size` was sized for it.
- Through the api, with both in place, the report's queries took 12.5 s and 11.5 s on its two loads, down from 50.4 s and 48.4 s. DuckDB's stayed at 2.6 s and 1.7 s.

`jit=off` is a server flag in the postgres `command`, also in the Railway image's `CMD`.
The index is dbt-postgres's own `indexes` config, rendered only when `target.type` is `postgres`.
DuckDB's marts are `external` Parquet, so DuckDB gets no index.

Revisit JIT when Postgres gets several CPUs and the marts' scans run long enough that compiled expressions pay back their compile time.
Measure with `explain (analyze)` and `jit` on and off.
Revisit the index when a query mostly filters the stock table on something other than its day.
