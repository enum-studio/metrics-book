# stack/runner

`mbr`, the job runner inside the `jobs` container (package
`metrics_book_runner`). It takes job requests from Postgres, runs dlt, dbt,
publish and the catalog as recorded steps, and owns the only code that
knows which warehouse is in use. `serve_init` runs the same image once,
before anfra starts, to prepare serving.

Standards: `docs/standards/python.md`; `docs/standards/pipelines.md` and
`docs/standards/sql.md` for what the jobs run.

## Where things go

- `src/metrics_book_runner/jobs/<name>.py`: one job, which defines
  `run(ctx: JobContext) -> None`. A job runs its work through
  `ctx.run_step(...)` (a child process, measured with its own CPU time and
  peak memory) or records a step someone else measured with
  `ctx.record_step(...)` (a dlt resource from the pipeline's trace, a dbt
  model from `run_results.json`).
- `src/metrics_book_runner/warehouses/`: one module per warehouse type,
  each implementing the `Warehouse` protocol (the dlt destination, the dbt
  target, anfra's data source, prepare serving, publish, rollback, explain,
  storage, bounded `read_published` of an authorized sealed generation).
- `warehouses/bigquery.py` and `warehouses/snowflake.py`: the build half of a
  cloud warehouse (the dlt destination, the dbt target, run datasets and their
  deletion, prune, spend). DuckDB serves in every project.
  `load_warehouse` refuses `snowflake` with
  `warehouse.build_not_ready`
  (`docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md`). `warehouses/run_schemas.py` holds the run names
  and the replay of recorded publications.
- `src/metrics_book_runner/context.py`: `JobContext`, `StepResult`,
  `StepFailed`.
- `src/metrics_book_runner/baseline.py`: what each dbt node's data was built
  from, which a `state:` selector compares with. `dbt_select.py` is the child
  that compares each node with this run's manifest and asks dbt which nodes a
  selection names; it imports dbt only where the child runs it.
- `src/metrics_book_runner/feed_read.py`, `feed_load.py` and `jobs/feeds.py`: the feeds
  of the project's apps: reading and checking them, loading them, and the job.
  `feed_child.py` fetches the pages as a user of its own, `feed_fetch.py` holds that
  process, and `feed_page.py` is what the two say to each other.
- `src/metrics_book_runner/catalog/`: graph readers, column lineage, search text,
  embeddings and the transactional graph store, called by `jobs/catalog.py`.
- `Dockerfile`: the jobs image, also used by `serve_init`.

## Rules here

- **No code outside `warehouses/` knows which warehouse is in use.** A new
  warehouse is one module, its generated configs, and one run of the
  end-to-end test against a real account. The end-to-end test passes on
  `duckdb`.
- **Coordination goes through Postgres.** Build runs are serialised by one
  advisory lock; a run that cannot take it within `max_wait_seconds` is
  recorded as `skipped`. Requests come from `job_request`, taken with
  `for update skip locked`. The api never calls into this container.
  The separate sync lane excludes build requests and holds its own locks;
  publish never waits for delivery. Actions have a third lane (`mbr action-worker`,
  `sync_worker.work_actions`) with its own lock: a send never waits for a sync, and
  one worker makes all sends. issue 16 owns activation and the end-to-end
  proofs carried to it; issue 17 owns the combined integration proof.
- **Exports use the API authorization service.** Cerbos and transactional
  `audit_event` precede reading one published generation through `Warehouse`.
  Recheck the read grant/retention lease at handoff. Consume a fresh API-issued
  Postgres send grant and quota before every attempt, including retries.
  Missing, expired or revoked authority sends nothing. Result audit uses only
  the insert-only role. API control messages contain no rows or destination
  credentials; hidden syncs look missing with identical counts and errors.
  DuckDB uses read-only published-input ACLs for uid 1003, never build-group access.
- **Map tiles come only through `map_tiles/archive.py`**: ranged GETs to one
  fixed host, with every size checked before the download
  (`docs/decisions/map_tiles.md`). The host's bytes are read only in the child
  `map_tiles/child.py`, which holds no credential; `map_tiles/fetch.py` checks
  its every message and kills it at the job's deadline.
- **Sync HTTP uses only `sync_sender.py`.** Reviewed core descriptors fix
  idempotent PUT/PATCH, origin and paths. Declared connection actions additionally
  bind their deployed allow entry for one GET/POST/PUT/PATCH/DELETE under a single-use
  API grant. Before it, a connection that signs in for a token makes one POST to its
  declared token address, under the same guard with seven seconds; the token is
  never stored or logged. An action's handler (`handler_lane.py`) asks for up to its
  `limits.calls` calls over a pipe, and each goes through `DeclaredAction.operation` and
  this sender, with the call's own time and size from `limits` and 1 MiB back. Its process
  is uid 1004, started only by `identity.start_handler`, and the sender is uid 1005; no secret, uncleaned answer or
  other descriptor may reach it. Notifications bind only the core's fixed Resend and Slack endpoints.
  An alert message is the api's rendering: the lane refuses any payload outside
  a whitelist of plain-text Slack blocks and tagged email text, then adds only
  the address, the core-built link and a fixed fallback line. The link opens
  the alert on the Alerts settings screen, its rule name encoded by the lane,
  while that screen is served, and the metric otherwise. A new value is a
  reply in the first Slack message's thread, sent only to the reference the
  database stored.
  The public-address guard, verified TLS,
  five-second deadline, 32 KiB request and 64 KiB response caps stay mandatory for
  all but a handler's call, whose bounds the action's schema sets.
  No redirect, proxy, SDK socket or additional jobs-to-api route is permitted.
  Existing renderer and fixed-host embedding/monitoring transports retain their
  own controls. Python confinement does not weaken the TypeScript API guard.
- **An app's feed is read only by `FeedReader`** in `sync_sender.py`, for `feed_child.py`:
  uid 1006, started only by `identity.start_feed_child`, one for each feed read, with that
  app's token over its stdin. `feed_fetch.py` trusts nothing it says and kills all of its
  uid afterwards. Never fetch a page in the worker, which can read the provider key.
  The feeds worker (`mbr feeds-worker`, only where an app declares a feed) holds a lock of
  its own while it reads, so no build waits for an app. Each load of rows already read takes
  the build lock for itself. Every value is checked before dlt sees a row. The load child
  never holds the app's credential, and says error types alone: a warehouse's message
  quotes the value it refused. Where a feed goes on from is stored in dlt's state with the
  rows; the worker's note of it, in `mb_feed_state` beside the scratch folders, is held
  against that before changes are merged.
- **Every unit of work is a recorded step** in `run_step`, with wall time,
  CPU time, peak memory, rows, status and the last 200 lines of output.
- **Secret values never reach a record.** Every value named in the
  project's `secrets.yml` is redacted from `log_tail` and from errors
  before they are written. Only a value its entry lists under
  `plain_values` is not, and only when the whole value matches.
- **Every location is a URI from config** (`MARTS_URI`, `DATABASE_URL`).
  No code names a path under `/data`.
- **Marts are served only after the run's `dbt build` passed.** Publish
  writes a run-specific serving file and switches anfra's manifest; the last
  three runs are kept for
  `mb ops rollback`.
- **On duckdb anfra reads the marts as tables**, `MARTS_URI/<run>/.serve/serve.duckdb`
  (`warehouses/serve_tables.py`, `docs/decisions/serve_storage.md`).
  A uid 1000 child writes the file, the worker copies, hashes and checks it, and
  no uid 1001 process opens it with DuckDB. The manifest names it only after its
  digest matched the record, or while its inode state is the one the worker sealed;
  otherwise the run's views over the sealed Parquet answer. A large run is
  published from those views. Its chain writes the tables right after
  (`jobs/serving_tables.py`), or the idle worker does; both stop when another run
  waits.
- **On duckdb the marts are a DuckLake** (`warehouses/lake*.py`,
  `docs/specs/2026-12-09-ducklake-marts.md`). A build is `lake_prepare`, `dbt
  build` (a mart is a table of the lake's `marts` schema, by the project's
  `generate_database_name`) and `lake_maintain`. The catalog is step-written
  input: no uid 1001 process opens it with DuckDB. A uid 1000 child parses its
  rows, the supervisor validates every field by allowlist
  (`publish.lake_refused`), and publish seals copies or hardlinks of the lake's
  files under `MARTS_URI/<run>/<mart>/<n>.parquet`. The marts root has no
  group write: no step creates or links there. No mart is a per-run Parquet
  file written by dbt, and the build has no per-run marts folder or carry-over.
  `LAKE_URI`, `LAKE_CATALOG_MAX_BYTES`, `BUILD_DISK_FLOOR_BYTES` and
  `DUCKDB_HEADROOM_BYTES` are operator settings.
- **On bigquery the lake is filled after dbt's tests**: `lake_restore`,
  `lake_count`, `marts_copy`, `lake_maintain`. An `incremental` mart partitioned by
  a date is copied by its changed partitions, any other whole
  (`warehouses/changed_partitions.py`, D5 of
  `docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md`). That module decides and
  reads nothing, and in doubt it says whole: a missed partition serves a wrong
  number without an error. Only `marts_copy`, and `raw_copy` below,
  hold the credential. A build of part of
  the project copies every served mart it leaves out into the run's dataset, and only
  the marts it built into the lake. It refuses to leave out a view, or anything else
  that keeps SQL, that reads a mart: its SQL names an older run's dataset. No run may
  have a materialized view of a mart, whose SQL dbt never replaces.
- **`copy_raw` moves a project off BigQuery** (`jobs/copy_raw.py`,
  `warehouses/raw_copy*.py`, D16 of the same spec). A person runs it in `jobs` while the
  type is still `bigquery`. It copies the raw datasets, with dlt's own tables, and dbt's
  snapshots into the build file. dlt itself says which columns each raw table gets.
  `raw_copy` is the step that holds the credential, one for each dataset. A table and
  its record in `mb_copy_raw.copied` are committed together, and a later run skips the
  table only while BigQuery has not changed it since. Each pipeline's position is copied
  last. It replaces no row that it did not put there itself, unless `{"again": true}`
  says so. Nothing starts it: a schedule of it is refused.
- **A pipeline with `store: lake` loads into the raw lake**
  (`warehouses/raw_lake*.py`, `docs/specs/2026-12-18-raw-lake.md`), a second
  DuckLake beside the build file that no build restores or publishes. The load
  child, the weekly `lake_raw_copy`, the settle step before each load and build
  (`raw_lake_settle`) and prune write it; dbt and readers attach it read only as
  `raw_lake`. No uid 1001 process opens its catalog with DuckDB.
- Pushing to `VICTORIAMETRICS_URL` and reporting to `GATUS_URL` happen
  only when each is set.
- Child processes take an argv list, never a shell. Start them with
  `identity.start_child` or `identity.run_child`, which apply the identity
  wrapper. Only modules excluded from `runner-network-confined` call
  `subprocess`, and only those excluded from `runner-child-launch-confined`,
  or named for it in `.semgrep-exceptions.yml`, call identity's launchers.
- Keep worker/scheduler uid 1001 separate from capability-free uid 1000 steps.
  Build bundles and backups are worker-private; API mounts neither. Native
  reads of step-written warehouse files use the step identity and deadlines.
- Preview rendering stays uid/gid 1002. Core-only sync children and private
  0700 dlt state use uid/gid 1003, isolated imports, no groups/capabilities and
  checked non-dumpability before credential delivery over a pipe. Ancestors
  must resist step/renderer writes and renames. `SyncEnvironmentPolicy` scopes
  destination names to that sync; other kinds and syncs receive none.
  dlt owns checkpoints and pending state, never a second delivery ledger.
- Cleanup targets descendants, then uses capability-free per-uid reapers:
  build 1000 and renderer 1002, sync 1003, actions 1005 and handler 1004, and a feed's
  page child 1006. No uid is
  in two lanes. Only those reapers may broadcast
  inside the container, with the initial-host-PID-namespace guard. A failed lane
  retains its locks until quiescent and alerts; supervisor recovery preserves
  the peer lanes. Never use privileged broadcasts or a shared-container restart
  as lane recovery. Trusted in-process project jobs still hold worker authority.
- Prune has warehouse-owner DROP power. Only reviewed warehouse_drops.yml
  entries permit a drop, with quoted RESTRICT statements and one transaction
  per entry. In the raw lake a whole schema goes with CASCADE, and only when
  nothing but dlt's own tables is in it: a view or a macro holds the entry.
  Run history, tags and dlt metadata never authorize another schema. Report a
  warehouse commit with uncertain app evidence honestly.
- Ops results are one bounded redacted ops/result step. Plans are sensitive;
  generic work reports hold no SQL. Bench uses sample only, one isolated role,
  scale at most 10, 900 seconds and no paid embeddings.
  A duckdb bench builds its own lake in its scratch folder, never `LAKE_URI`'s,
  and the step identity removes it.
- Nightly pg_dump+age backups remain local. The monthly core-only restore
  worker alone holds the decryption identity and uses the capped sandbox.
  No signed manifest or signing key exists. Full recovery is person-only.

The runner holds the jobs container's secrets and writes the marts anfra
serves: a change to redaction, warehouses, publish, sync authorization/sending,
state, process identities or cleanup gets the security
review in `docs/security/agents.md`, rule 3.

## Check

```bash
uv run pytest stack/runner/tests -q
uv run mypy --strict stack/runner/src
mb check
```

Tests run against a real Postgres (a per-checkout `pgvector/pgvector:pg18`
container with the app's roles and migrations) and a real DuckDB in a
temporary directory. Never a mock of either.
