# The runner's transform, publish and rollback

## Build secret tools with patched Go

The jobs image builds sops v3.13.3, age v1.3.2 and supercronic v0.2.51 with the
digest-pinned Go 1.27.5 image for each target architecture. Upstream release
binaries embed fixable HIGH vulnerabilities. supercronic was a checksummed
download until 16 December 2026, when five advisories against Go 1.27.3
(CVE-2026-97044, 97047, 97048, 97049 and 97053) reached its newest binary too. The committed tools/go.mod and go.sum pin the
module graph, including patched go-jose, crypto, net, text and grpc.
Go's dependency selection requires crypto v0.60.0 and text v0.44.0 with net v0.64.0,
which fixes GO-2026-7051 and GO-2026-7052 (12 December 2026).
Checksum verification refuses lockfile changes. Builds disable CGO and automatic
toolchain downloads, trim paths and embed fixed versions without a build ID.
Only binaries reach the runtime. Project images keep their existing copy paths.
The Python lock already supplies msgpack 1.2.3, urllib3 2.8.0 and setuptools
84.2.1; dlt brings setuptools into the runtime. Both core runtimes install the
patched zlib from the signed 20261119 Debian snapshot.

This stops being right when the three tools' releases use patched Go and libraries.
Then return to checksummed release downloads.

## Project Python packages

Optional `pipelines/requirements.lock` adds hashed PyPI wheels to the load child.
One wheel added 862,359 bytes to a 1,066,864,999-byte image in a real build.
A review measured 353 MB for facebook-business, google-ads and
google-api-python-client together. This is an image-size measurement, not a
supported-source list; package versions and dependency choices change its cost.
Locks resolve for both Linux architectures using the image's Python minor.
Different dependency sets refuse; pip reads only canonical parser output.

The core runtime removes system pip, its metadata and its three launchers.
Project builds mount only pip's module read-only from the same digest-pinned
Python base during wheel installation. Neither runtime retains that mount.
This keeps Python isolation, pip isolation, hashes, wheels only, no dependency
resolution, no cache, the fixed PyPI index and root-owned target permissions.
Pip's vulnerable vendored copies remain build-only; no build backend runs.
This stops being right when a pipeline needs an sdist, conflicts with a core pin,
needs another Python minor or the mounted installer cannot enforce these controls.
Reassess the pinned installer then; keep its vendored packages out of the runtime.

## Wait for the api's migrations

The worker checks for `job_request` every two seconds before enqueueing its
deploy catalog request. The api owns migrations. After 300 seconds without
the table, the worker exits with one error line and lets its restart policy
try again. Compose health dependencies can leave jobs in Created after a slow
migration, and Railway has no depends_on. Waiting in the worker covers both.
This stops being right when the api's migration process publishes a readiness
contract shared by every deployment target, or migrations need more than 300
seconds between retries.

`mb dev up` requests sample data unless a chain has passed, still holds its
run lock or has an untaken request. A failed or killed first chain is retried
on the next start. An unchanged jobs container is preserved only with a cached
build: a rebuilt project image can replace jobs and interrupt a chain.
Schedules and production requests do not use this development retry condition.

## Phase 7 evidence and deletion authority

The worker records dlt resources and dbt models in run history. Saved build
bundles hold compiled SQL and run_results, with a SHA-256 in the dbt build
step. Their root is worker-private on jobs' build volume, never mounted by
api. Exact raw/JSON-escaped matches against known secrets refuse writing;
encoded variants can pass. Trusted worker code with filesystem access and
jobs_rw can rewrite both evidence and digest; the DB role alone changes history.

The earlier dlt-plus-run-history ownership inference and previous tagged-view
removal were replaced on 2 November 2026. Only the reviewed
`warehouse_drops.yml` list authorizes deletion. dlt metadata identifies tables
inside a listed schema; it never grants DROP authority over another schema.
Template removal writes exact inventory names into that list atomically with
its file changes. Tags and previous manifests alone authorize no drop.

After a successful build, publish and catalog at the same SHA, prune applies
each entry under the run/build locks. Identifiers are quoted and every DROP
uses RESTRICT, never CASCADE. Each entry is one warehouse transaction. An app
evidence write can fail after warehouse commit; no cross-database atomicity is
claimed. A later pass observes absent objects and records completion.
`docs/decisions/templates.md` describes blockers, one-shot IDs and reload loss.

Plans and bundles are raw build data. Current diagnostics use plain EXPLAIN;
any later route that executes or serves raw build diagnostics needs explicit
raw-data authorization, audit and a real authorization test. The API report
reader trusts the runner's redacted scalar result, not files on its own mount.

These decisions stop being right when deletion no longer follows reviewed git,
or worker-written evidence must survive compromise of jobs_rw. That requires
separate evidence authority before expanding access.

## Worker and step identities

**The jobs worker and scheduler run as uid 1001; project steps run as uid 1000.** Decided by Martin on 2026-11-02. A project step previously shared the
worker's provider key, writable crontab and signal permissions. It could start
a process through supercronic outside descendant cleanup and read later steps'
secrets while its run passed.

Jobs starts as root with CHOWN, SETUID, SETGID, KILL and SETPCAP. Its entrypoint runs
only installed core code with Python's isolated mode before dropping root.
Two setpriv execs first establish inheritance, then empty the bounding set
and enter 1001:1000. CHOWN migrates only the pinned marts root and is then
dropped. Only SETUID, SETGID and KILL remain effective, permitted,
inheritable and ambient. No project code runs as root. no-new-privileges stays
on. Each project step clears inheritance and ambient capabilities before
entering 1000:1000; all five capability sets are empty after exec.
Both image builds strip setuid and setgid bits from regular files. Only the
shared build and marts directories retain setgid. Worker reads of step output
open every parent directory and the file with O_NOFOLLOW, require a regular
file and cap each read at 32 MiB. This also covers catalog and dlt reports,
serving history and benchmark markers, preventing symlink reads as the worker.

KILL lets the worker target descendants. Broad cleanup runs only in the core
`lane_reaper` with no groups or capabilities, as uid 1000 and uid 1002 for build
and existing previews, uid 1003 for sync, uids 1005 and 1004 for actions, or uid
1006 for the child that fetches a feed. No
uid is in two lanes. UID 1001 never broadcasts.
`LaneCleanup.quiescent` must be true before
locks are released or `supervise` restarts only the failed lane. Unproved cleanup
parks that lane with its locks and alerts, keeping the peers alive. A lane failure
never requests an automatic shared-container restart.

Lane cleanup and the reaper go ahead only after one check,
`pid_namespace_is_own`, proves the PID namespace is the container's own: not
the kernel's initial one, its procfs this namespace's, and every process in it,
init included, in the caller's cgroup. Any failed read refuses. An inode test
alone missed shared namespaces that are not the kernel's first, such as
`--pid=host` under Docker in Docker, where `kill(-1)` would reach other
containers' processes of that uid. This stops being right if a runtime puts
processes of other containers or the host in the jobs container's cgroup. A
runtime that splits the jobs container across cgroups only parks the lane.

Direct lane commands keep a non-dumpable uid 1001 console parent, like
`supervise`. It retains the initial environment for the lane child's lifetime.
The non-dumpable uid 1001 child starts with its final allowlisted environment.
Its fixed isolated module argv carries only the descriptor for a private pipe.
The pipe carries at most 64 KiB of JSON strings before the child imports the CLI.
The child runs in its own process group and receives each forwarded SIGINT,
SIGTERM, SIGHUP and SIGQUIT once. The parent returns the child's exit status.
The parent alone holds a private lifeline pipe writer for its lifetime and
never writes to it. Before CLI import, the child validates the read end,
clears inheritance and starts a daemon watcher. EOF sends SIGTERM directly to
the main thread on every platform, including when the parent dies before the
thread starts. The normal stop path cleans descendants and releases locks
only after proving quiescence.
This stops being right when the supervisor's initial environment must be hidden
from trusted uid 1001 code, which needs a stronger process boundary.

Supercronic has no secrets or capabilities. Its crontab is
0600 inside a worker-owned 0700 directory, beside the private request socket.
Provider files must be owned by uid 1001 with mode 0400 and mounted read-only.

Build remains owned by uid 1000. The marts root belongs to 1001:1000 at mode
2750. It was 3770, the 2770 Martin decided on 2026-11-18 plus the sticky bit,
until marts moved to DuckLake: now only the worker writes the root, and steps
create, rename, unlink and link nothing there
(`docs/specs/2026-12-09-ducklake-marts.md`, D5). A volume still at 3770 is
upgraded when jobs starts. Steps cannot change root controls.
The trusted serve_init bootstrap migrates a legacy root before prepare-serving,
with CHOWN, SETUID, SETGID and SETPCAP dropped before its wrapper or command.
Every root mbr, with_secrets.sh jobs or observer exec repeats this pinned setup.
The default ACL governs marts, restricted by creation mode. Only temporary directories that project
steps use are shared with that group. Scheduler state and durable evidence
remain private to the worker. Newly created evidence directories remove the
inherited setgid bit before the unchanged 0700 owner check.

Backups are uid 1001's alone: directory 0700, members 0600. Project steps
cannot inspect, plant, replace or delete an archive. Maintenance pipelines
keep uid 1001 and clear every capability. age and pg_dump are installed core
tools, run no project code and need the private output path. The worker creates
the staged 0600 file, and age opens that path as the same uid. No descriptor
handoff is needed. Keeping them on 1001 avoids granting project steps access
to that path or the backup database credential. Existing ownership and mode
checks remain unchanged.

Dev uses a separate named backup volume seeded from the image's uid 1001
directory. Production binds need the ownership change in
`docs/operations/backup-restore.md`. Restore runs no project code, so its
single uid is 1001 with no capabilities and a read-only backup mount; it needs
no worker/step split.

This stops being right if project jobs become untrusted in-process code,
maintenance tools load project plugins, steps need another privilege, or steps
must be isolated from each other's current credentials and shared warehouse
files. Those cases need separate containers or another stronger boundary.

The jobs container has three lanes that run processes as other users, each a
worker of the supervisor with its own lock: builds (`mbr worker`), syncs with
notifications (`mbr sync-worker`) and actions (`mbr action-worker`). The feeds
worker runs its loads in the build lane. An action's sender is uid/gid 1005 and
passes every check of the sync child below, but has no state directory; why the
lane is apart is in [connections](connections.md#a-lane-of-their-own-for-actions).

The isolated sync contract reserves uid/gid 1003; Phase 8's renderer stays
1002:1002. `sync_command` uses isolated core imports, and `protect_sync_process`
checks all capability sets, groups and non-dumpability before receiving scoped
credentials over a pipe. `private_sync_state` requires 0700 state under protected
ancestors. `Warehouse.read_published` supplies read-only inputs under API-issued
Postgres grants after Cerbos and decision audit, with a final lease handoff check.
`sync_sender.SyncSender` alone performs reviewed public HTTPS upserts. These
component contracts add no network or row-bearing API path. issue 16 owns
activation and the end-to-end proofs carried to it; issue 17 owns the combined
integration proof. Required
data-owner review still covers trusted project jobs with worker privileges.

**A DuckDB profile is recorded for a table model only.** The pre-hook in
`transform/macros/profiling.sql`, which `mb init` writes, works under dbt-duckdb
1.11 for a table, and cannot work for an external model, so an external
model's run step has its execution time and no profile. That is the
documented behavior, not a fallback.

Found 2026-10-25 with dbt-core 1.12.6, dbt-duckdb 1.11.0 and DuckDB 1.5.6, on
the fixture project in `stack/runner/tests/jobs/fixtures/`. Holds until the
next bump of any of the three; `stack/runner/tests/jobs/test_transform.py`
checks it on every run.

## Why a table works and an external model does not

DuckDB writes `profiling_output` again after every statement on the
connection that reads data, and keeps only the last. A `pragma`, `alter`,
`drop`, `begin` or `commit` does not write it.

- A table is built by one `create table as`, then renamed. Nothing after it
  writes the file, so the file holds the build: CPU time, peak buffer memory,
  cardinality.
- An external model runs `create table as`, then `select count(*)` on that
  table, then `copy ... to '<model>.parquet'`. The file ends up holding the
  copy, which says how long writing Parquet took and nothing about the
  model's SQL. Recording it as the model's profile would mislead, so the hook
  skips external models.
- dbt-duckdb opens a new connection (a new DuckDB cursor, with its own
  settings) for each node, so the next model or test never writes into a
  model's profile, and no post-hook is needed to turn profiling off.

The step's `detail.profile` holds the profile's totals. The operator tree is
left out (`mb ops explain` gives plans), and so is the SQL, which the manifest
already holds.

## The dbt contract gains MB_RUN_PROFILES_DIR

The runner sets it to `profiles/` in the run's temporary directory; the hook
writes `<unique_id>.json` there. Where it is unset, as in `dev_build.sh`, a
parse or `mb check`, nothing is profiled: there is no run to record it with.

The `dbt_project.yml` that `mb init` writes turns the hook on for every model
of the project with one line under `models: <project name>:`:

```yaml
+pre-hook: "{{ start_profiling() }}"
```

It covers the organisation's models and the ones copied in from a template
alike, since both are the project's own (`docs/decisions/templates.md`). `mb init`
writes the macro with it.

## Rows

`rows` comes from dbt's adapter response. dbt-duckdb 1.11 reports none (its
response is only `OK`), so a model's step on duckdb has no rows. dbt-postgres
reports the rows a table was built with, and -1 for a view, which is recorded
as none.

## What transform records, and what publish checks

- dbt runs with its target named `prod`, never `dev`: dbt projects branch on
  `target.name`, and a production run must not take the dev branch.
- `dbt build` is one step of kind `dbt_build`, measured by `run_step`; each
  model is a step of kind `dbt_model` named by its `unique_id`, with dbt's own
  status in `detail.dbt_status`. The whole build and its models have kinds of
  their own, as `dlt_pipeline` and `dlt_resource` do for dlt, so `mb ops top`
  never counts the build's time twice.
- When the build fails, its models are still recorded from
  `run_results.json`; when dbt stops before running a node, as on a parse
  error, it writes no results and only the build step is recorded.
- `publish` serves the run's marts only when the run's last `dbt build` step
  passed. A mart is written before its tests run, so a run whose test failed
  has marts that must not be served. `publish` alone, in a run with no build,
  refuses too.
- `chain` runs `load`, `transform` and `publish` by name, in one run. The
  first job that raises ends it and fails the run, so a failed load or build
  never reaches `publish`, which checks the build again on its own.
- `publish` and `rollback` confirm the run still holds its locks just before
  they switch what is served, and raise `LockLost` if not: the next runner
  fails a run that lost them, so that run must not leave its marts served.
- `rollback` is recorded as a step of kind `rollback`, whose `detail.run_id`
  is the run served after it.

## dbt deps

**Open.** transform runs no `dbt deps`. The project's jobs image runs it
when it is built (`stack/project/jobs.Dockerfile`), which is once per image,
and `/project` is read-only at run time. Caching the packages under the build
volume instead needs `packages-install-path` in each project's
`dbt_project.yml`, since dbt 1.12 takes it from nowhere else.

## The load child's memory

**The load child loads DuckDB from jsonl, and the sample source frees each
table's rows once dlt has extracted them.** Loading the sample at scale 1,
the child peaked at 2,583 MiB in the jobs image and was killed at its
2,560 MiB limit, as the end-to-end test found. It now peaks at 855 to 885 MiB.

Peak resident memory of the load child as `run_step` records it, in MiB, for
the sample source with end date 2026-06-30 on duckdb:

| scale | before, jobs image | after, jobs image | after, macOS |
| ----- | ------------------ | ----------------- | ------------ |
| 0.1   | 1,601              | 425               | 447          |
| 0.2   | 1,919              | 505               | 520          |
| 0.5   | 2,461              | 636               | 641          |
| 1     | 2,583, killed      | 885               | 871          |

At scale 1 on macOS, phase by phase in one process: the imports take
90 MiB, the generator adds 425 MiB (343 MiB of it the rows, counted object
by object), dlt's extract and normalize add 60 MiB, and dlt's load into
DuckDB adds 3,046 MiB.

- **The load.** dlt's default file format for DuckDB is `insert_values`.
  Its load job sends each file as `INSERT ... VALUES` statements of up to
  16 MiB, which DuckDB parses inside the child, up to 20 at once (dlt's load
  workers). With one worker the load still adds 1,745 MiB. From `jsonl`,
  which DuckDB reads itself, it adds 470 MiB. Each warehouse names its
  format in `dlt_loader_file_format`, and `load.py` passes it to dlt.
  Postgres keeps `insert_values`: its own server parses the statements, in
  the postgres container.
- **The rows.** `dlt.resource(rows)` kept every list until the child exited,
  through normalize and load. The source now yields each table from a
  generator, 1,000 rows a page, which holds the only reference to it. After
  extract the child's resident memory falls from 537 to 282 MiB.

Neither changes the data. A SHA-256 of every table's rows is unchanged at
`(42, 0.05)`, `(42, 0.2)` and `(42, 1)` up to 2026-06-30 and `(7, 0.5)` up
to 2025-12-31. At scale 1, all 15 tables loaded from `jsonl` have the same
column types and the same rows as from `insert_values`, dlt's own ids aside.

`test_every_pipeline_loads_with_one_step_per_resource` holds the
child under 720 MiB at scale 0.2. Measured on macOS, the fix peaks at 505 to
533 MiB, the rows kept through the load give 603 to 632, and `insert_values`
gives 1,805. Found 2026-10-25 with dlt 1.31.0 and DuckDB 1.5.6; measure
again when either is bumped.

The sample then grew from two years to three (1,095 days, 85,000 orders at
scale 1), and the bound moved with it from 576 to 720 MiB. On 2026-10-26 the
child peaks at 614 to 629 MiB at scale 0.2 (three runs) and 1,067 MiB at scale
1, both on macOS. The bound is 10% over the highest peak seen at scale 0.2 (656
MiB), room for run-to-run spread. The table above is the two-year history.

The DuckDB dlt writer loads one file at a time. DuckDB uses
`warehouse.settings.threads` for the work inside each file load, so a single
load can still run in parallel.

On Linux ARM64 with 16 CPUs in the process affinity mask, the same DuckDB
fixture at scale 0.2 and end date 2026-06-30 measured these results.

| Writer settings | Peak RSS (MiB) | Pytest time (s) |
| --------------- | -------------- | --------------- |
| Default thread and file concurrency | 986 | 15.31 |
| Four DuckDB threads, dlt default | 917 | 16.11 |
| Four DuckDB threads, one dlt file load | 469.2 | 16.86 |

All three runs loaded the same row counts. The last passed the existing
720 MiB limit.

### An emptied table on DuckDB

**The DuckDB load skips a JSON lines file that holds nothing**
(`warehouses/duckdb_pipeline.py`). For a replaced table that had rows and now
has none, dlt truncates the table and loads a JSON lines file without a line.
DuckDB's `read_json` gives such a file one column named `json`, so dlt's insert
by name failed, and with it the load, on every run until a row came back. The
same happened to any table whose source materializes its columns and yields no
row. The skip reads the file itself, and only a compressed one, dlt's default,
because only its end shows that it is whole. A file with a byte in it, one cut
short, or one written with compression off is still DuckDB's to read or refuse.
A source that raises stops the load in extract, before any table is truncated.
dlt's DuckLake destination copies files the same way, so the raw lake's loads
skip such a file too.

Parquet for a table without rows works too, but it takes a step on every
resource of every source that notices no row came and yields a format hint.
`insert_values` for every table costs the memory measured above. Found
2026-12-19 with dlt 1.31.0 and DuckDB 1.5.6. Remove the module when dlt loads an
empty JSON lines file into DuckDB and DuckLake itself.

## dlt in production

**dlt keeps its working files on the build volume's disk, one folder per
package, deleted when the package ends. The core decides how dlt runs; the
operator sets the disk limits and the jobs memory; a package's
`pipeline.yml` tunes four settings and names the columns it leaves out or
pseudonymizes.** Decided 8 December 2026, with dlt 1.31.0.

Found: the load child's `DLT_DATA_DIR` was a temporary folder in `/tmp`, the
jobs container's 512 MiB tmpfs. dlt spills its buffers to files, but those
files were memory too, counted against the jobs limit beside DuckDB and the
worker, and a source that extracted more than 512 MiB failed with no space
left. Completed load packages stayed until the whole load ended, so the
folder held every package's files at once.

What the core decides, for every package:

| Setting | Value | Why |
|---|---|---|
| `DLT_DATA_DIR` | `LOAD_SCRATCH_URI/mb_load_*/<package>/dlt` | On disk: dlt spills there without spending memory. Deleted when the package's step ends; a load removes what a killed load left. Starting empty is right, since dlt restores state and schema from the destination. |
| `LOAD__DELETE_COMPLETED_JOBS` | `true` | A loaded package's files go at once. |
| `LOAD__TRUNCATE_STAGING_DATASET` | `true` | A merge's staging copy of the rows does not stay in the warehouse. |
| `NORMALIZE__WORKERS` | `1` | Normalize runs in the child's process. A pool multiplies its memory on a 2-CPU container. |
| load workers | 1 on DuckDB, 4 on Postgres | Measured above, in `dlt_destination()`. |
| DuckDB `memory_limit` in the load | the dbt build's budget, `duckdb_memory_limit` | Without it DuckDB takes 80% of the container beside dlt itself. The load and the build never run at once. DuckDB spills to `build.duckdb.tmp`, on the same disk. |
| file format | `jsonl` on DuckDB, `insert_values` on Postgres | Measured above. |

What the operator sets, on the host (deploy/vm.md):

- `MB_JOBS_MEMORY` and `MB_JOBS_CPUS`: pins for the jobs container's limits,
  set with `mb sizing set` ("The stack's limits follow the host" below).
- `DUCKDB_HEADROOM_BYTES`, default 1 GiB: the jobs memory a duckdb build
  leaves outside DuckDB ("dbt's memory on duckdb" below). A load leaves at
  least that, and more when its own process already holds more (below).
- `LOAD_SCRATCH_CEILING_BYTES`: the most one package's dlt files may take.
  Past it the worker stops the child (`load.scratch_ceiling`). Unset, it is
  half the scratch disk's free space above `BUILD_DISK_FLOOR_BYTES` when the
  package starts, at least 8 GiB, so on a duckdb warehouse the loaded rows
  still fit beside the files on the same disk. It was a fixed 8 GiB until a real project's first
  load of one event source wrote 8.95 GB of files on a host with far more
  disk free; a fixed number cannot follow the host. The load measures it
  because `mb sizing` sees the Docker host's memory and CPUs but not the
  volume's disk; `mb sizing show` names the rule and the setting. Stops being
  right if the scratch moves to a disk of its own, where the whole of it
  above the floor could go to the files.
- `BUILD_DISK_FLOOR_BYTES`, default 2 GiB, named `LOAD_DISK_FLOOR_BYTES`
  before DuckLake marts: the free space a load, the dbt build, `lake_prepare`
  and `lake_maintain` keep on the build volume's disk and on `LAKE_URI`'s,
  checked before each step and while it runs (`build.disk_floor`). The
  defaults match restore's floor and ceiling.
- `LOAD_SCRATCH_URI`: where the files go; the build volume by default.

Each is a ceiling, never a reservation: an idle jobs container holds none of
it, and the scratch folder is empty between loads.

What a package sets in `pipelines/<name>/pipeline.yml`
(docs/standards/pipelines.md): `timeout_minutes` (default 360, so a hung
source no longer blocks every later run), `buffer_max_items`,
`file_max_bytes`, `extract_workers`, `store` (the build file or the raw lake),
`frozen` (why the source brings no new rows: the freshness of its inputs reads
it, and a load warns when such a source brings rows again), `copied_on` (the day
of that copy), and the columns to drop or pseudonymize before the load. These depend on the source: how wide its records are, how
long its first load takes, whether its resources run in parallel. Everything
else refuses with `pipelines.settings_invalid`, because a project that tunes
normalize workers or load workers can push the container past its memory.

The step's environment stays an allowlist. The load child sets the dlt
settings itself, before dlt reads its configuration, so a project's files
reach no other dlt setting. A `SOURCES__<PACKAGE>__*` variable
reaches the package's child only when `secrets.yml` declares its name with
`used_by: [jobs]`, and dlt reads its per-source sections from those. The build
lane drops an undeclared one (`lane_environment.py`), so a setting is declared
too, and lists its values under `plain_values` ([secrets.md](secrets.md)). Its
value is the operator's, set outside the project.

Not done: `stop_grace_period`. dlt drains a load on SIGTERM, but the worker
stops its children itself when it is stopped and records the run, and the
next run loads from the state in the destination. `file_max_bytes` has no
core default: rotation changes no data and lets dlt delete a loaded file
sooner, but its effect on the load's memory was not measured. The load's DuckDB connection
has no `max_temp_directory_size`: DuckDB spills next to the build file, on the
build volume the floor watch reads, so the floor bounds it. A build file on
another volume would need that cap. Jobs' CPUs follow the host with its
memory ("The stack's limits follow the host" below).

Measure again, on the VM in a quiet window, when dlt or DuckDB is bumped, and
before changing a default here: the load child's peak RSS in the table above
never counted the tmpfs, so it undercounted the cgroup's charge for a load.
This stops being right when jobs moves to its own machine or raw moves into
DuckLake: then the working folder belongs on that machine's disk or in object
storage, through `LOAD_SCRATCH_URI`. Marts moving to DuckLake does not end it,
because dlt still loads raw into `build.duckdb`
(`docs/specs/2026-12-09-ducklake-marts.md`, D1). A package with `store: lake`
loads into a raw lake on the same volume, in the same child and under the same
limits (`docs/specs/2026-12-18-raw-lake.md`). The floor that guards a load
now guards every build step on the build volume and on `LAKE_URI`'s disk, as
`BUILD_DISK_FLOOR_BYTES` (same spec, D14).

## A schedule names its sources

**An entry of `schedules` in `stack.yml` may list `sources`. `load` then loads
those packages alone, and a job of the project's own gets the list.** Decided 24
December 2026.

Found: a load always read every source, so a project could not read one of them each
hour without reading all of them each hour. A source that may be asked only at night,
or that bills by the read, then set the pace for the others.

- **The chain does not take it.** Two pending chains become one, so a chain of some
  sources would swallow the nightly one of all. `load` has no such rule: a request
  waits only behind one for the same sources.
- **Whole loads are judged by source.** `load_started` says `part: true` for a load of
  named sources. `skip_load` needs a whole load that ended well, and then the newest
  load of each source to have passed (D5 of
  `docs/specs/2026-12-15-deploy-only-what-changed.md`).
- **A failed load counts for the sources it was asked for.** Its request says them, and
  one started by hand records them first (`load_asked`), so a mistyped name marks no
  other source as failed.
- **Deadlines are judged by entry.** An hourly load of one source that passes does not
  hide a nightly load of all that failed: `job_next_deadline_timestamp_seconds` is the
  earliest deadline of the job's entries, each from its own last good run.
- **The published records are not a source here.** `records_refresh` loads them by
  themselves, and a load of every source has them.
- **The served numbers wait for a build.** A saved target also waits for the next chain
  after such a load, as after any load, since no test has passed over the new rows.

This stops being right when a chain can build only what is downstream of the sources
that got rows (D6 there). Then a chain could take `sources` too.

## The stack's limits follow the host

**The stack takes the host it runs on, in three layers, each a setting in the
stack env file with a default from the host and bounds: a budget for the whole
stack, a split of that budget among the services, and pins for one service.
`mb sizing apply` measures the host at deploy and upgrade and writes the split
to an env file of its own; `mb dev up` does the same on every start, so nobody
runs a sizing step by hand. `mb sizing show --json` says every value, where it
came from, the rule and its bounds.** Decided 10 December 2026, by Martin:
"Don't add stupid restrictions", and the stack must run well on an 8 GB machine
and an 800 GB one alike and use the machine to the full. Before this, `jobs`
had 2,560 MiB and 2 CPUs on any machine, so a 32 GB VM built in 2.5 GiB on 2
cores, and the scale 1 DuckDB build on the test VM was killed at that limit
whenever the VM was busy.

The rule, in `metrics_book/sizing.py`:

| layer | setting | default | bounds |
|---|---|---|---|
| host | none | `docker info`'s `MemTotal` and `NCPU` | at least 7,168 MiB and 2 CPUs on a server (`sizing.host_too_small`) |
| budget memory | `MB_STACK_MEMORY`, `24g` or `50%` | server: the host less a sixteenth (at least 1,024 MiB) less what other containers on the daemon hold, refused when that is under the minimum; `mb dev up`: half the Docker host | 6,144 MiB (an 8 GiB host's) to the host less its reserve |
| budget CPUs | `MB_STACK_CPUS`, `6` or `50%` | server: the host's cores less other containers' CPU limits, clamped to the minimum when that is under it, since CPU limits make processes wait rather than fail; `mb dev up`: half | 2 to the host's cores |
| CPU mode | `MB_STACK_CPU_MODE`, `share` or `cap` | `cap` when other containers were found, else `share` | |
| warehouse | none | stack.yml's `warehouse.type`, read from the project `mb sizing` runs in, and its `builds_in_stack` trait in `warehouse_traits.yml`; outside a project, sized as a warehouse that builds elsewhere | |
| fixed services | none | their compose memory limits, 1,952 MiB with the gateway overlay | |
| API memory | `MB_API_MEMORY` pins it | a sixteenth of the budget, at most 2,048 MiB, within what pins on jobs, anfra and Postgres leave | at least 512 MiB |
| API anfra query slots | follows the API's memory and anfra's processes, as `MB_HOST_API_QUERY_SLOTS` | two page reads' lanes (one per anfra process, at least 3), within what half the API's memory holds, 60 MiB a query beside 139 MiB | 2 to 16; the API refuses to start with more than its heap holds |
| anfra processes | follows anfra's cores and memory, as `MB_HOST_ANFRA_PROCESSES` | one per core of anfra's share, each with at least 1,536 MiB; one when anfra's memory or cores are pinned | 1 to 8; each replica gets an even share of anfra's memory, and of its cores in cap mode |
| Postgres memory, builds in the stack's Postgres | `MB_POSTGRES_MEMORY` pins it | what anfra's and jobs' eighths leave of what the fixed services and the API leave | at least 1,024 MiB |
| Postgres memory, other warehouses | the same | a sixteenth of the budget, out of jobs' rest, within what the others leave | 1,024 MiB to 16 GiB |
| Postgres settings | follow Postgres's memory `L` | `shared_buffers` `L / 4`, `effective_cache_size` `L * 3 / 4`, `maintenance_work_mem` `L / 16` (64 MiB to 2 GiB), `work_mem` `(L - L / 4) / 300 / 2 / 2` (4 MiB to 2 GiB), `/dev/shm` `L / 4` (at least 256 MiB) | unsized, Postgres's defaults and 256 MiB |
| Postgres CPUs | `MB_POSTGRES_CPUS` pins it | a quarter of the budget's cores | 1 to 4 |
| Cerbos CPUs | `MB_CERBOS_CPUS` pins it | a quarter of the budget's cores | 0.5 to 2 |
| anfra memory | `MB_ANFRA_MEMORY` pins it | a quarter of what the fixed services, the API and Postgres's 1,024 MiB floor leave of the budget, as beside the old fixed Postgres; where builds run in the stack's Postgres an eighth of what the fixed services and the API leave | at least 2,048 MiB |
| jobs memory | `MB_JOBS_MEMORY` pins it | the rest, less Postgres's sixteenth; where builds run in the stack's Postgres an eighth, like anfra | at least 2,560 MiB |
| API CPUs | `MB_API_CPUS` pins it | a quarter of the budget's cores | 1 to 4; a pin may use up to the stack budget |
| CPUs, share mode | `MB_JOBS_CPUS`, `MB_ANFRA_CPUS` | every budget core each; jobs leaves one at 4 cores or fewer | at most the budget |
| CPUs, cap mode | the same | jobs the budget less 2, anfra half | at least 2, at most the budget |

A pin must fit: the pinned memory and every other service's limit or floor
together stay within the budget (`sizing.pins_exceed_budget`, which names the
largest pin that fits). A budget above the host less its reserve refuses with
`sizing.stack_budget_exceeds_host`, one below an 8 GiB host's with
`sizing.budget_below_minimum`, both naming a value that passes.

| host | jobs | anfra | API | Postgres memory | Postgres, Cerbos CPUs |
|---|---|---|---|---|---|
| 8 GiB VM, about 7,900 MiB, 2 CPUs, any warehouse | 2,560 MiB, 1 | 2,048 MiB, 2 | 512 MiB, 1 CPU, 2 slots | 1,024 MiB | 1, 0.5 |
| 32 GB test VM, about 32,100 MiB, 8 CPUs | 18,073 MiB, 8 | 6,309 MiB, 8 | 1,880 MiB, 2 CPUs, 6 slots | 1,880 MiB | 2, 2 |
| the same, postgres warehouse | 3,282 MiB, 8 | 3,282 MiB, 8 | 1,880 MiB, 2 CPUs, 6 slots | 19,698 MiB | 2, 2 |
| 64 GiB, 16 CPUs | 39,496 MiB, 16 | 14,104 MiB, 16 | 2,048 MiB, 4 CPUs, 6 slots | 3,840 MiB | 4, 2 |
| 64 GB, 16 CPUs, beside an app | 14 CPUs | 8 CPUs | 4 CPUs, 6 slots | | 4, 2 |
| 800 GiB, 96 CPUs | 556,872 MiB, 96 | 190,744 MiB, 96 | 2,048 MiB, 4 CPUs, 6 slots | 16,384 MiB | 4, 2 |
| the same, postgres warehouse | 95,500 MiB, 96 | 95,500 MiB, 96 | 2,048 MiB, 4 CPUs, 6 slots | 573,000 MiB | 4, 2 |

Beside the limits, compose gives serving the right of way:

- **CPU weight.** api, Postgres, anfra and Cerbos have `cpu_shares: 2048`, jobs
  256. Docker on cgroup v2 turns those into `cpu.weight` 174 and 35, so when
  cores are short a build gets about a fifth of what serving gets, not an
  eighth (measured in #530).
  Weights cost nothing when the cores are idle, which is why share mode can
  give jobs every core.
- **Reserved memory.** api 256 MiB, Postgres 512 MiB and anfra 1 GiB carry a
  memory reservation (cgroup `memory.low`): the kernel reclaims their pages
  last when the host is short.
- **OOM order.** jobs has `oom_score_adj: 500`, so if the host itself runs out,
  the kernel kills a build before anything that serves.
  Inside jobs, each step starts through util-linux `choom`, which setpriv
  execs after its uid switch: it raises its own `oom_score_adj` to 1000,
  which needs no privilege, then execs the step. When the container's own
  limit is reached the kernel takes a step that keeps that value before the
  worker; a step can lower its own value again, no further than the worker's,
  and then the worker may be the one taken. A failed write fails the step
  before it starts. cgroup v2 `memory.events` counts `oom`, each time the
  container reached its own limit, and `oom_kill`, each of its processes any
  out-of-memory killer took, the host's global one included. A step that ends
  by SIGKILL while both rose fails with `step.out_of_memory` instead of
  `exited with code -9`. The failure carries the container limit, the step's
  peak and the container's (`memory.peak`), and the warehouse engine's own
  limit where the engine runs in jobs, at most that much for a load, whose
  headroom also covers what its process held. Its suggestion names
  `mb sizing set MB_JOBS_MEMORY <value>`, then `mb sizing apply` and
  `dc up -d jobs anfra`, where the value is twice the current limit rounded
  up to a whole GiB, because jobs cannot see the host's budget; when
  `mb sizing set` refuses that pin as `sizing.pins_exceed_budget`, the
  suggestion says to raise `MB_STACK_MEMORY` instead. A SIGKILL while only
  `oom_kill` rose is the host running out of memory: it fails with
  `step.host_out_of_memory`, which suggests freeing host memory or rerunning
  `mb sizing apply`, and no larger `MB_JOBS_MEMORY`, which would make it worse.
  Both are a diagnosis, not proof: a step can OOM-kill a child of its own and
  then end by SIGKILL. The run fails as it did, with no retry: the same size
  would fail the same way, and the worker takes the next run.
- **No IO weight yet.** cgroup v2 `io.weight` needs the BFQ scheduler, which
  most cloud VMs do not run, and Docker ignores it there; `io.max` needs the
  device's numbers.

Why this shape:

- **The limit stays.** It is isolation, not a budget: a runaway build is
  killed inside `jobs` by its own cgroup instead of starving Postgres or the
  api, or waking the host's OOM killer. Above the floors, the memory limits
  add up to the budget, so they never promise more than the machine has. CPU
  limits are quotas, and weights decide who waits when they overlap.
- **The host is Docker's.** `docker info` describes the machine that runs the
  containers: the VM, or Docker Desktop's VM on a Mac, never the Mac itself.
  It is also where the operator runs compose, so the same command serves a
  VM, Dokploy and `mb dev up`.
- **A shared host gives the stack less.** Every running container outside the
  stack's compose project is counted by its memory limit, or by what it uses
  now when it has none, and by its CPU limit; with any found, CPU mode is
  `cap`, so jobs leaves cores to its neighbours too. `--project-name` names the
  stack's own containers; without it every running container counts.
- **A laptop keeps half.** `mb dev up` sizes to half the Docker host and never
  subtracts other containers, so parallel test stacks on one machine size
  alike and a developer's other work keeps the rest.
- **anfra scales too.** Every query runs there, and anfra 0.26 documents no
  memory, thread or worker setting of its own, only "at least 512 MB"
  (anfra.ai/docs/self-host), so its container limit is what bounds it. Builds
  usually run at night and queries in the day, but both limits are ceilings
  that can be reached together, so they split the pool rather than overlap.
  The quarter is a starting point, not a measurement.
- **The floors are the old limits.** They fit the smallest supported host, an
  8 GiB VM, whose kernel reports about 7,900 MiB; there the limits add up to
  7,968 MiB as before, and the public demo keeps exactly its old sizes. `mb dev
  up` keeps the floors on a smaller Docker host instead of refusing it.
- **The reserve grows with the host.** 1 GiB holds the OS, Docker and a proxy
  (Traefik measured 216.7 MiB on the 8 GiB VM); a platform such as Dokploy runs
  more beside the stack, and on a large host the page cache that serves the
  marts' files is worth keeping. `MB_STACK_MEMORY` sets the budget directly
  for an operator who wants more or less.
- **Pins win in compose itself.** The limit is
  `${MB_JOBS_MEMORY:-${MB_HOST_JOBS_MEMORY:-2560m}}`, and the same for
  `MB_JOBS_CPUS`, `MB_ANFRA_MEMORY`, `MB_ANFRA_CPUS`, `MB_API_MEMORY`,
  `MB_API_CPUS`, `MB_POSTGRES_MEMORY`, `MB_POSTGRES_CPUS` and
  `MB_CERBOS_CPUS`. Settings live in the
  stack env file; `mb sizing set` changes one line there and leaves every other
  line, and its diff shows sizing lines alone. `mb sizing apply` writes only the
  `MB_HOST_*` names, to a file of its own that holds no secret, and refuses a
  file it did not write (`sizing.env_file_foreign`), so it can never rewrite
  the stack env file. A deployment that never ran it gets the floors, but the
  guides' `dc` and Dokploy command name the sized file, and Compose refuses to
  start until it exists.
- **Measured at deploy and upgrade, not at container start.** Compose cannot
  compute a limit, and a container cannot raise its own. The host changes
  rarely; when it is resized, the operator runs `mb sizing apply` again and
  recreates `jobs`, `anfra` and `postgres`.
- **Inside the containers nothing reads the host.** DuckDB's budget and
  threads in `jobs` follow the container's own cgroup (`memory.max`,
  `cpu.max`), as `duckdb_memory_limit` already did. dbt's own thread count
  stays 4: DuckDB holds memory its limit does not count, and dbt's concurrency
  multiplies it (Rune's probe, 10 December 2026), so it waits for the DuckDB
  budget to account for it.

Not covered: under Infisical, anfra starts through `mb secrets start`, which
hands Compose an allowlisted environment and no env file, so anfra keeps its
floor there while jobs, started with `dc`, is sized; the api, Postgres and
Cerbos keep their floors, Postgres its default settings, and the api its 2
anfra query slots. Widening that allowlist is
a change to the host launcher's security test, left for its own review.
Two more pieces are open issues: drift between
the host and the sizes in `mb sizing` and `mb verify`
([#529](https://github.com/enum-studio/metrics-book/issues/529)), and page
latency within 1.5 times idle under a build
([#963](https://github.com/enum-studio/metrics-book/issues/963)), measured
below.

Test stacks size the same way: `stack/e2e` and `stack/dev/test-vm.sh` start
stacks through `mb dev up`, so a proof on the test VM runs with half the VM as
its budget. Several proofs at once each size to that half, so their limits
together can promise more than the VM has; a stack's real use at scale 1 is a
few GiB. The scale 1 group pins `MB_JOBS_MEMORY=2560m`, the 8 GiB host's, so
it keeps proving the smallest size whatever machine runs it.
`test_the_dbt_build_stays_under_its_memory_bound` checks the enforced limit
against the sized file rather than a number.

This stops being right when `jobs` or anfra moves to a machine of its own,
when the platform sets container limits itself (Kubernetes requests and
limits, Railway's plans), when a measurement shows builds and queries need a
different split or reserve, or when anfra gains a memory or thread setting of
its own, which should then be set from the same limit.

### Page latency under a build

Serving's CPU weight is meant to keep pages fast while a build runs. Measured
on 22 Dec 2026 (#530), it does not keep them within the target of a p95 at most
1.5 times the idle one, at either size.

How it was measured: one stack at scale 1, on a 16-CPU, 64 GB test host with no
swap, at main's `f6bcf9bb`.

- **Pages:** the sample's home page (17 queries) and two report pages (14 and
  8), warm, 4 reads in flight.
- **Windows:** idle was 240 s. Under a build counted only the reads inside a
  full chain.
- **Export:** a CSV export of 50,000 rows of `ecommerce_inventory` at
  `variant_days` grain, always in flight.
- **Host load:** other containers kept it between 2 and 9, so the host was not
  quiet.
- **Runs:** one at each size.

| size | window | reads | p50 | p95 | p99 | p95 against idle |
|---|---|---|---|---|---|---|
| 8 GiB host, pinned | idle | 1,484 | 573 ms | 1,211 ms | 1,467 ms | |
| 8 GiB host, pinned | under a build, 817 s | 3,069 | 858 ms | 2,383 ms | 4,343 ms | 1.97 |
| test host's own, 8 CPUs | idle | 3,809 | 243 ms | 396 ms | 477 ms | |
| test host's own, 8 CPUs | under a build, 479 s | 3,265 | 480 ms | 1,386 ms | 2,143 ms | 3.50 |

No read failed. The chain took longer under reads at both sizes: 817 s against
607 s at the 8 GiB size, and 479 s against 385 s at the host's own.

What the run found:

- **Cores are not the main cause at the host's size.** The stack had 8 of 16
  cores and still missed by more there. Postgres sat at its fixed 1 GiB at both
  sizes while each export stored its rows in it (#527). The run did not
  separate the export from the chain; #963 measures them apart.
- **anfra ran out of memory four times at the 8 GiB size** under the export.
  Exports failed for 65 to 86 seconds until anfra was back (the fourth outage
  was still on when the chain ended), 277 of 823 seconds in all, and 47 exports
  passed (#962).
- **jobs reached its 2,560 MiB limit at the 8 GiB size** without being killed,
  with a 703 MB DuckDB spill file. The dbt build took 213 s under reads, against
  142 s without.

Three values that do not follow the host were checked in the same runs, and
stay as they are:

- **dlt's normalize step keeps one worker** (`NORMALIZE__WORKERS`). The sample's
  load took 153 to 171 s with 1 worker and 160 to 170 s with 4 at the 8 GiB
  size. At the host's own size it took 130 to 173 s with 1 and 151 to 152 s
  with 4. Neither size was 20% faster with 4. The load peaked at 825 MiB.
  Revisit it when a project's load is longer than its build.
- **`BUILD_DISK_FLOOR_BYTES` stays 2 GiB.** The largest burst a scale 1 chain
  wrote on the build volume was 1.07 GB at the 8 GiB size, mostly the spill
  file, and 395 MB at the host's own. The marts were about 500 MB. Revisit it
  on a small VM disk or a real project's load.
- **No `memswap_limit` yet.** No test host has swap, and every container's
  `memory.swap.peak` was 0. On a host with swap a container could swap up to
  its memory limit, because `memory.swap.max` equals `memory.max`; #963 sets
  it.

### Serving grows with the host too

**The api's memory, its anfra query slots and the CPUs of Postgres and Cerbos
follow the budget like jobs and anfra do; an 8 GiB host keeps exactly its old
limits.** Decided 11 December 2026, from a page-load study on a dev stack and
the two live hosts. Before this, a 64 GiB, 16-core host served pages with an
api of 512 MiB and 2 anfra queries at a time, Postgres on 1 core and Cerbos on
half of one, whatever the sizing gave jobs and anfra.

What the live hosts showed, from each container's cgroup `cpu.stat` since it
started:

| container | limit | periods throttled |
|---|---|---|
| Cerbos | 0.5 CPU | half of the periods it ran in, 1,599 s waiting |
| api | 1 CPU | 10,789 periods, 458 s |
| Postgres | 1 CPU | 22,547 periods, 283 s |
| anfra | 2 CPUs | 573 periods, 43 s |

IO pressure was near zero: the marts are served from the page cache. One read
of a large page spent longer throttled in the api than running there.

Why each rule:

- **The api's memory grows because a small heap costs CPU.** The api is one
  Node process, and Node gives V8 about half of the container's memory (259
  MiB at 512 MiB, 1,120 MiB at 2 GiB). On a cold read, paired and alternated
  on one dev stack, a 2 GiB api spent 30 to 40 percent less CPU per page than
  a 512 MiB one (Profit, 13 queries: 854 ms to 541 to 605 ms), with
  byte-identical answers. It stops at 2 GiB: one event loop uses one core
  however much memory it has.
- **The api's slots follow its heap and anfra's processes.** Until 12
  December 2026 they stopped at 6; now at two page reads' lanes, a lane per
  anfra process (`docs/decisions/anfra.md`, "One anfra process per core").
  The history: `ANFRA_QUERIES_IN_FLIGHT`
  caps the anfra queries the api builds at once, because each holds about 60
  MiB of V8 heap while its result is parsed and checked; 2 was what the 259
  MiB heap held beside its 139 MiB base. The slots are computed from half the
  api's memory, and the api refuses at start a count its heap cannot hold,
  naming the count that fits. At 2 GiB with 14 slots, 28 concurrent builds of
  about 7 MiB each peaked at 377 MiB with no OOM event. The cap of 6 comes
  from anfra, not memory: anfra 0.26 compiles one query at a time, and one
  cold page with 15 queries in flight ran slower than with 3 (a 13-table page
  65 to 110 ms slower, anfra CPU 960 to 1,420 ms). So one page read sends at
  most 3 to anfra at once (`PAGE_READ_ANFRA_LANES`, its gate), and 6 lets two
  readers do that at once. Several readers at 14 slots could not be told apart from 2 on a
  loaded machine; the number rises when a quiet run shows it helps.
- **More slots fill the answer budget sooner.** The 16 MiB of answers held in
  flight does not grow with the heap, so one person who starts many large
  queries at once gets some 503 answers with a retry suggestion where 2 slots
  made them wait. The refusal is the existing one; the budget's own sizing is
  separate work.
- **Postgres and Cerbos get a quarter of the cores, up to 4 and 2.** Every
  query passes through both: Cerbos decides it, Postgres holds the rate
  limit, the audit row and the evidence. On a quiet dev stack their extra
  cores changed nothing measurable, because one page's work there fits the
  old quota; on the live host they waited on their quota under real load,
  which is the case the rule is for. The caps stop where a page of a few
  dozen queries cannot use more.
- **The API gets a quarter of the cores, up to 4.** Its event loop is one
  thread (280 to 370 ms of a warm 13-query read is main-thread work no core
  shortens), but V8's collector, libuv's pool and compression run beside it.
  On a 16-core host one page read spent 7.3 s throttled at 1 CPU and none at
  4. Moving SQL checks and masking off the main thread is its own change.
- **In cap mode anfra takes half the cores.** Cap mode is for a host shared
  with other containers; it gave anfra a quarter, 3 cores of a 16-core host,
  while jobs took 14. DuckDB in anfra runs as many threads as anfra's CPU
  quota allows, one query's time stopped falling at 4 to 8 threads, and a
  page runs several queries at once, so serving gets half. Builds and reads
  rarely overlap, and the CPU weights decide when they do.

This rule stops being right when the api runs more than one process or worker
thread (then cores and memory scale together), when anfra compiles queries in
parallel (its compile runs on one thread in 0.25), or when a measurement shows
Postgres or Cerbos need more than their caps.

### Postgres's memory follows the host, and the warehouse

**Postgres's memory is sized like jobs' and anfra's, with a pin,
`MB_POSTGRES_MEMORY`, and its old 1 GiB as the floor. The split follows the
warehouse stack.yml names: on `postgres`, where every build and query runs in
Postgres, anfra and jobs each get an eighth of what the fixed services and the
API leave and Postgres the rest; on any other warehouse Postgres gets a
sixteenth of the budget, from 1 to 16 GiB, out of jobs' share, so anfra keeps
the quarter it had beside the old fixed 1 GiB. Its memory settings follow its
limit.** Decided 22 December 2026, from issue
[#527](https://github.com/enum-studio/metrics-book/issues/527). Before this, an
800 GiB host on a postgres warehouse gave jobs 572,232 MiB and Postgres 1 GiB
with Postgres's default settings (`shared_buffers` 128 MB, `work_mem` 4 MB),
while the build ran in Postgres.

The settings follow Postgres's limit `L`, in `postgres_settings` in
`metrics_book/sizing.py`. `work_mem` is pgtune's data warehouse rule
([github.com/le0pard/pgtune](https://github.com/le0pard/pgtune)); the others
are the usual quarters, and `maintenance_work_mem` is a sixteenth rather than
pgtune's eighth, so autovacuum's 3 workers fit beside `shared_buffers`:

| setting | rule | at the 1 GiB floor, 1 core |
|---|---|---|
| `shared_buffers` | `L / 4` | 256 MB |
| `effective_cache_size` | `L * 3 / 4` | 768 MB |
| `maintenance_work_mem` | `L / 16`, 64 MB to 2 GB | 64 MB |
| `work_mem` | what `shared_buffers` leaves, over 3 for each of the 100 connections, over 2 parallel workers per gather, halved: `(L - L / 4) / 1200`, 4 MB to 2 GB | 4 MB |
| `/dev/shm` (`shm_size`) | `L / 4`, at least 256 MiB | 256 MiB |

Why this shape:

- **The warehouse decides who builds.** On duckdb, dbt's DuckDB runs inside
  jobs; on bigquery or snowflake the build runs at the provider. On postgres it
  runs in the stack's Postgres, so the build share belongs there. anfra only
  sends SQL to Postgres on that warehouse, and jobs only loads, so an eighth
  each holds them; both keep their floors.
- **`mb sizing` reads the warehouse through the project format.** It runs in
  the project's checkout, as the deploy guides already say, and `mb dev up` in
  the project's root. Outside a project it sizes for a warehouse other than
  postgres and says so in `warehouse.source`; a stack.yml that does not parse
  refuses with `project.unusable`.
- **Each setting falls back to Postgres's own default.** The command line is
  `-c shared_buffers=${MB_HOST_POSTGRES_SHARED_BUFFERS:-128MB}` and the same
  for the others, so a stack nobody sized, or Postgres started through
  `mb secrets start`, runs as before.
- **Connections stay at 100.** The api's pools hold at most 72 (#415), beside
  dbt's 4 threads, the load and anfra, inside Postgres's default. Parallel
  workers stay at Postgres's defaults (8, 2 per gather): Postgres's cores stop
  at 4.
- **`work_mem` fits every connection at once.** It is pgtune's rule, so 100
  connections each running a few sorts or hashes, with their parallel workers,
  stay inside the limit beside `shared_buffers`, `/dev/shm` and autovacuum. A
  larger `work_mem` would make a build's big join or a wide group-by run in
  memory instead of spilling to disk, and the kernel would kill a Postgres
  backend, which restarts every session on the server: the build, the api's
  reads and the audit. It stays at Postgres's own 4 MB up to a 6 GiB limit and
  reaches 12 MB at 19.7 GiB.
- **The load stays at 4 statements at once.** A larger server could take
  more, but each load job is a connection, and
  `docs/decisions/postgres_connections.md` leaves 19 sessions beside the api
  and the core paths for warehouse queries, transforms, project jobs and
  monitoring. Letting the load follow the server waits until the connections
  are sized with Postgres too.
- **An external Postgres warehouse is sized as the stack's.** The trait says
  where builds run for the warehouse type; a `WAREHOUSE_DATABASE_URL` that
  names a server outside the stack still gives the stack's Postgres the build
  share. Pin `MB_POSTGRES_MEMORY` there.
- **scale_1 proves the floor.** The scale_1 end-to-end group pins
  `MB_POSTGRES_MEMORY=1024m` beside `MB_JOBS_MEMORY=2560m`, so
  `scale_1_postgres` builds at the 8 GiB host's size on any machine, and
  `test_the_dbt_build_stays_under_its_memory_bound` checks that Postgres runs
  with the limit and settings the sizing wrote and was not killed.

These are starting points, not measurements. This stops being right when a
measurement shows `work_mem` or the eighths need another share, when the
stack's pools pass 100 connections, or when Postgres gets cores beyond 4 on a
postgres warehouse, where its parallel workers should then follow them.

## The dbt child's memory

DuckDB's dbt profile limits its buffer manager to the jobs container's memory
limit less `DUCKDB_HEADROOM_BYTES` (default 1 GiB), the room for dbt and for
memory DuckDB does not count. Without a limit, the Phase 6b scale 1 build was
killed with exit -9 in both the full end-to-end run and an isolated retry. At
the default 2560 MiB, dev and runtime profiles use the same 1,536 MiB; "dbt's
memory on duckdb" below has the rule.

## dbt starts from the last run's parse

**The worker keeps the `partial_parse.msgpack` a run's select step wrote and
writes it into the dbt target folders of that run's lineage step and of the next
run's transform before dbt starts.** Each run's workspace is a
new folder, so each dbt call parsed the whole project again. On the example, on
a test server, a cold parse took 16.5 s, and a parse seeded with the last
build's file 5.9 s, most of it dbt starting up. A saved target's refresh runs
three dbt calls, two of them cold before this.

dbt decides what of the file it may use. It compares each file's hash, the
profile, the variables and the environment variables the project read, and
parses again what changed. It cannot check that the file is what dbt wrote, and
the lineage step takes the policy tags from it. So the worker reads the file
right after the select step, which parses and lists nodes but runs no SQL. The
build that follows runs the models, whose SQL can write any file of the run's
folder. Only a warehouse that takes partial builds has a select step; on another
every dbt call parses cold. The worker keeps the file for runs of the same commit
in the same project folder, and drops it when the core's build, dbt, the adapter or their versions differ, or
when the run's secret values do: dbt keeps the value of each environment
variable the project read. It
lives in the worker's memory (`dbt_parse.py`): no other process writes it, a new
worker starts cold, and a benchmark neither keeps nor uses it.

This stops being right when dbt keeps its parse across runs itself, or when a
file dbt reads at parse can differ between two runs of one commit in ways dbt
does not compare.

## The postgres server's memory

**The postgres warehouse loads `insert_values` in INSERT statements of at most
1 MiB, 4 load jobs at once, not `csv` through `COPY`.** Both are set in
`PostgresWarehouse.dlt_destination()` (`max_query_length`, of which dlt sends
half, and `max_parallel_load_jobs`); `load.py` knows neither.

A server backend holds about 50 times an INSERT statement's size while it
parses it: about 800 MiB for one of dlt's default 16 MiB statements. dlt ran
11 of them at once, and the stack's postgres container was killed at its
1 GiB limit, as the end-to-end test found. Now the server holds at most 4 MiB
of statements at once, whatever the scale.

Peak memory of the postgres container in MiB, loading the sample at scale 1
up to 2026-06-30, with the stack's image, a volume, 1 CPU and the 1g limit.
Usage is what `docker stats` shows; private is the cgroup's `anon`, the
backends' own memory. Sampled every 0.25 s; each load took 17 to 20 s.

| dlt loads                 | statements | jobs at once  | usage      | private    |                        |
| ------------------------- | ---------- | ------------- | ---------- | ---------- | ---------------------- |
| `insert_values`, defaults | 16 MiB     | 11 seen of 20 | 1,008      | 942        | killed 13 times        |
| `insert_values`, 1 worker | 16 MiB     | 1             | 952        | 797        | at its limit 911 times |
| `insert_values`           | 1 MiB      | 12 seen of 20 | 408        | 360        | loaded                 |
| `insert_values`           | 512 KiB    | 13 seen of 20 | 243        | 196        | loaded                 |
| `insert_values`, chosen   | 1 MiB      | 4             | 261 to 268 | 134 to 155 | loaded                 |
| `csv` through `COPY`      | streamed   | 14 seen of 20 | 193        | 34         | rows miscounted        |

The cgroup's `memory.peak` reads 731 to 748 MiB for every load that finished:
it counts the page cache of the written tables, which the kernel reclaims.
512 KiB statements measured lower than the chosen limits, but with 20 jobs
they could hold 20 statements at once; 4 jobs of 1 MiB bound it at any size.

**Why not `csv`.** It measured lowest, and at scale 0.2 it loads the same
column types and rows as `insert_values`. But dlt 1.31.0's `CsvWriter`
counts a table's fields as its rows (`sum(len(row) for row in items)`), and
dlt's main branch still does on 2026-10-25. load records those counts as each
`dlt_resource` step's rows: customers 7,490 for 1,070 loaded, at scale 0.05.
When dlt counts csv rows correctly, `csv` through `COPY` is the better format:
set `dlt_loader_file_format` to it and drop both limits.

The limits change no data. At scale 0.2, all 15 tables loaded this way have
the same column types and rows as with dlt's defaults, dlt's own ids aside
(`test_the_sample_loads_the_types_and_rows_dlts_defaults_load`).
`test_a_load_sends_the_server_at_most_4_mib_of_insert_statements_at_once`
holds the bound, and `test_every_pipeline_loads_with_one_step_per_resource`
the recorded rows. Found 2026-10-25 with dlt 1.31.0 and the pgvector pg18
image; check `CsvWriter` and measure again when either is bumped.

## dbt's memory on duckdb

**A dbt build on duckdb gives DuckDB the `jobs` container's memory limit less
`DUCKDB_HEADROOM_BYTES`, in whole MiB, set in the dbt profile's `settings`, not
DuckDB's default of 80% of the container: 1,536 MiB at the default 2,560 MiB,
7,168 MiB at 8 GiB. The jobs image sets `DUCKDB_JE_MALLOC_CONF` to
`dirty_decay_ms:0,muzzy_decay_ms:0`, so DuckDB's allocator hands freed memory
back to the kernel at once.**

DuckDB 1.5 links jemalloc. Memory DuckDB frees stays in the process until
jemalloc's decay returns it, and `memory_limit` counts none of it. In the scale 1
build that retained memory reached about 800 MiB beside the full 1,536 MiB
budget: the dbt process's anonymous memory peaked at 2,343 MiB while DuckDB
reported 1,535 MiB in use, and it still held 929 MiB when DuckDB reported 26 MiB.
With the worker beside it, the container reached its 2,560 MiB limit, and
whether the kernel killed the build depended on how fast it reclaimed the
lazily freed pages, so on how busy the host was. A killed run reports
`step dbt build exited with code -9`, and the VM's kernel log says
`Memory cgroup out of memory: Killed process (dbt)`, at an `anon-rss` of 2.1 to
2.3 GB. The same overshoot killed the sample-scale reverse ETL replay.

The sample at scale 1 on duckdb, measured on the test VM on 2026-12-10, each
variant one dbt build inside the running `jobs` container, DuckDB's budget
1,536 MiB, 1 s samples:

| allocator                                       | dbt process peak | memory DuckDB did not count, at most | at the end | dbt build | host load |
| ----------------------------------------------- | ---------------- | ------------------------------------ | ---------- | --------- | --------- |
| DuckDB's default                                | 2,343 MiB        | 1,959 MiB                            | 929 MiB    | 96 s      | 14.5      |
| `dirty_decay_ms:0,muzzy_decay_ms:0`             | 1,768 MiB        | 186 MiB                              | 271 MiB    | 132 s     | 11.3      |
| background threads, flush at 32 and 64 MiB      | 1,867 MiB        | 1,702 MiB                            |            | 122 s     |           |
| one dbt thread                                  | 1,904 MiB        | 1,436 MiB                            |            | 126 s     |           |

A second run on one stack, at loads 8 to 17, settled which option matters. With
DuckDB's default allocator the build was killed at 2,359 MiB, and with
`muzzy_decay_ms:0` alone at 2,275 MiB. With both decays at 0 it passed in 105 s,
peaking at 1,673 MiB, with at most 163 MiB DuckDB did not count.

The same day, three full `scale_1_duckdb` chains at loads 6 to 11 on DuckDB's
default allocator: one passed with the container at 2,556 of 2,560 MiB, two
were killed with the dbt build step at a 2,528 MiB peak RSS.

DuckDB's own allocator settings (`allocator_flush_threshold`,
`allocator_background_threads`) only flush past a threshold, so the memory
stayed. `DUCKDB_JE_MALLOC_CONF` is DuckDB's documented way to set jemalloc's
options, and DuckDB 2 already sets `muzzy_decay_ms:0` by default. It reaches
every process that opens DuckDB: the lanes pass it through (`PUBLIC` in
`lane_environment.py`), step children keep it (`BASE_STEP_ENVIRONMENT`) and publish
hands it to the table writer (`warehouses/serve_tables.py`).

`DUCKDB_HEADROOM_BYTES` is the jobs memory a build leaves outside DuckDB: dbt's
Python process, DuckDB's untracked allocations and the worker beside it, about
1 GiB in the table above with the allocator fixed. It is an operator setting in
the host env file, default 1 GiB (1,073,741,824), at least 512 MiB, and at most
the container's limit less 512 MiB, so DuckDB keeps at least 512 MiB. Outside
that range the profile refuses with `build.duckdb_headroom`, the field, the
value and the range that would pass; a jobs container too small for any
headroom is told to raise `MB_JOBS_MEMORY`. A fixed share, as the earlier 60%
rule was, wasted memory on a large container: at 8 GiB it left DuckDB
4.8 GiB where the measured need beside it is 1 GiB. `duckdb_budget` in
`apps/cli/src/metrics_book/dbt_profile.py` returns the budget with its value,
source and bounds, for the sizing report.

**A load leaves DuckDB's budget room for what its own process already holds.**
dlt's extract and normalize run in the same child process as the load's
DuckDB, before the load step opens it. The runner runs dlt's steps one by one
(`run_steps` in `jobs/load.py`) and opens the load's destination with the
process's peak resident memory so far. The headroom is the larger of
`DUCKDB_HEADROOM_BYTES` and that peak plus 512 MiB, and DuckDB keeps at least
512 MiB. A larger real project's first load showed why: pyarrow decoded a
Parquet file's 631 MiB footer into about 5 GiB, DuckDB took the 25 GB jobs
container's limit less 1 GiB, and the kernel killed the load. On a duckdb
warehouse dlt converts Parquet to JSON lines in normalize, so the load step
reads none, and a footer's size measured at the load would see nothing; the
process's peak covers any cause. A small load keeps the default: its peak is
a few hundred MiB. `mb sizing show` names the rule under
`memory.load_duckdb_headroom_bytes`. This stops being right if dlt runs
normalize in another process, or if the load reads Parquet itself: then the
memory to leave is the load step's own, and measuring before it opens misses it.
The headroom guards an honest load against the kernel, not a hostile one: the
source runs in that process and can change DuckDB's settings itself.

DuckDB spills past its budget to its temp directory, beside the build file on the
`build` volume. `test_the_dbt_build_stays_under_its_memory_bound` holds every
dbt build step under its bound. Measure again when DuckDB is bumped, the sample
grows or the `jobs` default moves.

The runner reads the limit from its own cgroup when it writes the profile:
`/sys/fs/cgroup/memory.max` (v2), else `memory/memory.limit_in_bytes` (v1),
in `duckdb_memory_limit` of `apps/cli/src/metrics_book/dbt_profile.py`.
Without a readable limit, or with none (`max`, or 1 PiB and more), it keeps
1,536 MiB. A fixed budget did not follow a larger container: a
project with 4.7 million rows parsed from JSON and 8.6 million events
deduplicated by a window function failed its build at a different node each
run, with `Out of Memory Error: could not allocate block ... (1.4 GiB/1.5 GiB
used)`, four dbt threads sharing the budget.
`test_the_jobs_image_reads_its_cgroup_limit` runs the built jobs image under
`--memory=3g` and expects 2,048 MiB and the allocator setting.

`mb sizing` sizes `jobs` from the host ("The stack's limits follow the host"
below), and DuckDB's budget follows that limit. An operator who pins it sets
`MB_JOBS_MEMORY` with `mb sizing set` in the stack env file in production, or
in the shell or `.env.local` under `mb dev up`, whose fixed `--file` list
leaves no room for an override.
`MB_JOBS_MEMORY=6g` gives DuckDB 5,120 MiB.

Model previews and profiles open their own DuckDB sessions with one thread and
keep 1,536 MiB, or their profile budget: they read one relation, may run beside
a build in the same container, and do not grow with it. How many preview
sessions run side by side does grow with the container
(`docs/decisions/catalog.md`, "Model samples are read side by side").

## Found by the end-to-end test

`stack/e2e` (`mb check --e2e`) found these on 2026-10-25, on
`build/phases-0-2`. A fixed one names the commit that fixed it; an open one
stays until it is fixed.

- **Fixed in d0401ba: the project's jobs image had no `secrets.yml`.**
  `stack/project/jobs.Dockerfile` copied `secrets/` and not `secrets.yml`.
  Every run reads it first, through `secret_values` and `load_manifest`. The
  worker died with `SecretsError: /project/secrets.yml is missing` on the
  first request it took.
- **Fixed in d0401ba and 9841c34: a failure before the job started left its
  run `running`.** `run_when_free` called `secret_values` after `begin_run`
  and outside its `try`. The worker exited, compose restarted it, and the run
  stayed `running` until another run took the build lock and failed it. Run
  76adefb7 stayed `running` for 11 minutes, until a run started by hand
  failed it with "the runner stopped mid-run".
- **Fixed in 201b20e and e60711b: loading the sample at scale 1 did not fit
  the jobs container.** The dev overlay sets scale 1, and `jobs` is limited
  to 2560m. The `sample_ecommerce` step was killed (exit -9) after 21.6 s, at
  a peak RSS of 2,536 MiB. "The load child's memory" above has the cause.
- **Fixed in d0401ba: on postgres, the project's jobs image did not build.**
  The image ran `dbt parse` with `MB_RUN_ID=parse`. The template's
  `default__marts_schema_name` refuses that value: "MB_RUN_ID must be a run's
  uuid, got 'parse'". So `mb dev up` stopped before the postgres stack
  started. The image now parses with the nil uuid.
- **Fixed in b5770b3: loading scale 1 into the postgres warehouse
  got postgres OOM-killed.** Found at 8362357 on `build/phases-0-2`, the merge
  of the scale 1 load fix. Two minutes into the first chain run,
  three backends were killed by signal 9 in four seconds, and every session
  ended, the worker's too, so the run stayed `running` ("its database
  session ended"). At scale 0.1 the same stack passed everything: the chain
  ran in 56 s, rollback served the first run, and September 2026 reconciled
  at 25,923.75. "The postgres server's memory" above has the cause.

## The dev anfra server

**`dev_anfra.py serve` is a dev tool with no supervisor, and its anfra sidecar
can die under load.** It runs `docker run --rm` with no restart policy and no
healthcheck (`templates/ecommerce/semantic/scripts/dev_anfra.py`). The stack's
anfra has both: `restart: unless-stopped` and a healthcheck on `anfra status`,
which exits 1 unless the server and its sidecars answer (`stack/compose.yml`).
So in dev a dead sidecar stays dead. Stop the server and run `serve` again.

Reported from Phase 3 work in dev. It was not measured: there is no
recorded load, memory figure or exit status, so the cause is unknown. Do not
read a failed report load in dev as a fault of the report before restarting.

Stops being right when the cause is found, or when `serve` gets the stack's
healthcheck and restart.

**`dev_anfra.py serve --port N` publishes anfra on `127.0.0.1:N`, so parallel
agents do not collide on 7878.** Without `--port` the host port is 7878. Inside
the container anfra stays on 7878; only the published port moves. The dev build
lives under the checkout's own `.metrics_book/state/dev/semantic/`, so
worktrees side by side each have a build and need only different ports.
`--port` takes digits only; anything else prints the usage and exits 2.

Stops being right when the port is chosen for the caller, such as `--port 0`
printing the one Docker picked.

## Serve a DuckDB run from its own file

**Each publish writes `serve-<run_id>.duckdb` with views pinned to that run.**
Since 14 December 2026 anfra reads the run's tables,
`MARTS_URI/<run_id>/.serve/serve.duckdb`, and this file of views answers when
they cannot be served (`serve_storage.md`). The design below is
the same for both: a path per run, switched by one rename of the manifest.
Martin chose this on 2026-11-02 after the `current` design returned three
mixed answers and left anfra failing in 11 of 24 flips. Replacing a file at
the same path also leaves anfra's pool holding the old connection.

The worker atomically renames a complete `data_sources.yml` over the old one.
The new connection path gives anfra a new pool key. Existing queries keep
one generation's sealed Parquet paths. Steps write the DuckLake, not the
sealed generation, and they cannot change the SQL catalogs. Rollback selects the saved file. Publish and
rollback remove catalogs only; the prune job removes the run's folder and its
catalog after the five-minute reader grace period and skips a generation a sync
has leased.
Postgres keeps its existing view transaction.

`test_real_anfra_publish_and_rollback_without_mixed_or_failed_answers` runs
both a Linux volume and tmpfs with two continuous readers. The tmpfs case keeps
the manifest, catalogs and store on tmpfs, but not the marts, which are a
separate volume there. With unchanged
inputs, ordinary mode runs 2 fixed-run flips and 3 short-grace retention
rounds: 18 switches under readers, removing 6 fresh runs. Full mode runs
16 fixed-run flips and 4 rounds: 34 switches, removing 7 fresh runs.
Full mode runs when a declared input changes or `MB_TEST_ROTATION=all`.
The local release gate sets `MB_TEST_ROTATION=all` for `mb check --all --json`,
including the runner suite. Its JSON reports `full_test_rotation: true`.
The test prints its mode. Ordinary mode removes one fewer run under readers.
The stress proof checks whole answers while runs switch and catches a shared catalog at the immediate answer guard in 2/2 volume and 2/2 tmpfs controls at 2 flips (418.91 seconds). It does not prove manifest atomicity. The deterministic four stop proof uses real anfra on both stores: truncating in place fails the complete answer guard at `created` in 5/5 attempts per store. Without truncation, splitting inside the UUID fails at `partial` in 5/5 attempts per store (222.74 seconds); splitting halfway failed only at `complete` in 5/5 per store. Removing the post rename directory sync fails its guard in 5/5 runs. Removing flush fails the byte presence guard before fsync in 1/1 run.
It also checks each publish's answer immediately through
anfra's HTTP API. In the full-mode measurements on 2026-11-03 the two-mart query measured 24,833 queries on
disk and 26,339 on tmpfs, with zero mixed answers and zero failures.
Each second publish answered `(600000, 6600000, 33)` rather than
`(400000, 2800000, 21)`. The stale `(3, 21)` symptom is gone in these
measurements: the new path changes the pool key. On both stores a held
connection kept its original column and lacked the new mart, as expected.
A fresh connection and the API immediately saw the renamed column and added
mart after publish. A held reader therefore no longer makes later API
requests inherit its old schema.
A direct-write control also had zero failures: 7,322 queries on disk and
8,739 on tmpfs. These probes identify the Linux writer as the measured remedy
for the bind-mount manifest errors; they do not isolate rename as the cause.
Atomic replacement remains the file-visibility guarantee. The worker and
`serve_init` write config as uid 1001. The directory is 0750 with group 1000,
and each manifest is created as 0600 and set to 0640 before rename: anfra reads
through group 1000, and the sync uid 1003 cannot list the directory. No group-writable staging
interval exists. Any uid but 1001 cannot write, including through aliases
and rename. Project steps run as uid 1000 with no capabilities. Trusted core
maintenance tools retain uid 1001. This uses the worker's existing uid boundary
and needs no Landlock. All serving catalogs, history, links and the lock also
live in this directory, outside the step-writable marts parent. The worker
refuses an owner other than uid 1001 or a mode another uid can write in the real
image, and sets a safe worker-owned directory to group 1000 and 0750.
Unsafe old volumes are not adopted. Use a fresh worker-owned config volume;
image ownership seeds new volumes only.
Any read-only SOPS provider key mounted into `serve_init` must also be readable
by its new uid 1001, retaining mode 0400. No production migration runs here.

Rollback compares `--expect` with the run named by the serving manifest.
`current` and the app's stamp cannot override it. Saved intent is reused only
when the saved switch landed. Prune locks and retained non-empty targets keep
their existing guards.

A protected intent is written before the manifest switch and removed once the
switch is finished. Recovery reconciles history with the manifest after a kill
at any fixed point, for publish and rollback. A failure after the switch reports
`publish_served` with the served run. Catalog files and atomic manifest
replacements use exclusive, no-follow creation and fsync before commit.

**Retention keeps a run for five minutes after it stops being served.** We chose
a time because the worker cannot see anfra's readers. Five minutes is far longer
than the query that reads the manifest and opens the file. A reader holding its
run longer gets an IO error, never another run's number. Measured in
`test_real_anfra_publish_and_rollback_without_mixed_or_failed_answers`, which
shortens the grace period to 5 s so retention removes files under the readers.
Publish removes the catalogs of runs past their grace. Run folders go only in
the prune job that ends every chain, which also skips a generation a sync has
leased (`docs/decisions/reverse_etl.md`). A folder a step made unremovable is
logged and retried; it does not fail prune.

**`retired.json` stamps only runs the worker served.** It first stamped every
UUID-named folder, so about 560,000 empty folders from a step passed the 32 MiB read
cap, and the next publish moved the manifest and then raised on every operation.
Every other folder now ages by `st_ctime`, which a step cannot set back. A stamp
goes after grace once its folder is gone and its run is no longer a rollback
target. Folders kept by leases or deferred pruning keep their trusted publication
history for startup. History keeps one entry per retired run whose folder is
still on disk, so it grows by one per publish while pruning is held off. Unreadable history refuses operations until trusted
retirement state is restored while its stamps could still be inside reader grace,
so prune cannot infer a shorter grace. A malformed regular, worker-owned,
single-link file older than grace is logged and treated as empty. `prepare-serving`
reusing the same config folder does not read it unless a switch is pending.
Operations that read history always refuse type, owner, link and mode failures.
A build holds the build lock,
so no retention pass runs beside one. This stops being right if runs stop being
serialised.

**A catalog is reused only if it is a regular, worker-owned file with one link.**
The directory is the worker's alone, so a catalog that fails this is an incident
and publish refuses.

**Postgres creates unpublished views at jobs startup, not in catalog jobs.**
The worker uses its owner login once before taking requests. A transaction
serializes first-time metadata creation with publish, creates
`serving.served_run` if absent, locks it in exclusive mode and rechecks for a
published run. If one exists it changes nothing. Otherwise it creates only
missing typed marts views and grants the reader access. Existing views survive
even if history was emptied. Postgres keeps stale empty views on an
unpublished redeploy until the first chain publishes. No published identity is recorded. Bootstrap
failure logs `serving_bootstrap_failed` and does not stop jobs or a later chain.
Queries without views refuse until publish. The catalog environment reads in a
server-enforced read-only transaction and returns the nil id before publication.
`serve_init` retains only reader credentials.

**A lost serving catalog starts without reading marts.** Startup replaces only
missing, zero-byte or invalid DuckDB files with typed views from dbt contracts.
Other open failures, including mode 000, preserve the original file and log
`serving_catalog_unavailable`. A separate protected
`serve-empty-<run>.<nonce>.duckdb` serves unpublished views with the same run
identity. Its manifest path changes, while history stays unchanged.
Restored access lets a later start reuse the original catalog.
A lost or invalid catalog retains the manifest and history and logs `serving_catalog_missing`
with the published run id. That preserves the last published identity, including
for `mb verify`, which reads deployment evidence without queuing work, rather
than replacing it with an empty run.
A native catalog marker distinguishes an empty replacement from a published
catalog, so explicit rollback or publish can rebuild it from Parquet.
This gives up automatic recovery of published rows after a catalog is lost.
Grouped questions return no rows, while totals can return null or zero.
The example has 12 zero totals among its 115 metrics on anfra 0.13.3.
The query response has no warning. The existing schedule observer reports
`metrics_book_serving_catalog_missing`; monitoring alerts after two minutes.
Unreadable serving state reports the same problem value and logs a retry.
The observer stays alive so its supervisor keeps jobs running.
A new chain normally restores data. Rollback can select an older kept run; it
refuses when only one run exists. No operator step is needed for startup. Failures of those explicit commands do not stop
startup. A planted `marts/current` or `marts/.unpublished` is ignored at startup.
A malformed protected manifest still refuses with `serving_manifest_unsupported`.
Martin chose removal of the handoff on 2026-11-05. A maintainer extended
that decision to a lost live catalog on 2026-11-06.
On 6 November 2026 Martin also approved catalog files before a first publish
with the job read-only, and accepted zeros on a lost catalog with an alert.
No version was released or deployed
with the old volume state, so no `mb upgrade` migration is needed.

**Native reads of step-written files run as the step's uid.** Martin decided on
7 November 2026 to move five routes: pruning, model explain, publish's Parquet
schema discovery, served query explain and dlt source schema restoration.
The child shares `run_step`'s launch, identity and descendant cleanup route.
`serve_init` uses the same route without a run row. The real-image compromise
stand-in measures uid 1000, zero effective capabilities and no secret environment
name. The kernel refuses its write to a uid 1001 0644 catalog and its read of a
uid 1001 0600 file. Normal 0640 catalogs remain readable through group 1000.
Pruning keeps one native transaction across its reads and writes. Its view SQL
analysis and dlt schema-history decoding stay inside that transaction's child.
Prune sessions use `PRUNE_TIMEOUT_SECONDS`, set to 600 seconds for metadata
refresh, dependency checks and commit in one transaction. A real transaction
held open beyond 30 seconds completes under this limit. Other native sessions
have 30 seconds. Both limits include pipe I/O and native waits. Benchmark
remaining time can shorten them. Both start when the child says it is ready,
after Python and DuckDB load and before it reads anything a step controls: on a
host at load 67 the start alone took the whole 30 seconds, and the catalog job
failed. Each session's start is bounded by 900 seconds or the benchmark's
remaining time. This stops being right if the child reads a step-written file
before it is ready; then that read needs its own deadline. The existing
descendant cleanup has a separate two-second limit; failed containment stops
the worker.
Requests and replies are bounded to 4 MiB. Replies have strict shapes and reject
duplicate keys. Child crashes, kills, oversized or malformed replies and deadlines
become coded warehouse refusals. Child diagnostics are discarded.
The worker authors every serving catalog. A temporary macro binds a parameterized
explicit Parquet schema while creating a view, so the worker never binds the
step's Parquet. Schema replies allow plain column names and a closed set of
canonical scalar types, decimals and their supported array forms. Arbitrary type grammar and invalid Unicode
never reach the worker's native binder. The persisted view uses the ordinary
reader after reopen.
The worker never adopts a child-produced catalog and keeps its own trusted
catalog metadata reads. A false schema can refuse or misdescribe a publish.
False prune metadata can change attempted reviewed drops in the build file.
A false plan can change diagnostics. False source records can change raw catalog
metadata under the requested package. These are already step-controlled data.
Pure-Python readers remain in the worker: load reports; transform results,
profiles and manifests; dbt catalog artifacts and sqlglot compiled SQL;
`.marts.json` and `read_marts`; and benchmark AML, terms and reports.
Their reads use `read_file`: no links, regular files only, at most 32 MiB.
Consumed fields have checked shapes. JSON replies also need parsing in the
worker. The benchmark's shared project root remains replaceable by a step;
bounds do not make those bytes truthful.
The build-file, WAL and `.tmp` preflight checks run before load and dbt children,
which have no operation deadline. A FIFO under `.tmp` refuses that next step
with `build_file_unsafe`. Native routes do not walk `.tmp` in the worker.
The real-image spill test forces a large sort through `RemoteConnection.execute`
under a low memory limit. Its control measures actual spill bytes. A `.tmp`
link to config and a spill-file link to the serving manifest meet kernel
permission refusals and leave the config byte-identical.
Spill remains enabled because dlt 1.31.0 restores schema history with an uncapped sort.
This design ends if a native worker reader of step-written files returns,
if a child needs worker identity or secrets, or if process containment can no
longer enforce its deadlines. A new boundary decision and security review
must precede that change.

Measured in the real jobs image against `9b85f02a`, ten one-row calls per route
add median 519 ms for read prune, 467 ms for write prune, 546 ms for model explain,
550 ms for catalog creation, 528 ms for served explain and 533 ms for sources.
Whole-chain pairs use real Postgres and local workers on the shared Mac.
After one warmup pair, three alternating pairs add median 2.291 seconds on DuckDB.
Warm chain medians are 7.352 seconds at base and 9.814 seconds after this change.
The Postgres control's median paired change is -0.112 seconds.
These observations predate the restored step-launch `.tmp` check and do not promise latency.

**Everything a manifest will name is fsynced before the manifest moves.** That is
each Parquet file, `.marts.json`, the run's folder, the marts directory, the catalog
and the config directory. Without it, a crash could leave a durable manifest naming
truncated files. Each open refuses a FIFO or a link, since a step may have swapped
one in after the check that named the file.

Martin decided on 2026-11-03 that a project's own `jobs/<name>.py` stays in the
worker for now, as uid 1001. It holds the worker's privileges, including the
serving files, and reaches production only through a reviewed pull request.

The earlier tmpfs connection refusal is explained: the machine's reaper removed
the anfra container at 08:51:50. The reaper bug was fixed. It was not a serving
switch failure.

This decision must be measured again when anfra, DuckDB or the container
filesystem changes. The pinned anfra core is closed, so the connection schema
and executable-input probes complement, but do not replace, security review.

## Warehouse plans

Query and model diagnostics use plain EXPLAIN on both warehouses. Plans contain
estimates and no real timings or runtime join filters. DuckDB disables compressed
materialization before filesystem lockdown because that optimizer prints column
minima from statistics, even when the SQL contains no such value.

Planning remains a trusted-code boundary. Postgres evaluates immutable functions
during planning; a mislabelled function can read data and put it in the plan.
Only merged code supplies these functions and SQL, and API callers choose saved
targets rather than SQL. Review is the control on that code.

Planner deadlines are best effort. DuckDB constant folding can ignore an interrupt
until the fold finishes. Its query path permits file functions inside the marts
directory; its model path also applies the reviewed function allowlist.

This stops being right if a separate, authorized profiling job bounds execution
and proves that its output cannot expose columns outside the dataset.

## Package a data source without credentials

`mbr write-data-source` selects the warehouse type from `stack.yml` and writes
the Railway anfra image's data source. The Dockerfile supplies the fixed URL
`postgres://warehouse_reader@postgres.railway.internal:5432/warehouse` through
`WAREHOUSE_READER_DATABASE_URL`; the command refuses a URL holding a password.
Baking this non-secret configuration removes the shared-volume dependency;
putting a password in an image would preserve it in layers and registry copies.
Runtime `PGPASSWORD` supplies the reader's password. Compose continues to use
`mbr prepare-serving` and its shared volume.

The planned BigQuery and Snowflake modules bake a credential-free data source
the same way and refuse, as `image_build_holds_credential`, when their owner or
reader credential variable is set during the build. The image now packages the
same reader marker, credential-free template and private-tmpfs link as
`prepare-serving`. Rendering requires a private tmpfs at
`/run/anfra_credentials`. The Railway base image has none, so a cloud image
refuses with `output=not_private_tmpfs`, exit 1, and cannot start until Railway
mounts it. Real cloud login and the cloud image build remain unproven, so both
warehouses stay in early access, not yet supported.

Stops being right when Railway can share the serving configuration between
services, Railway can mount a private tmpfs at `/run/anfra_credentials`, or
anfra changes how it receives reader credentials.

## Keep backup decryption outside jobs

Both workers wait for the API migration to create `job_request`. Jobs waits
before enqueueing its deploy catalog request; restore waits before reporting
ready or claiming restore work. Railway has no `depends_on`, and Compose may
keep jobs in Created while migrations run, so both workers guard startup.

The restore worker uses the jobs image on data and its isolated sandbox network,
with read-only mounts of the backup bind and the sandbox's volume. It executes core restore_test only and claims only that request kind.
Jobs claims every other kind. The scheduler in jobs still queues the monthly test.
The restore worker reads validated project configuration and secret names to form
its context, wait limit and redaction set, and never imports project code.

Only restore holds the backup identity, owner sandbox URL and admin sandbox URL.
Under every provider the host wrapper validates and nests /restore alongside the five monitor folders
around one fixed compose launch. Its explicit environment
mapping passes exactly the four restore secret names to that service, with empty
defaults so launching other services does not require restore configuration.
Restore stays on the internal data network. It holds no provider identity or age
key file. Its sops file is encrypted only to the host operator. A person with host
access can see the backup identity through Docker. The worker's non-dumpable state
keeps its children from reading its environment, and only age inherits the identity
pipe. This decision stops being right when Docker host access is no longer trusted,
restore needs automatic credential refresh, or its network isolation changes.
That requires a new credential delivery boundary before implementation.
The queue login remains jobs_rw,
under RESTORE_REQUEST_DATABASE_URL. Helper children get neither that login nor
source or provider secrets. Age receives the identity through an anonymous pipe.

The TOC excludes function and trigger labels, but a forged archive can place
arbitrary SQL in a selected table body. That SQL executes as restore_owner.
The role's limits block live data, server files, programs and other databases.
Worker startup terminates abandoned restore_owner client sessions and refuses
another role's session, even when its backend type is hidden. Cleanup does the
same, then drops the login's objects. It refuses persistent settings, grants,
dependencies and user-created catalog objects regardless of owner before another
run starts. Every large object and temporary namespace remaining after DROP OWNED
refuses, including low OIDs. Only the initializer-owned vector and
pg_stat_statements extensions, their members and internal types are exempt.
The NOLOGIN restore_admin owns the database and public through pg_database_owner.
The restore_owner login owns restored objects only; the existing name avoids
changing secret names and deployed logins. Its sole membership is the NOLOGIN
restore_sandbox_access group with INHERIT TRUE, SET FALSE and ADMIN FALSE.
The group holds CONNECT and TEMP on the database and CREATE on public and drizzle.
Drizzle is pre-created. Database CREATE is revoked to prevent trusted extension
scripts from running with bootstrap superuser rights.
These inherited privileges survive DROP OWNED without exposing owner powers.
Vector and pg_stat_statements remain owned by the initializer's administrator.
Restore passes --no-owner, --no-privileges and --no-comments.
**The restore test runs on its own capped Postgres, on a network it shares with the
restore worker alone.** The backup store is unauthenticated: a writer with the
public age recipient can forge an archive, and that reach matters once off-VM
storage arrives. On the shared server such an archive could get a backend killed
at the 1g cap, restarting every process, fill a volume until Postgres stayed down,
hold the build lock with no end, and leave objects autovacuum kept running as a
superuser. The other choice was to cap the archive inside the live server. Postgres
has no per-database memory, CPU or disk cap, so that choice fails. A fresh server
also proves recovery better than a database inside the live one. The login stays
non-owner, because a poisoned sandbox can still lie to the worker.

The sandbox has 384 MiB, 0.5 CPU and 64 processes. Autovacuum is off, temp_file_limit
is 64 MiB per session, WAL is minimal with no senders and a 64 MiB soft size, and
eight connections keep three for the admin. Fsync stays on: this data is thrown away,
but turning it off would speed up a filling archive and shrink the watchdog's
margin, and an honest restore fits the deadline with it on. All compose memory caps
now total 7,968 MiB.

The upstream entrypoint sets the data directory to 0700 on every start, which would
lock the worker out of it after any restart. So the service runs the image's own
docker-ensure-initdb.sh, then sets 0750, then starts Postgres.

384 MiB fits a normal restore and a much larger one. A 1,225,595,287-byte encrypted
archive, made from two GiB of synthetic rows, restored on this server in 107 seconds
with no out-of-memory kill. Its anon and shared memory peaked at 62,439,424 bytes
(59.5 MiB). The cgroup peak of 402,653,184 bytes is the 384 MiB cap itself, with the
rest reclaimable page cache. So the 64 MiB temp_file_limit also held for that
archive, whose rows carry few indexes. Restored indexes larger than temp_file_limit
would need that limit raised. The 10-second statement deadline was no test here: it
does not cover pg_restore's statements.

max_locks_per_transaction is 512, sized from what cleanup holds. Cleanup drops every
restored object in one DROP OWNED transaction, so its locks grow with the schema.
At 256 x 8 = 2,048 the first measurement was 736 locks for 124 relations. On 1 December
2026 main measured 1,970 locks for 262 relations, about 7.5 per relation, and the
queued guides, Saga, team alerts and goals migrations take it past 2,048. 512 x 8 is
4,096: twice main's need today, or about 540 relations at 7.5 per relation. It adds
about 4 MB of shared memory, scaled from the 3 MB that 64 to 256 added, inside the
fixed 384 MiB, so the compose total is unchanged. The sandbox still holds fewer lock slots than the main Postgres service and
the runbook's recovery server, which run at the default 64 x 100 = 6,400 and restore
with per-statement pg_restore, not DROP OWNED. A test fails when honest cleanup reaches
the nominal 4,096. An archive still cannot take more than the fixed table: 4,000
tables failed DROP OWNED at 256, and the doubled table scales that to about 8,000
(scaled, not measured).

This stops being right when honest cleanup passes about 3,300 locks, four fifths of
the budget, or about 440 relations. Then cleanup should drop in batches or per schema,
so its lock use stays flat as the schema grows, instead of raising the setting again.

A job always ends. A statement the worker sends has a 10-second client-side deadline.
pg_restore's statements run on its own connection, so only the job's deadline covers
them. The job has 600 seconds, the last 20 for cleanup. A breach or a deadline ends
the work through a
fresh admin login's pg_terminate_backend. Every wait in the job has its own deadline,
so a watchdog thread is enough, and it measures without ever interrupting the job
mid-statement on its queue connection. A signal handler raising into the job would
do exactly that, and an `except ValueError` could relabel what it raised.

The worker reads statvfs and walks allocated blocks through a read-only mount of the
sandbox's volume, before work and once a second. The default floor is 2 GiB and the
ceiling 8 GiB. It stops 1 GiB above the floor, because a sample is up to a second
old. An archive inserting 8,000-byte rows wrote at 344 to 596 MB/s under the 0.5 CPU
cap, through the page cache, which statvfs counts at once. Across twelve runs on the
development host it went 13 MB to 459 MB past the stop line and always stopped above
the floor: at least 615 MB of margin was left. At the fastest rate the margin is 1.8
seconds of writing, and the longest stop was about one second. A 512 MiB margin would
have left 78 MB in the worst run. A series in FROM spills to a temp file and stops at
temp_file_limit first, so this rate needs a streaming series.

This stops being right if a faster disk or CPU lets an archive write the margin
within about a second, the longest stop measured, if a restore needs owner powers, if the group receives grant
options, or if Postgres changes these inheritance rules. Reassess isolation before
enabling those privileges.

**A sandbox target() refuses at startup leaves the worker up and unhealthy, and it
retries. Other residue waits for the next locked cleanup.** target() covers a moved
role boundary, a setting and a sandbox that is down. Without this catch, each of those
is a restart loop with no run row. It retries, so a sandbox that comes up later needs
no manual restart. Every pass first calls the admin terminate(), before target(),
because a killed worker's archive keeps writing to the disk live Postgres shares, and
target() refuses as soon as that archive has moved its role. Before this, an archive
with that ALTER ROLE ended 2.27 GiB below the floor after a SIGKILL, with the worker
never ready. Startup does not run the residue census: a worker killed midway
leaves restored tables, and refusing them would turn every interrupted restore into
an operator reset. The next locked cleanup drops those tables and refuses what it
cannot drop, in a failed run that decrypts nothing. This stops being right if a run
can start without that cleanup.

**Refuse what a non-owner can leave behind when no honest restore makes it; name
the rest.** A GRANT the login has no right to make still rewrites its row. That
turns a NULL proacl, typacl or lanacl into its explicit default, which carries one
bit per object from one restore to the next: 3,465 functions, 631 types and two
languages on Postgres 18.6. Each pg_temp_N name carries one bit per backend slot.
Stock holds neither and no honest restore makes either, so cleanup refuses both.
Catalog statistics, row versions, query text, counters, WAL and server log lines
cannot be refused: an honest restore changes them too, or no baseline exists to
compare them with. `docs/security/threat_model.md` names what each can hold. The
login can read catalog statistics, row versions and counters, so a forged archive
can pass a message to a later one, whose author already holds the recipient. None
of those three can hold a restored row. Query text, WAL and log lines reach only
the Postgres administrator or a person with host access. This stops being right if
anything else comes to read those places, or if a restored row can reach a catalog
column.

The table CHECK dependency on ops_job_args_valid is satisfied by a literal copy of the reviewed core predicate,
never by a function body from an archive. This tests data recovery with no restored
grants. The security test also performs a full restore on a fresh throwaway server,
compares every app grant and runs real queries as each app role.
Jobs controls the archive and sidecar, so a clean forged restore can still report
restore_verified. The evidence is only as trustworthy as jobs. A separate queue
role remains follow-up work because restore currently holds a full jobs_rw login.
The sandbox has its own volume on the host filesystem. The sampled free-space
floor protects that shared disk; the disk alert remains a separate control.
Issue 39 owns the jobs uid and backup ownership change. Issue 30 owns sops
provider-key filtering.

The real worker restored a 1,225,176,996-byte encrypted archive made by pg_dump
and age from two GiB of synthetic rows. At a 512 MiB probe limit its maximum
sampled non-file memory was 72,040,448 bytes (68.7 MiB). The 320 MiB limit allows
twice that measurement, the full 32 MiB tmpfs and more than 64 MiB for reclaimable
cache. A second restore at 320 MiB passed. Its cgroup peak was 335,548,416 bytes,
including page cache, with maximum sampled page cache of 289,062,912 bytes and
maximum non-file memory of 70,967,296 bytes. Cache and non-file maxima occurred
at different samples. The kernel reclaimed cache while restoring the full archive.
The 2 GiB maximum encrypted archive was not measured; this 1.14 GiB archive
peaked at 335,548,416 bytes, including page cache, at the 320 MiB limit.
The fixture producer first exited 137 at 384 MiB. Repeating with the jobs allowance
of 2,560 MiB passed before either worker measurement. No other heavy verification
from this task ran alongside that repeat.
All compose memory caps total 7,968 MiB, including the 384 MiB sandbox and one-shot
serve_init, leaving 224 MiB of an 8 GiB VM for its OS and proxy.
This stops being sufficient when restored schema, archive size or core imports
need more memory; remeasure on the pinned tools before increasing the limit.
A lost build lock refuses cleanup; the next locked restore cleans before use.

TOC listing can finish before age reaches the final authentication tag. The
pipeline keeps a reader open and drains the remaining archive after pg_restore
exits. A minimal isolated Python producer bounds the actual ciphertext feed at
2 GiB and checks its hash, even if jobs changes the file after validation.
The test includes an archive larger than the pipe buffer and proves that dropping
the drain fails a valid restore.

## Capture every served DuckDB mart and seal only selected Postgres marts at publish

Publish on Postgres selects only eligible marts a configured sync reads. It seals
runs with selected eligible marts and grants `warehouse_export_reader` SELECT only
on those marts and their publication marker. A run with no selected eligible marts
stays unsealed, owned by `warehouse`, and the reader refuses it with
`export_not_captured` and a suggestion to build and publish a new run.

DuckDB publish copies every served mart to a supervisor-owned inode. A later
project step cannot rewrite or chmod served data, with or without syncs.
The capability-free store owner helper cannot transfer files to another uid,
and the worker has no CHOWN capability. Copying avoids adding that capability
and detaches any builder descriptor or mapping of the original file.
Only configured sync inputs receive recorded fingerprints and sync read grants.
Other served copies are not hashed. Size, free-space, live-builder and owner
refusals apply without syncs too, because later steps must not change served data.
Rollback refuses unsafe legacy targets with `export_unsealed_generation` instead
of sealing them: copying at rollback would capture bytes changed since publication.
Old generations remain on disk until pruned; recovery is a new build and publish.
On both warehouses, a sync added later must wait for a new publish.

The copy runs in a child process, since a blocked read or fsync cannot be interrupted
from inside one. The supervisor kills it after 300 seconds without progress. A fixed
deadline failed healthy publishes on slow disks, and a per file cap refused large marts
even with no sync. A total limit, 512 GiB by default and set through
`warehouse.settings.export_max_bytes`, and a free space check replace both.
Publish needs the served marts' total logical size plus 1 GiB free.

Publish measurement is deferred while the machine is shared. For the heavy
track on a quiet machine, run these commands in separately prepared worktrees
at pre-copy revision `d501018e` and the current tip. Compare publish's cumulative
seconds on the same sample build; this is an observation, never a test bound.

```bash
uv run python -m cProfile -o .metrics_book/state/publish.prof templates/ecommerce/semantic/scripts/dev_anfra.py build --state .metrics_book/state/dev/publish-sample
uv run python -c 'import pstats; pstats.Stats(".metrics_book/state/publish.prof").sort_stats("cumulative").print_stats("duckdb.py.*publish")'
```

Before the copies land the generation folder becomes 2750 and stays there, and the
marts root is sticky. Publish refuses while a uid 1000 process is alive, because the
copy only proves what the builder file held at capture.

Stops being right when the marts store can snapshot a generation without copying it,
or when a sync reads anything other than a published Parquet file.

## Seal and prune with a publisher login of their own

Postgres publish and prune call `publication_control.freeze` and `prune` as
`warehouse_publisher`, the only login with EXECUTE on them. Project dlt and dbt
steps log in as `warehouse`, which can no longer call either. The publisher is
a member of no role and owns nothing. Its session reads catalogs and calls the
two functions by qualified name, with `search_path`, timeouts and read-write
mode pinned in its startup options. The project login still serves: it owns
`marts` and `serving.served_run`, so publish seals in the publisher's session
first and then serves in its own. Moving serving to the publisher would have
meant re-owning what every existing project already holds.

Freeze and prune serialize on a lock of `publication_control.generation`, which
no other role may lock. The advisory key `metrics_book.serving` remains only
for serving, where a step can already block what it owns.

`warehouse` stays the owner of the `warehouse` database. It keeps database
owner rights: database defaults, connection limit, revoking CONNECT, VACUUM and
ANALYZE on sealed tables, statistics restore and trusted extensions. Each costs
availability or plans while the seal refuses all user code on sealed tables.

Stops being right when the seal admits any user code on a sealed table, when a
sync must not be delayed by a step, or when a setting a database owner can
change reaches a sealed value. Then make a non-login role the database owner
and give `warehouse` CONNECT, CREATE and TEMPORARY; that needs an `mb upgrade`
step for existing volumes.

## App feeds are read beside the builds

An app that hangs must not hold up a build, and the build worker runs one request at a
time. So a project whose apps declare a feed gets one more process, `mbr feeds-worker`. It
takes the `feeds` requests and holds a lock of its own while it reads. The build lock is
taken for each app's load, once its rows are on disk. A step of a feeds run still
refuses to start without the build lock, so the run machinery's guarantees are unchanged.
A run waits up to an hour for the build lock and reads the same rows again next time if
it never got it.

A child fetches each feed's pages, as uid 1006, and holds that app's token alone. The worker
is uid 1001, which can read the secrets provider's key, so it must not be what speaks TLS,
HTTP and gzip with an app nobody here wrote. A child of uid 1000 would make the build lane
read as busy for as long as an app hangs, and no build starts in a busy lane. Uid 1003 or
1005 would let one lane's cleanup kill the other's work. The worker checks the form of every
answer, then parses the JSON and checks the values itself: the rows, the budget, the pause
and the locks stay in one place. One child a feed costs the start of an interpreter, and means
no app's token is ever beside another's. It gives up starting processes before it hears of the
app (`feed_confine.py`), so ending one process ends all of it, and a child that was taken over
cannot fork faster than the cleanup counts. The handler's filter would not do: this child needs
sockets, files and a thread for the name lookup. There is no way to fetch without the child, on a
developer's machine either: a second path would be the one that is not tested in the image.

Where a feed goes on from lands in dlt's state with the rows, in one load. Reading it back
needs the warehouse, and on duckdb therefore the build lock, before the first request. So
the worker keeps a note of it beside the scratch folders and the load child compares the
two before it merges. It is not in `run_step`: an app's `after` is the app's own text, and
runs are read by people and agents. A lost or older note costs one read of the whole table.

Stops being right when the build worker runs jobs side by side, or when an app's feeds need
to load more often than the hour. The split between child and worker stops being right when
a feed's body needs a parser with a worse record than `json`: then the parsing moves into
the child too, and the worker takes checked rows.

## Keep warehouse egress in an optional overlay

The closed canal-query binary needs warehouse HTTP access, so the stack gates
it through a CONNECT proxy. Only warehouse traits select the overlay. The base
compose bytes, network membership and memory caps remain unchanged on DuckDB
and Postgres. Development adds .160/28 and .176/28 only when the overlay is used.
Production reads COMPOSE_FILE=compose.yml:compose.warehouse_gateway.yml from
mb build. Profiles cannot select this path reliably alongside monitoring.

Keep Python for its 443-only rule, no image build step,
allowlist reread on every connection and refusals in our format. The reviewer
ran 33 mutations. The cached allowlist and idle timeout now have direct tests.
The pinned Python slim image mounts one read-only script and only the gateway
subdirectory of anfra_config. Directory subpath mounting sees atomic replacements
and hides sibling files. serve_init must complete before that subpath is mounted.
Anfra and the gateway share no network. A pinned socat relay joins two internal
networks and forwards bytes to the fixed gateway address. It has no egress,
warehouse or data network, no credential and no mounts. Its max-children=32 is
above the gateway's 16 tunnels. Direct clients get coded refusals; through
canal-query an agent reads only "...: Forbidden" (422 query_failed).
Both services have a 64-PID limit. The replacement socat 1.8.1.3 manifest ran
32 relay children under hardening: 7.51 MiB peak on native arm64 and 28.83 MiB
on emulated amd64, below the 64 MiB cap. Caps are not reservations.
The relay test counts the relay's 33 processes and its tasks with the 32
children held. qemu-user runs one more task in every emulated process, so the
arm64 case on an amd64 host gets 33 tasks on top of the 64 and asserts two
tasks per process. The 64-task budget itself is measured on each host's own
architecture: amd64 on the VM, arm64 on a Mac.
Across repeated runs of 16 tunnels blocked both ways, peaks reached
16.22 MiB on native arm64 and 30.63 MiB on emulated amd64.
The memory cap, like the task budget, is asserted on each host's own
architecture. qemu-user translates every relay process inside the relay's
cgroup, so an emulated peak is the emulator's too: arm64 on the amd64 VM
reached 69,271,552 bytes on 3 December 2026. The emulated case records its
peak and still proves every transport boundary.
Two routes remain, each needing a bug reachable by bytes: the relay's forwarding,
from the gateway or any listed host; and canal-query's proxy, HTTP or TLS client,
from a compromised gateway. Both forwarding paths copy bytes unchanged.
The gateway alone cannot connect to anfra, on any kernel.

Remove Landlock. The reviewer reached both listeners with MSG_FASTOPEN from a
confined process on kernel 7.0.12. The
[upstream fix](https://github.com/torvalds/linux/commit/33cb713db0161b54f04fe830e062c9e102c29a04)
was absent. [MPTCP is outside its TCP rules by design](https://github.com/torvalds/linux/commit/854277e2cc8c75dc3c216c82e72523258fcf65b9).
There is no minimum kernel or Landlock ABI requirement now.

Keep anfra's base listener and API URL. With --addr, real runs returned
400 Unknown host for both anfra:7878 and anfra_query:7878. The
[pinned v0.13.3 Host guard](https://github.com/holistics/anfra/blob/v0.13.3/cmd/anfra/serve.go#L423)
compares the request with the resolved listener IP, not the bind hostname.
Serve help and the config reference expose no allowed-hosts setting.
The relay isolates both anfra listeners without changing API behavior.
If anfra gains an allowed-hosts setting, reconsider --addr as a second guard.

The Smokescreen v0.1.0 trial used the September 21 release, verified against
SHA256SUMS, on its pinned distroless base. GHCR returned 403, so adopting it would
require building and pinning an image and designing ACL reload. Without TLS its
default ACL enforced the host list. With mixed DNS it dialled only the public
192.0.0.9:443; a private-only answer got 407. Refusing the whole mixed answer was
our stricter trial criterion, not a demonstrated private-address bypass.
Its config has address rules with optional ports but no global port rule.
Plain HTTP and port 80 passed. It held all 16 slots at least 46 seconds after
clients left. Sixteen tunnels blocked both ways used 32.38 MiB. After 256 silent
sockets it recovered in 0.013 seconds, against Python's 9.03 seconds in the
reviewer's run. It delivered 7 to 8 times Python's throughput even with Python's
128 KiB socket buffers. These are reasons to look again if Python's speed bites.
OCSP on port 80 remains unproven with our 443-only proxy.

Python keeps 8 KiB application buffers and uses 128 KiB socket buffers.
A 256 MiB stand-in transfer took 29.348 seconds (8.723 MiB/s) with 20 ms
netem delay. The client's smoothed TCP RTT was 37.981 ms. Sixteen tunnels
blocked both ways peaked at 36.24 MiB under the 64 MiB cap without OOM.
After 256 silent sockets a valid request passed in 10.035 seconds.
A cloud stack's total memory use has not been measured.
With the gateway down, the relay accepts and closes and the driver retries.
The reviewer saw no server answer within 45 seconds. The API has a 30-second
anfra deadline; its error does not name the gateway. The real project API,
using the pinned engine with a throwaway source fixture and the gateway stopped,
returned HTTP 502 engine_unavailable after 30.02 seconds: "The query engine did
not answer. Retry in a few seconds." This bounds the response,
not the warehouse work. Fourteen aborted queries kept dialling for about 18 minutes.
Thirty aborted queries raised anfra from 372 to 470 MiB. When the gateway returned,
ten attempts reached it within 30 seconds, so abandoned queries could run and bill.
These retry and memory measurements are from the security recheck, using stand-ins.
Anfra status remains healthy during this outage. The relay healthcheck now uses
socat to dial the gateway directly with a two-second connect timeout; it fails
when the gateway is unreachable, without adding a tool. Alerting and an upstream
retry-cancellation report remain separate work.
All caps with the relay and gateway total 8,096 MiB, including the one-shot serve_init
(512 MiB, exits at start) and optional monitoring (352 MiB).
After serve_init exits, 608 MiB of an 8 GiB VM remains with monitoring,
or 960 MiB without it, before Traefik's measured 216.7 MiB and Dokploy's own
services. Caps are not reservations.

Production must include both files explicitly when a platform supplies -f,
which takes precedence over COMPOSE_FILE. mb build returns compose_file separately
from its four images in JSON. DuckDB and Postgres need neither optional file.
End this design when anfra supplies an enforcing egress policy and can isolate
both listeners without a shared network. Reconsider the proxy when an off-the-shelf
option supplies the required port confinement, reload, health probe and acceptable
recovery behavior.
