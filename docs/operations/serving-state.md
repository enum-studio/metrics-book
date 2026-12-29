# Serving state after a lost catalog

The jobs worker and serve_init own `anfra_config` as uid 1001 and group 1000,
with directory mode 0750, so anfra reads it and the sync uid 1003 cannot. A new
Docker volume inherits this from the image. A worker-owned volume made at the
old mode 0755 is set to group 1000 and 0750 at start. Both processes refuse any
other mode, a config path that is itself a link, a folder inside marts or
another owner with `serving_directory_unsafe` and its measured owner and mode,
and change nothing. A missing folder inside marts is refused with its path and
not created. Use a fresh worker-owned config volume with mode 0750. Do not
reuse untrusted serving files or change their owner to make them trusted.
`MARTS_URI` and `ANFRA_CONFIG_URI` require file:// with an absolute path, no
host, query, fragment or parent traversal. Malformed URIs refuse with
`local_uri_invalid`.
Unreadable or invalid retirement stamps refuse publish, rollback and prune with
`serving_retirement_unreadable` while `retired.json` is within the five-minute
reader grace. The refusal gives a UTC retry time. `prepare-serving` may reuse the
same config folder without reading the history unless a switch is pending. An
invalid history is repaired only after the later of its mtime and ctime plus
the 300-second grace. A regular, worker-owned, single-link file with invalid
stamps is logged as `serving_retirement_repaired` and treated as empty; the next
write replaces it.
When an operation reads retirement history, type, owner, link and mode failures
always refuse. For these failures and an oversized file, replace `retired.json`
with `{}` at mode 0640 as uid 1001 after its ctime plus the 300-second reader
grace. If the system clock moves backward, a future ctime continues to refuse
until its grace time passes; the refusal names that UTC retry time.
Never remove a Docker volume by hand.

A manifest that names a missing, zero-byte or invalid DuckDB catalog starts with
empty typed views at that same protected path. Other open failures, including
mode 000, log `serving_catalog_unavailable` and preserve the original file.
Startup serves a separate protected empty catalog, named
`serve-empty-<run>.<nonce>.duckdb`, retaining the published identity and
history. For these empty views startup reads the dbt contracts, never the run's
`.marts.json` or Parquet. For a run whose tables match their record it reads
`.marts.json`, to write the run's views again if they are gone; if it cannot, it
logs `serving_views_unavailable` and serves the tables. For a lost or invalid
catalog, the protected manifest and history stay byte for byte unchanged. For
other open failures, only the manifest path changes. The published identity and
rollback targets remain true. `mb verify`, implemented on the later
`build/phase-10` branch, uses the last published identity for closed-period
comparisons. The catalog records that it is an empty replacement so an explicit
publish or rollback can rebuild it. Each start logs `serving_catalog_missing`
with the run id until recovery. There is no operator step to start the stack.

A lost catalog gives no rows for grouped questions. Total questions can return
null or zero. On anfra 0.13.3, the example's 115 metrics give null totals for 103
and zero totals for 12, including `number_of_orders`. An unpublished stack gives
the same answers. The query response carries no warning. Startup logs the run
id, and the jobs schedule observer pushes `metrics_book_serving_catalog_missing`
every 30 seconds. Its alert fires after two minutes of missing published data
and clears after recovery. Unreadable serving state also reports a problem;
the observer logs the failure and retries without stopping jobs.
Monitoring must be configured for that alert.

A new chain is the normal recovery. Rollback selects an older kept run, not the
lost current run. With only one published run it refuses with
`rollback_no_nonempty_run`. Explicit rollback may read marts and fail on damaged
files; that command's failure does not prevent a later start. A successful new
publish restores serving and retains the previous published run as a target.
After a rollback, targets later than the selected run leave the kept history,
so an attempt to roll forward to one refuses with `rollback_conflict`.

`serve_init` holds no login and writes the data-source file.

Jobs waits for serve_init to complete. Start serve_init, then anfra and jobs
through the normal host wrapper.  Confirm serve_init succeeds before starting jobs.
A read-only SOPS key for serve_init must be readable by uid 1001 and retain mode 0400.

The protected volume contains the manifest, `serve-<run>.duckdb`, `served.json`,
`switch.json`, `retired.json` and `.serve.lock`.
The lock is 0600 because any process that can open it can hold it.
Before a first publish, the catalog holds empty views typed from dbt contracts.
No stub files are written. Each redeploy refreshes those views on disk.
Restart anfra to use the refreshed catalog in its pooled connections.
A leftover `.unpublished/` on an old volume is inert.
Anfra mounts the volume read-only. The marts are tables of a DuckLake
on the build volume, and publish seals a copy of each file under
`MARTS_URI/<run>/<mart>/<n>.parquet`, beside the catalog's copy
(`.lake.ducklake`) and the validated record (`.publication.json`). No step
writes the marts volume, so none can change served bytes or the SQL anfra runs.
A file no later build changed is a hardlink shared with the older generations.
Anfra reads the run's marts as DuckDB tables, `MARTS_URI/<run>/.serve/serve.duckdb`.
A run with 256 MB of Parquet or more is served first, from its views, and its tables
are written right after: by the same chain, or by the job `serving_tables` once the
worker has nothing else to do.
The record, or `.tables.json` for tables written after the publish, holds that file's
size, SHA-256 and inode state. A start or a rollback serves an untouched file at
once, and hashes one whose inode state differs, such as a restored file, before the
manifest names it. `serve-<run>.duckdb` in the config volume holds views over the
sealed Parquet and answers when the tables do not match or are not written yet.
After a restore, or after the upgrade to this version, every start takes a few
seconds longer for each GB of tables, until the next publish.
Project Python jobs still run in the worker with its privileges and reach
production only through a reviewed pull request.

Retention keeps a run's data and catalog for five minutes after the run stops
being served, and always keeps rollback targets. A reader that holds a run for
longer gets an IO error, never a number from another run. Publish and rollback
remove expired and orphaned catalogs only. The prune job removes run folders
after the reader grace and skips a generation a sync has leased; its step lists
each run as removed, leased or waiting for the grace. A folder under marts that
no served run owns, such as an unfinished build or one a step made, ages from
its last change. If a step planted a folder the worker cannot remove, prune logs
`retention could not remove run` and tries again at the next pass; the prune job
still passes.

## Recovery

Each of these is a refusal or a symptom, what it means, and what to do. Commands
run on the Docker host. `marts_mount` and `build_mount` are the marts and build
volumes' Mountpoints, identified by this project's Docker volume labels.

**`served_tables_refused` in the worker's log.** The run's tables are missing or
are not the ones its record names, which a restore or a changed file can cause.
Nothing wrong is served: the run answers from its sealed Parquet, slower. If its
views are missing too, it serves empty marts and `serving_catalog_missing` is logged. Run
the chain to publish a new run, which writes its tables again.

**`publish.served_tables`.** The marts could not be written as tables, or the
file holds something else than the marts. From publish, the last run stays
served. From `serving_tables`, the new run stays served from its views. `value`
names what it found. Run the chain again; if it refuses again, the build's marts
are what to look at.

**Pages stay slow after a publish.** See which file `path` names in
`data_sources.yml` in the config volume. `<run>/.serve/serve.duckdb` is the tables.
`serve-<run>.duckdb` is the views, so the tables are not written yet, or were
refused (`served_tables_refused` above). The job gives way to another run that waits,
and is asked for again once the worker is idle. A
failed one is tried again after five minutes. After three failed runs the worker
waits for the next publish. The jobs container's log says why.

**`serving_manifest_unsupported` after going back to a core on DuckDB 1.5.** That
core does not know `&disabled_optimizers=statistics_propagation` in the manifest's
`path`. Do not remove the manifest: that serves empty marts. Its DuckDB also cannot
open a lake that DuckDB 2 has written to. So the way back after a load or a build is
the copy of the warehouse's volumes that a person took before the upgrade
([Going back](../../apps/docs/src/content/docs/guides/upgrading.md#going-back-from-duckdb-2)).
`mb`'s own backups hold the app database and no warehouse. If neither has run since,
take the option out of `path` as the next paragraph says for `.views`.

**`serving_manifest_unsupported` after going back to an older core.** It may be one
that does not know the scratch folder `<run>.views`, which a run has while it is
served from its views. Do not remove the manifest, as the refusal suggests: that
serves empty marts. Remove `.views` from `temp_directory` in `data_sources.yml` in
the config volume, and start the older core again. Edit the file as uid 1001, which
must stay its owner, and keep its mode. Or go back to the newer core and wait until
`path` names the tables.

**A query fails with DuckDB's out-of-memory error.** It needed more than its run's
share of anfra's memory and could not spill the rest. anfra keeps answering
others. The api answers 503 `engine_out_of_memory`, or 400 `engine_query_failed` when
the scratch disk was full. If the message names `max_temp_directory_size`, raise
`ANFRA_SCRATCH_MAX_BYTES` in the stack env when the disk has room. Otherwise
give anfra more memory (`MB_ANFRA_MEMORY`). Run the stack's `up -d` after either:
Compose then replaces `serve_init`, which writes the new limits, and anfra,
which may still have the run open with the old ones.

**Queries answer `engine_unavailable` for about 30 seconds after several publishes.**
anfra's own code for it is `sidecar_unavailable`. anfra keeps each published run open
until 72 to 78 minutes after its last query, and its query process ran out of memory.
Its health check restarts it. On a project whose pages read about 290 MiB of tables, an
anfra of 1,796 MiB held four publishes in that time and not a fifth. Publish less
often, or give anfra more memory (`MB_ANFRA_MEMORY`) and run the stack's `up -d`.

**`serving_limits_invalid` from serve_init.** `MB_ANFRA_MEMORY` must be a whole
number followed by `m` or `g`, and `ANFRA_SCRATCH_MAX_BYTES` a whole number of
bytes. The refusal names the setting. The manifest is unchanged.

**`anfra_scratch_busy` in anfra's log.** Two anfra processes were starting and one
held the scratch volume's lock for 30 seconds. Docker starts it again.

**`anfra_scratch_left` in anfra's log.** A start could not clear a dead process's
folder on the scratch volume. anfra starts anyway; the folder only takes disk.
With `anfra_scratch_missing` it could not make its own, most often because the
disk is full: a query too large for memory is refused until anfra starts again.

**`serving_limits_missing` in the worker's log.** The worker found no limits to
copy, because the manifest was lost. It says so once; later publishes copy a path
without limits. DuckDB may then take 80% of anfra's memory for each open run
until `serve_init` next runs. Recreate `serve_init` and `anfra` to write them again.

**`build.disk_floor` from publish or `serving_tables`.** Writing the tables needs twice the run's Parquet free
above `BUILD_DISK_FLOOR_BYTES`, on the lake's disk and on the marts' disk, and
both amounts when one disk holds them. Give the disk room and run the chain
again. The last run stays served.

**`publish_served: run <run> is served`.** The protected manifest confirms the
switch. The job failed afterwards. Preserve its files and resolve the recorded
post-switch error before retrying.

**`publish_outcome_unknown`.** A switch was attempted, but its outcome cannot
be read. Preserve the potentially served generation. Restore readable protected
manifest state before another publish or rollback. A refusal before the switch
attempt retains its original error and closes unconfirmed export access.

**`export_permissions`.** Required export access could not be installed or
verified. Use the recorded path and owner uid to repair that inode on a POSIX
ACL filesystem. The trusted bootstrap restores root ownership and fixed controls.
If `export_revoke_failed` accompanies another error, preserve the original error
and repair the named generation before enabling delivery.

**`sync_startup_refused`.** Input closure failed before sync activation. The
worker's last line is JSON only when the refusal names what it measured, that is
when it has a `field`, a `value` and a `suggestion`. The keys are `stage` (set to
this name), `code`, `field` (the refused inode), `value` (what was measured),
`rule` (only when the refusal has one) and `suggestion`. The `code` is the
refusal's own code, such as `export_permissions`; when the refusal has none and
its message is not a plain code, the `code` is `sync_startup_refused`. A serving
directory refusal prints its own message. Any other startup refusal ends in plain
text: `sync_startup_refused (WarehouseError)`, or the same line with the type
of any other error in place of `WarehouseError`, such as `SyncRefusedError` or a
driver error. Follow the suggestion. Do not widen modes or
grant new capabilities. Start again after repairing the refused inode.

**`serving_lock_timeout`.** Another serving operation still holds the lock.
Let that operation finish or investigate its holder, then retry the same action.
Do not remove the lock file while a holder is running.

**`unsafe serving file`.** Something other than the worker wrote the config
volume. Treat it as an incident. Use a fresh worker-owned config volume; do not adopt its files.

**`serving_switch_conflict`.** The manifest names neither run of the saved
switch. Restore the manifest a reviewed change wrote, then remove `switch.json`.

**`serving_catalog_missing` or `serving_catalog_unavailable`.** Startup could not use the last published run's
catalog and serves row-free views instead. Grouped answers have no rows; totals
can be null or zero. Find the run id in serve_init's log; the monitoring metric has no labels.
Start a new chain through the project's normal job trigger. Wait for its publish
to pass, then check the API and that the alert clears. If an older healthy run is
kept, `mb ops rollback --expect <current_run> --json` can serve it instead.
For an access failure, restoring access and starting again reuses the original
healthy catalog. Rollback cannot recover the current run itself and refuses if no older run is
available. Neither action is needed for startup, and marts plants cannot turn
this warning into a startup refusal.

**`serving_manifest_unsupported`.** If `temp_directory` in the manifest ends in
`.views`, do not remove it: follow "after going back to an older core" above.
Otherwise the manifest names a legacy catalog or an
unexpected path, or contains unparsable YAML. Remove it and run serve_init to start
unpublished, then publish
a successful run. A planted `marts/current` is ignored, including on a first start.

**`serving_contract_type_unknown`.** A dbt contract names a type DuckDB does not
provide. Correct its `data_type` and redeploy.

**`rollback_empty_target` or `rollback_conflict`.** A step damaged the newest kept
run's `.marts.json` or Parquet. Rollback accepts only that run, so `rollback_conflict`
answers a warehouse call for an older healthy one. What is served has not moved.
Publish a new run, and the run it replaces becomes the rollback target.

**`rollback_empty_target` after catalog loss.** Rebuilding the target catalog
could not bind its Parquet. The rollback refuses before the switch. Start a new
chain. If the target's saved catalog still exists, rollback can reuse it without
reading Parquet; damaged data then causes queries on that mart to fail.

**`PermissionError` on publish and on new runs.** Something other than the worker
changed the marts folder's mode or owner, which a step cannot do: the root is the
worker's and has no group write. Rollback answers `rollback_empty_target`, a model
diagnostic and a query diagnostic report `diagnostics_failed`, and queries on the
served run fail too. Treat it as an incident and restore the mode on the host. Use
2750, the mode the image seeds: a wider mode lets the report renderer, which runs
outside group 1000, read marts, and group write lets a step create or link there.
A volume still at the old 3770 is set to 2750 when the jobs container starts.

```sh
sudo chmod 2750 "$marts_mount"
```

**`publish.lake_refused`.** The catalog a step wrote does not pass publish's
allowlist: an unknown table, type, default or path, a delete file, an inlined row,
a catalog over `LAKE_CATALOG_MAX_BYTES`, or a link or FIFO at the catalog's name.
The refusal names the field, the value and the rule. What is served stays as it
was. Fix the model that wrote it, or raise `LAKE_CATALOG_MAX_BYTES` (1 MiB to
16 GiB) only for a lake that is truly that large, and rerun the chain.

A chain checks the served generation before it loads any source (D15). When the
field is `served_generation`, the value is a run id and the suggestion names a
fresh volume, the marts volume holds none of the runs the anfra config volume
names. That happens when build and marts move to fresh volumes and anfra config
keeps its old one. Give anfra config a fresh volume too, together with build and
marts, and run the chain again: it starts from an empty lake. Or mount the marts
volume that holds the runs. **On a project that builds in BigQuery, do not
start with a fresh anfra config volume first:** save the old rows as "A project that
builds in BigQuery" below says. When the marts volume still holds another kept run,
only the served one is gone: treat it as an incident and restore the marts
volume from a backup, since an empty lake would drop rows the kept runs still
have.

**`lake.location_refused` or `lake.setting_out_of_range`.** `LAKE_URI` is not a
`file` URI, or names a folder equal to, inside or holding the marts, anfra config,
build artifacts, load scratch or backups folder; or `LAKE_CATALOG_MAX_BYTES` is
outside its bounds. Correct the setting in the host's environment
(`docs/deploy/vm.md`) and restart jobs.

**`rollback_before_upgrade`.** The run was published before the marts moved to the
lake, so it holds no catalog copy and nothing serves its layout. Publish a new run
and roll back to that. The old folders are removed by prune after the reader grace.

**`build_file_unsafe`.** A step planted something DuckDB would open as the worker: a
link or FIFO at `build.duckdb`, `.wal`, `.wal.checkpoint` or `.wal.recovery`, or
anything at `.tmp` or in `raw_lake` but regular files and folders the worker can
list. The worker
checks before it starts each load, dbt build and dbt docs step, so the run fails at
once, where a FIFO would have hung the step with the build lock held. The refusal
names the path. Treat it as an incident and remove that one path from the build volume,
then rerun the job. If you removed `build.duckdb`, the next chain loads and builds again,
and every source that loads into it is read from its start. In `raw_lake`, never remove
more than the named path: the folder holds loaded data no other place has. If the named
path is `raw_lake/raw_lake.ducklake` itself, a step has replaced the lake's catalog: read
`lake.catalog_missing` below before you run anything. A
model diagnostic reports this as `diagnostics_failed`. It reports the same for a FIFO,
a link or a folder the worker cannot list anywhere under marts, such as the old
`marts/current`, and a query diagnostic does so inside the served run's folder.
`ops_explain.py` gives every failure that code, so none names a path. Retention
ignores a folder whose name is not a run id, so a step's `marts/x` stays until you
remove it.

**`lake.catalog_missing`.** `raw_lake/raw_lake.ducklake` is gone and the data files
beside it are not. The catalog names every row's file and holds the place each load goes
on from. A load that made a new one would ask every source of the lake for everything
again, from live systems, so loads, dbt builds and dbt docs are refused. Nothing was
removed, no source was read, and what is published stays served.

1. Find the catalog: moved by hand, or in an image of the build volume or the server. Put
   it back with owner and group 1000 and mode 640, and run the chain. An older one works
   too: each load goes on from the place that catalog holds and reads again what came
   after it. One from before the last weekly copy names a data folder that is gone, and
   is refused (`lake.option_refused`).
2. Without a catalog the data files cannot be read. First check what a load of each
   source from its start costs that system, and what the source no longer holds: those
   rows are lost. Then stop the jobs container, remove the whole `raw_lake` folder, start
   the container and run the chain. **That chain reads every source of the lake from its
   start.**

**The build volume.** The lake lives here (`LAKE_URI`, `lake.ducklake` and its
`lake/` folder), so a large project's marts are most of its disk. Every build
starts by restoring the catalog from the served generation, so a catalog a step
damaged costs nothing served; orphaned data files are deleted by that step. The
dbt build, `lake_maintain` and `lake_prepare` (`lake_restore` on BigQuery) stop with `build.disk_floor` when
free space on any disk they write falls under `BUILD_DISK_FLOOR_BYTES`. Each load and
build first removes what a stopped raw lake copy left (`docs/specs/2026-12-18-raw-lake.md`,
D7), so a full disk that a copy caused needs nobody.
A step can stop the runs after it here. A link or FIFO at
`build.duckdb` or beside it fails the next load, dbt build or dbt docs step with
`build_file_unsafe`, and so does anything at `.tmp` but folders the worker can list
and regular files. A run whose earlier step planted it does not reach publish. A plant
made by the dbt build step itself lets publish land, because publish never opens the
build file, and fails the run at its catalog step. Garbage at `build.duckdb` or
`chmod 0` of the build folder fails the next load or dbt build step with its own
error, and an artifacts folder the worker cannot read fails the run with
`ArtifactError` once its dbt build has finished, before publish. Each lasts until an
operator removes it. What is served stays as it was, unless a run published before its
catalog step failed, and rollback still runs. A step that never exits holds the build
lock, because load and dbt have no deadline, so no job runs until the jobs container
restarts. Treat each as an incident: restart the jobs container through the host
wrapper if a step never ends, remove what the step left, and restore the folder's mode
if it ran `chmod 0`.

```sh
sudo chmod 2770 "$build_mount"
```

**Queries to one mart never answer.** A FIFO stands where a served run's Parquet
was. Only a generation an earlier runner published can hold one: a step cannot
write a sealed generation. The worker refuses to use it, but anfra waits on it, and that query never
returns. Publish a new run: new requests go to its catalog at once. Then restart
anfra to release what is blocked.

## A project that builds in BigQuery

A run starts from the served run's incremental marts, in the dataset
`marts__<run>`. It refuses rather than build one from nothing, because the rows its
sources no longer hold would be gone.

| The run says | What happened | What to do |
|---|---|---|
| `build.served_mart_missing` on `args.full_refresh`, just after the project moved from `duckdb` | BigQuery has no marts yet | Run the chain with `{"full_refresh": true}` |
| The same, later | The table or the dataset was deleted, or the server was restored to a run whose dataset is gone | Restore the table or the dataset in BigQuery, which keeps it for seven days by default |
| `build.served_mart_missing` on `MARTS_URI` | Nothing is served though runs were published: a volume is new or not mounted | Mount or restore the marts volume and `anfra_config`. The datasets of the published runs stay until another run is published |
| `publish_foreign_marts`, "must hold the configured owner alone" | Somebody was added to the dataset's access list, or the stack got another service account | Make the configured service account the only entry, as OWNER. That changes no row. If another entry could write, look at the rows first: a changed one goes into every later number |
| `copy.rows_differ` | A mart on the server would not have had as many rows as in BigQuery, also after it was read whole | Look for what else writes to the run's dataset, then run the chain again. Nothing was published |
| `copy.over_limit` | What changed, and the marts that are copied whole, are over `max_copy_bytes_per_run`. The message names the largest | Raise the setting, or make a large mart `incremental` with `partition_by` on its date |

A run that passed can show a failed `marts_copy` step before one that passed. The copy
of the changed partitions of a mart gave another number of rows, was dropped, and the
mart was read whole. Or BigQuery would have read more than the changed partitions
hold. The second step says which mart and why. One such run needs nothing. If it is
the same mart every run and its rows differed, look for what writes to the run's dataset.
If BigQuery would have read more, every mart that would have been copied by partitions was
read whole. If that happens every run, report it as a fault of the core.

`{"full_refresh": true}` ends the first three. A person decides it: it builds **every**
incremental model from nothing. A mart with `full_refresh: false` in its config keeps
its rows, so if its own table is missing, that setting has to go first.

**When a volume is gone for good, or came back from an older backup, save the old rows
before that run.** The dataset `marts__<run>` of the last published run may hold the only
copy. It stays while the server serves another run than the one published last, and is
dropped once another run is published. The refusal names the dataset and the marts.
**After a restore of the app database, look in BigQuery too:** a run published after the
backup is not named, and its `marts__` dataset holds newer rows. The core never drops
one it does not know, so delete it yourself when you are done. Copy the tables
in BigQuery into a dataset of your own, with a name that does not start with `marts__`.
The core never touches it. Then run with `{"full_refresh": true}`, and bring the rows
back with a source that reads your copy.

A new commit is not held to the table it no longer needs. Commit the change first: an
image built from uncommitted files carries the old commit's id, and is judged as it.

A restored copy of the app database has the installation id of the stack it came
from. Never let it use the same Google Cloud project: each stack would drop the run
datasets of the other.
