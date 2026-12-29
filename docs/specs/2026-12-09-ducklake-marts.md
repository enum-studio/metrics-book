# DuckLake marts on the duckdb warehouse, 9 December 2026

Status: approved by Martin on 9 December 2026, and built by tasks A, B and C
of the Plan below. Martin asked for it the same day ("let's start on the
ducklake spec then"). D1 to D17 are the spec writer's recommendations, which
he took. Evidence: `docs/decisions/ducklake.md` and
`docs/decisions/evidence/ducklake/`.

## The goal

On the `duckdb` warehouse a mart can be incremental. A daily refresh of a large
fact rewrites the days that changed, not the whole fact, and publish copies
only the files that are new. Everything a reader sees stays as it is: anfra,
its image, its data source, the serving file of views and the manifest swap.

Today a mart on `duckdb` is `external` Parquet, written in full by every run.
Publish then copies every served mart into a sealed generation. A large
project, say with a daily stock snapshot of 5 TiB and one hour for its daily
run, can do neither in time. The copy alone is over `export_max_bytes`
(512 GiB).

Out of scope: the hybrid warehouse (dbt on BigQuery or Snowflake, dlt copying
marts into DuckLake), object storage, and the `postgres`, `bigquery` and
`snowflake` warehouses. D10 keeps the door open for the hybrid.

## What exists

`stack/runner/src/metrics_book_runner/warehouses/duckdb.py`, about 3,080 lines:

- dlt and dbt build raw, staging and intermediate models as tables in
  `build.duckdb` on the `build` volume. `dbt_target` sets `external_root` from
  `MB_RUN_MARTS_DIR`, which `dbt_environment` points at `MARTS_URI/<run_id>/`.
  Each mart is one `<mart>.parquet` there, written by a step at uid 1000.
- `publish` runs under `serving_lock`. `_publication_files` and
  `run_publish_copy` copy each mart into a supervisor-owned inode, in a child,
  under `export_max_bytes`. `_seal_generation` sets the folder to `0o2750`.
  `.marts.json` and `.publication.json` record the marts and the sync
  fingerprints. `grant_published_input_access` gives uid 1003 read ACLs for
  exported marts. `_replace_serving` writes `anfra_config/serve-<run>.duckdb`
  with views `read_parquet(<file>, schema = <map by column name>)`. `_switch`
  replaces `data_sources.yml` and `served.json`.
- `carry_marts` copies every mart dbt skipped from the served generation into
  the new run's folder, so partial builds serve whole.
- `prune_published` keeps `KEPT_RUNS` (3) generations plus the newest
  non-empty one. It removes older ones after `READER_GRACE_SECONDS` (300) and
  never one under a sync read lease.
- `rollback` serves the previous kept generation after
  `_require_sealed_generation`. History after it is dropped.
- Incremental models already work in `build.duckdb`. `docs/standards/modeling.md`
  forbids incremental marts on `duckdb` only because of `external`.

## Decisions

### D1. Only marts move to DuckLake

Raw, staging and intermediate stay in `build.duckdb`. A model in a `marts/`
folder is built in an attached DuckLake whose schema is `marts`. A mart that
reads another mart reads it in the lake, with DuckLake's file pruning.

dlt does not change. Its destination, its `jsonl` files, its one load worker
and its working folder stay as `docs/decisions/runner.md`, "dlt in
production", decided on 8 December 2026:
- `DLT_DATA_DIR` and `TMPDIR` go in one folder per package under
  `LOAD_SCRATCH_URI`, on the build volume's disk, never the `/tmp` tmpfs;
- the folder is deleted when the package ends;
- `LOAD_SCRATCH_CEILING_BYTES` (8 GiB) and `LOAD_DISK_FLOOR_BYTES` (2 GiB)
  stop a load that outgrows them.

That decision ends "when the build moves to DuckLake". Only the marts move, so
it still holds, and task C rewrites that sentence. What does change for a
large load is the disk it shares (D14).

Raw in DuckLake is not in scope. dlt's `duckdb` destination writes a DuckLake
when given a `ducklake:` connection, which the probe proved. But raw in
`build.duckdb` is not what makes a large project's run too slow. Raw moves
with the hybrid spec, whose dlt writes the lake anyway, or earlier if a raw
table's size or load time is the measured cost: one file that never shrinks
after deletes, one writer, no file pruning.

### D2. The catalog is a DuckDB file on the build volume

The lake is `lake.ducklake` beside `build.duckdb`, with its data path `lake/`
beside it, both on the `build` volume, which only `jobs` mounts. Not Postgres:
- the build lane is already one writer at a time (its advisory lock), which is
  what a DuckDB-file catalog allows;
- with D4 nothing outside the build lane reads the lake's catalog;
- a file catalog can be copied whole, and a copy taken with no writer open
  serves the snapshot it was taken at (probe P5). D3 depends on that;
- it adds no database, role or secret.

Stops being right when two processes must write the lake at once, such as a
hybrid writer running beside a dbt build. Then the catalog moves to Postgres,
and D3 needs another way to restore.

### D3. Every build starts from the served generation's catalog

Each sealed generation keeps a copy of the catalog as of the snapshot it
serves (D5). A build's first step, `lake_prepare`, replaces `lake.ducklake`
with the served generation's copy. With nothing served, it starts from an
empty catalog. So:
- a failed or unpublished build leaves nothing behind for the next build to
  increment on;
- after `mb ops rollback`, the next build increments on what is served;
- a step that edits the catalog between runs changes nothing that is served
  or built on later.

The supervisor reads the sealed copy and sends its bytes over a pipe to the
step child, which writes `lake.ducklake`. The step never reads the sealed
folder. Before it writes, `lake_prepare` removes `lake.ducklake.wal` and
refuses a link, a FIFO or anything but a regular file at either name, so a
planted write-ahead log cannot replay onto the restored catalog. Data files of
abandoned builds become orphans, and `lake_prepare` deletes them
(`ducklake_delete_orphaned_files`).

### D4. Publish serves sealed copies through today's views file

1. `dbt build` passes.
2. Step `lake_maintain`, at uid 1000:
   - `ducklake_flush_inlined_data`;
   - `ducklake_rewrite_data_files` with `rewrite_delete_threshold` 0;
   - `ducklake_merge_adjacent_files` on small files only (`max_file_size`), so
     it never rewrites a large file that is already sealed;
   - close. Closing checkpoints the catalog file. No `CHECKPOINT` runs on the
     lake: with `auto_compact` on it would merge every adjacent file under
     `target_file_size`, sealed ones included (combined review, 9 December
     2026).

   After it, no mart has a delete file or an inlined row.
3. `publish`, at uid 1001 under `serving_lock`. The catalog is input a step
   wrote, so nothing in publish trusts it, and no process of uid 1001 opens it
   with DuckDB (B5: no native parser at the worker for step-written files).
   1. **Read the catalog.** The supervisor opens each component of
      `LAKE_URI`'s path below its mount with `O_NOFOLLOW|O_DIRECTORY`, pins
      the last one with `O_PATH`, and checks its owner. It opens
      `lake.ducklake` beneath that pinned folder with `O_NOFOLLOW|O_NONBLOCK`.
      It must be a regular file, owned by uid 1000, with `st_nlink` 1 and no
      larger than `LAKE_CATALOG_MAX_BYTES` (default 1 GiB, an operator
      setting, D14). A `.wal`, a link or a FIFO at either name is refused. The bytes
      are copied into a supervisor inode in staging.
   2. **Parse at uid 1000.** A native child of uid 1000 gets the bytes over a
      pipe into a private file in a uid 1000 folder on the build volume, under
      the disk floor (D14), never the `/tmp` tmpfs, and deletes it when done.
      It opens the file with plain DuckDB: the extension
      is not loaded, and external access is off. It reads the raw `ducklake_*`
      rows at the latest snapshot and returns them as data, paged under the
      native reply cap (`native_transport`). It refuses a file that is not plain
      tables, and decides nothing else:
      - the metadata `version` and `data_path`;
      - per table: its schema's and its own `path` and `path_is_relative`,
        and whether it is a view;
      - per data file: path, `path_is_relative`, size, `mapping_id` and
        `encryption_key`;
      - delete files of every format, inlined data and inlined deletes;
      - columns: field id, name, type, initial default and parent.
   3. **Validate in the supervisor.** Every field is checked against an
      allowlist; anything else is refused with `publish.lake_refused`, which
      names the table, the field and the value:
      - the mart tables are exactly the manifest's marts, and none is a
        DuckLake view;
      - `version` is the pinned one and `data_path` the configured one;
      - `path_is_relative` is true for schemas, tables and files; each path
        segment is `[a-z0-9_]+`, a partition segment `key=value` without `/`,
        `..` or NUL, and the file name is `ducklake-<uuid>.parquet`;
      - no delete file in any format, deletion vectors included; no inlined
        row or inlined delete; `mapping_id` and `encryption_key` are null;
      - field ids are unique int32; names match `ddl.IDENTIFIER`; a column
        with a parent is only a list's one element, so a list of an allowed
        scalar type maps to `T[]` as today's `PARQUET_TYPES` serves, and a
        struct, a map or a list of lists is refused; each type maps through a supervisor
        table from DuckLake type names to canonical DuckDB types; each default
        is cast in the supervisor with a bound `CAST(? AS <mapped type>)`.
   4. **Copy or link.** The copy child walks from a lake data-root descriptor
      the supervisor opened beneath the folder pinned in 3.1, opening each folder `O_NOFOLLOW|O_DIRECTORY` on
      the same `st_dev`, and the file `O_NOFOLLOW|O_NONBLOCK`. The file must
      be regular, owned by uid 1000, with `st_nlink` 1 and the size the
      catalog records. If a kept generation's `.publication.json` already
      names that lake path with that size, and its record is a link source,
      publish hardlinks that sealed inode. DuckLake never changes a file in
      place, so the same path and size are the same file; a step that
      rewrote it in the lake changes nothing served. A link source is a
      record with no digest and an inode with no extended ACL, so an export
      copy is never linked from (D11). Otherwise publish copies the file
      through `run_publish_copy`. A mart a sync reads is copied for every
      generation, as today.
   5. **Seal and serve.** Each `<mart>/` folder is made in private staging
      and set to 2750 with `fchmod` before any file lands in it. Publish
      writes `.lake.ducklake`, `.marts.json` and `.publication.json`, which
      records each mart's validated schema, seals the generation, installs
      it by rename, writes `serve-<run>.duckdb` with each schema map bound
      as a `duckdb.Value`, never interpolated, and switches, as today.

   Rollback, republish and `read_published` rebuild views and reads from the
   validated schema in `.publication.json`. They never parse `.lake.ducklake`
   again; only `lake_prepare` uses it (D3, D15).

The serving file's views become `read_parquet([<generation files>], schema =
map {<field id>: {name, type, default_value}})`. Field ids make renamed
columns, widened types and columns added after older files read as DuckLake
reads them. The explicit schema keeps the `year=`/`month=` folder names from
adding columns. A mart with no files becomes a typed empty view. The probe
proved each of these against DuckLake at the same snapshot, and through the
unchanged anfra 0.25.0 image.

### D5. A generation folder

```
MARTS_URI/<run_id>/            2750, the supervisor's
  .lake.ducklake               the catalog at the served snapshot
  .marts.json                  as today
  .publication.json            as today, plus a "files" list per mart:
                               lake path, generation file, size; the digest
                               only for marts a sync reads, as today
  .empty.parquet               since 15 December 2026: no rows, 0640, so a
                               mart of one file is read on every thread
  .tables.json                 since 15 December 2026: the size and SHA-256 of
                               tables written after the publish, 0644
  <mart>/                      2750, the supervisor's, sealed before any
                               file lands in it
  <mart>/<n>.parquet           sealed inodes, 0640, uid 1001; unchanged files
                               are hardlinks shared with older generations
  .serve/serve.duckdb          since 14 December 2026: the marts as DuckDB
                               tables, 0640, uid 1001, its size and SHA-256 in
                               the record (docs/decisions/serve_storage.md)
```

Rollback and `_require_sealed_generation` check the owner and mode of every
folder, not only the top one. Steps no longer write the marts volume, so its
root loses group write (3770 before this change, 2750 in `store_permissions.py`
since) and keeps group
read and traverse. The root's ACL group entry and mask lose write too, and
bootstrap converges existing volumes to that ACL: no process of group 1000 can make a link there, whatever
`fs.protected_hardlinks` says.

`<n>` is the file's index in the mart's sorted lake paths, so the serving file
names no lake path. This is the only layout. No code reads today's
`<mart>.parquet` layout after the upgrade (D13).

### D6. Retention follows the generations

`prune_published` keeps the same generations, the same grace and the same
leases. It removes a folder by unlinking it, so an inode that a kept
generation also links stays. The supervisor passes the kept generations'
snapshot ids to `lake_prepare`, which then runs:
- `ducklake_expire_snapshots(versions => [...])` for every snapshot that no
  kept generation serves;
- `ducklake_cleanup_old_files`;
- `ducklake_delete_orphaned_files`.

It never uses `older_than`, which deletes files that a kept catalog still
names (probe, Check 1). History is linear, because rollback drops what comes
after the target. So every kept generation's snapshot is in the restored
catalog's history.

### D7. Rollback is today's, plus D3

`rollback` switches serving as today. The next build then starts from the
rolled-back generation's catalog (D3). Rolling forward is not offered, as
today. A generation with no `.lake.ducklake` is not a rollback target: rollback
refuses it with `rollback_before_upgrade`, so no code serves the old layout.

### D8. The next project format

The no-model-alias change (branch `claude/no-model-alias`) also takes the
project format to 3 and lands first. This change then takes format 4, with
its migration chained after that one (`from_format=3`), and both may ship in
the same minor release. Below, "format 4" assumes that order; whichever
lands second takes the next number.


- `marts.yml`'s `materialized: "{{ 'external' if target.type == 'duckdb' else
  'table' }}"` becomes `materialized: table`. A mart may be `incremental`.
- The shipped `generate_schema_name.sql` asset gains
  `generate_database_name`, which puts a `marts/` model in the lake on
  `duckdb` (`duckdb__marts_database_name`) and changes nothing elsewhere.
  Projects never name the lake.
- `mb upgrade` migration `from_format=3` rewrites that exact expression and
  replaces the asset. It lists any mart whose materialization it does not
  recognise rather than guessing. The release is the next minor one (rule 16). The upgrade note
  says the first run after it rebuilds every mart, and that no rollback reaches
  a run published before it (D13).
- `docs/standards/modeling.md`, Incremental or full: a mart on `duckdb` may be
  incremental under the same rule as any model. A large fact is
  `delete+insert` on its date with a look-back, `partitioned_by` the day or
  month of the date and `sorted_by` the date (dbt-duckdb 1.11 supports both on
  DuckLake). `docs/standards/performance.md` rule 8 changes to match.

### D9. The extension

The jobs image bakes the `ducklake` extension for the pinned DuckDB at build,
amd64 and arm64, pinned by digest, into the extension directory, with
autoinstall and autoload off in the runner. The extension folder is a
root-owned, read-only path in the image. `allow_unsigned_extensions` and
`allow_community_extensions` are off, and `lock_configuration` is set once the
extension is loaded. The anfra image does not change.
Locally, `mb` lets DuckDB install the signed extension for its pinned version
on first need: one fetch per machine and DuckDB version, from DuckDB's own
extension host, outside the stack. A signature does not pin a build, so `mb`
then checks the installed file's digest against the jobs image's pin and
refuses a mismatch. Tests do not fetch: `stack/testkit` gets
the extension once into its cache, checks its digest against the one the jobs
image pins, and points `extension_directory` there, so a test run and
`mb check` work offline, as they do with the anfra image pins. `mb check`
refuses a jobs image without it.

### D10. Publish takes a snapshot, not a dbt run

`publish`, D4's steps 3.1 to 3.4, and D6 read only the catalog file and the
files its latest snapshot names. They do not ask which tool wrote the lake or
how. The interface between the build half and the publish half is "a closed
`lake.ducklake` whose latest snapshot is to be served". A later hybrid replaces
step 1 with dlt copying cloud marts into the lake, and reuses the rest.

### D11. Sync inputs keep today's guarantees

Marts a sync reads are copied into every generation, never hardlinked. So
`grant_published_input_access`, its ACLs and its revocation stay per inode and
per generation, as today. `read_published` and the fingerprints read a list of
files per mart instead of one. `export_max_bytes` limits the bytes one publish
copies, not the bytes it serves. `read_published` reads with the sealed
schema from `.publication.json` (D4 3.5), so renamed columns read correctly,
and applies the per-file checks below.
A sync reads only a `table` mart, never an `incremental` one: the copy is whole
on every publish, so a synced mart is a small table built over the fact.

Today a sealed inode always has `st_nlink` 1. A sync-read mart's files are
copies, so they keep that check exactly. A linked file is checked instead as a
regular file, owned by uid 1001, mode 0640, in folders that are all sealed,
with `st_nlink` no greater than the number of generation folders under
`MARTS_URI`, kept, leased or in grace, whose `.publication.json` names its
lake path. An export copy is never a link
source, so a later generation cannot share an inode that carries a sync's ACL.

### D12. `carry_marts` goes

The lake keeps the marts dbt did not build, so a partial build's generation
hardlinks their files. `carry_marts` and its build-file views go, and so do
its functional tests. Its security test does not: `partial_build_security_test.py`
is ported, so a partial build on the lake still refuses a planted link, FIFO
or foreign file (rule 13). `PARTIAL_BUILD_MART_UNSERVED` stays for a mart
missing from the lake.

### D13. A clean break: the external path goes entirely

Breaking changes are welcome while Martin is the only user (9 December 2026).
So the upgrade carries no code for the old path, and the old path is deleted,
not kept beside the new one.

What happens to a deployment: until its first DuckLake publish, the old
generation keeps serving. anfra reads its views file, and no code is needed
for that. The first DuckLake publish adds itself to `served.json` like any
publish, so the old generations stay in the history until three newer runs
push them out, and `prune_published` removes their folders after that, as it
removes any unkept folder. Until then rollback names the newest old generation
and refuses it with `rollback_before_upgrade`, whose suggestion is to build and
publish a new run, and serving stays where it is (D7). After a second DuckLake
publish, rollback reaches the first. `stack/e2e/test_format_4_upgrade.py`
proves the refusal and the rollback after it. (Corrected 11 December 2026: this
paragraph first said the first publish writes `served.json` with itself alone.)

Deleted, with their tests:

- `warehouses/duckdb.py`:
  - `external_root`, `MB_RUN_MARTS_DIR` and the per-run marts folder that
    `dbt_environment` and `dbt_catalog_environment` create;
  - `carry_marts`;
  - the one-file-per-mart reads in `_missing_marts`, `_sync_run`,
    `_published_marts`, `_require_sealed_generation` and `_replace_serving`;
  - the name-keyed `mb_parquet_schema` macro;
  - the `materialized="external"` filters on manifest marts.
- The `carry_marts` protocol method in `warehouses/__init__.py`, its no-op in
  `warehouses/pruning.py`, and its call in `jobs/transform.py`.
- `external_root` and `MB_RUN_MARTS_DIR` in `apps/cli/src/metrics_book/dbt_profile.py`,
  `dbt_rules/harness.py`, `dbt_rules/modes.py`, `model_domains_catalog.py`,
  `commands/marts.py`, `secrets/manifest.py`, the shipped `jobs.Dockerfile`
  and `stack/project/jobs.Dockerfile`.
- `duckdb__marts_schema_name`'s note about Parquet in the shipped
  `generate_schema_name.sql`, and its copy in `examples/ecommerce`.
- The `'external' if target.type == 'duckdb'` expression in every `marts.yml`:
  templates, the example, `stack/testkit` and `stack/e2e` fixtures, and
  `stack/runner/tests/jobs/fixtures`.

Rewritten to read the lake or a generation's files instead of a folder of
`<mart>.parquet`:
- `apps/cli/src/metrics_book/marts/` (`mb marts build`, `layout`, `compare`);
- `template_semantics/check.py`;
- the agent-eval grader (`apps/cli/tests/agent_evals/grader_support.py`);
- `templates/ecommerce/semantic/scripts/dev_anfra.py`;
- the test helpers that build Parquet marts: `stack/runner/tests/jobs/jobs_support.py`,
  `apps/api/test/cli/ops_jobs_fixture.py`, `stack/e2e/reverse_etl_support.py`
  and `stack/e2e/test_end_to_end.py`.

Docs that describe marts as Parquet per run:
- `docs/standards/modeling.md`, `performance.md`, `sql.md`, `pipelines.md`,
  and their shipped copies in `apps/cli/src/metrics_book/assets/standards/`;
- `docs/operations/serving-state.md`;
- the open-data-stack spec's Data path;
- `apps/docs`: `how-it-works`, `how-it-grows`, `why-these-tools`,
  `deploy/railway`, `reference/cli/commands` and `reference/warehouse-settings`
  (`export_max_bytes`);
- `stack/AGENTS.md` and `stack/runner/AGENTS.md`.

Kept, because they are not about the old path: `publish_copy.py` (it copies
new files), retirement stamps and the reader grace, served history, the
attempt states and the publication marker, `PARTIAL_BUILD_MART_UNSERVED` (a
mart missing from the lake), and the plan wall's refusal of `read_*` and
`ducklake_*` functions.

A check that the break is complete: after the change, `git grep` finds
`external_root`, `MB_RUN_MARTS_DIR`, `carry_marts` and
`'external' if target.type` nowhere outside `docs/decisions/`, this spec and
the format-3 migration that rewrites them. Task B adds that as a test in the
fast suite.

### D14. Disk: the lake gets its own location and a floor

The build volume's disk now holds `build.duckdb`, DuckDB's spill file beside
it, dlt's working folders and the lake's marts. The marts volume holds the
sealed copies. For a large project, the lake's marts are most of the build
volume. So:

- `LAKE_CATALOG_MAX_BYTES`, default 1 GiB, bounds the catalog publish reads
  (D4 3.1). It is set in compose with that default, is on the runner's
  environment allowlist (`lane_environment.py`), and a value under 1 MiB or
  over 16 GiB stops the runner with `lake.setting_out_of_range`. Past it,
  publish refuses with `publish.lake_refused` naming the size and the
  setting.
- `LAKE_URI` names the lake's folder: the catalog and its data path. It
  defaults to `file:///data/build/lake`, on the build volume. An operator who
  wants the lake on a disk of its own, so a load's scratch never competes with
  marts, mounts that disk at the lake's folder in the jobs container through a
  compose override, owned `1000:1000` with mode `2770`, and keeps `LAKE_URI`. Changing `LAKE_URI` after a
  publish is refused: the served catalog records its data path, and publish
  requires it to match. The runner refuses a
  scheme other than `file`, and a path equal to, inside or containing
  `MARTS_URI`, `ANFRA_CONFIG_URI`, `BUILD_ARTIFACTS_URI`, `LOAD_SCRATCH_URI`,
  `SYNC_STATE_URI` or the backups folder (`lake.location_refused`). The lake's folder holds
  nothing the supervisor writes. A compose test proves only `jobs` mounts the
  lake's volume, so its step-written files never reach anfra's mount.
- The floor that guards a load today also guards the `dbt build` step,
  `lake_maintain` and `lake_prepare`, as `BUILD_DISK_FLOOR_BYTES`.
  `LOAD_DISK_FLOOR_BYTES` is renamed in the same change. The floor is checked
  before each step and while it runs, on every disk the step writes: the
  build volume and `LAKE_URI`'s.
- `lake_maintain` checks, before it starts, that the free space covers the
  files it will rewrite. A rewrite holds the old and new file until the next
  `lake_prepare` cleans up.
- Disk in all: the lake's marts once, plus the sealed copies once, plus what
  each kept generation changed. Today it is up to three full generations.
  `docs/deploy/vm.md` gives the sizing rule.

### D15. A lost lake is rebuilt from the served generation

The lake is not backed up. Neither is `build.duckdb` today, but a full rebuild
recovers that, and an incremental mart's history may not be rebuildable,
because sources purge rows. The served generation holds everything the lake's
served snapshot needs: the catalog copy and a sealed copy of every file it
names. If `lake_prepare` finds the lake or any file its catalog names missing,
it copies the missing files back from the served generation, then the catalog.
The step gets these bytes over the same pipe as the catalog (D3). It asks for
a file only by its index in the served generation's `.publication.json`
list; the supervisor opens nothing by a path a step names. The cost is
a copy of what is missing, not a rebuild. Backups of the marts volume are an
operator's choice, named in `docs/operations/serving-state.md`.

### D16. Write and read settings

The warehouse module sets the lake's options when `lake_prepare` makes the
lake. A project sets two things per mart, and nothing in this table (D17).

| Option | Value | Why |
|---|---|---|
| `parquet_compression` | `zstd` | DuckLake's default is `snappy`. With `zstd`, the probe's marts were the same size as today's Parquet (52.5 MB against 52.8 MB). |
| `data_inlining_row_limit` | `0` | Small inserts write a file, which `lake_maintain` merges. Nothing waits in the catalog, and a flush is never needed. |
| `rewrite_delete_threshold` | `0` | D4: no served file has deletes. |
| `target_file_size` | DuckLake's default, 512 MiB | Few large files are what views read fastest. |
| `parquet_row_group_size` | DuckLake's default, 122,880 rows | Row groups are what a sorted file skips by. |
| `hive_file_pattern` | `true`, the default | The views' explicit schema ignores the folder names. |

Reading: a view reads every file's footer before it can skip the file, about
30 µs a file (probe, `views.py files`). DuckLake skips files from its catalog
instead. At 24 files the views were faster than DuckLake; at 1,051 they were
three to four times slower over short windows. DuckDB's Parquet metadata cache
cannot be turned on through anfra's path. So the number of files a mart has is
its read cost, and the rules keep it low:

- **Partition by the coarsest grain whose partition still reaches
  `target_file_size`.** A fact whose day is under 512 MiB is partitioned by
  month, or not at all. Day partitions are for a fact that writes a large
  file each day, where a day is also the unit a `delete+insert` look-back
  replaces whole. A delete that empties a whole file costs no rewrite.
- **`sorted_by` the column readers filter on**, usually the date, so row
  groups skip inside a file. Sorting doubled the first write of a large table
  (13.3 s against 6.9 s). Later increments sort only their own rows.
- **Full marts stay `table`.** A small mart rebuilt each run is one or a few
  files.
- **`mb marts layout`** reports each mart's file count and median file size
  beside its row groups. A perf rule (`apps/cli/src/metrics_book/checks/`)
  flags a mart over `marts.max_files` files, or with a median file under
  `marts.min_median_file_bytes` once it has more than
  `marts.small_file_count` files. These are the project's, in
  `conventions.yml`, with defaults 200, 64 MiB and 16 and bounds the check
  refuses outside (`conventions.value_out_of_range`, with the bounds in the
  suggestion). `lake_maintain`'s merge targets small files only.
- If a mart cannot stay under its file limit, because its look-back and its size
  both need day partitions over years, serving it through a frozen catalog
  (`docs/decisions/ducklake.md`) is the fallback. It is not built now.

Writing from dbt keeps today's settings: `threads` and `memory_limit` from
`dbt_profile.py`, DuckDB's spill beside `build.duckdb`. A large incremental
fact uses `delete+insert` on its date with a look-back. dbt-duckdb's
`microbatch` works on the lake, but writes one file per batch whatever the
partition: 39 daily batches made 39 files in 2 month partitions (probe,
`dbt_config.py`). Rerunning a batch replaced its file whole, with no delete
file. So a daily microbatch mart depends on `lake_maintain`'s merge to keep
its file count down, and the perf rule counts files after the merge. It also
builds only up to the wall clock, so a mart with future dates, such as a
forecast, is not a microbatch. dlt writes nothing to the lake in this spec
(D1).

What the probe proved for D2, D8 and D17 on a DuckDB-file catalog with
dbt-duckdb 1.11.0: a `generate_database_name` macro puts `marts/` models in
the lake and the rest in `build.duckdb`. `partitioned_by` and `sorted_by`
reach the lake for a `table`, a contracted `table`, a `delete+insert`
incremental and a microbatch, with row groups in order in every file.
`dbt docs generate` lists the lake's marts and their columns, so the runner's
catalog job reads them as it read Parquet. One case the probe missed: before
the first build the lake's folder does not exist and DuckLake makes none. With
nothing served and no lake, the compile attaches an empty one in its own
scratch folder. dbt-duckdb also reads `partition_by` as `partitioned_by`.

### D17. Who sets what

A setting is adjustable only where the person who adjusts it can see what it
costs, and only where no other part of the stack relies on its value. Three
owners, as for dlt (`docs/decisions/runner.md`, "dlt in production": the core
decides how dlt runs, the operator sets disk and memory, a package tunes four
settings).

**The project, per mart, in the model's dbt config.** These are dbt-duckdb's
own config keys for a DuckLake relation, so an agent sets them as it would in
any dbt project, in the model's `config()` or its YAML.

| Key | Default | What it changes | What guards it |
|---|---|---|---|
| `partitioned_by` | none | which files a mart is split into, and so its file count | the D16 perf rule on measured files; a key on a model outside `marts/` is refused (`dbt_rules.partition_outside_marts`) |
| `sorted_by` | none | the order DuckLake keeps rows in, on insert and when it merges files | the date-order rule, which reads row group order from the built files, as today |

The date-order rule accepts either `sorted_by` or today's final `order by`.
The template's fact marts move to `sorted_by`, because DuckLake keeps that
order when `lake_maintain` merges files and a final `order by` sorts only the
rows of one insert. The `order_by_date` macro stays for the other
warehouses. Today's `partition_by` in the external config goes with the
external materialization (D13); the format 4 migration rewrites it to
`partitioned_by`.

**The project, for its checks**, in `conventions.yml`: the perf rule's
`marts.max_files`, `marts.min_median_file_bytes` and `marts.small_file_count`
(D16).

**The operator, on the host** (`docs/deploy/vm.md`): `LAKE_URI`,
`BUILD_DISK_FLOOR_BYTES` and `LAKE_CATALOG_MAX_BYTES` (D14), and `MB_JOBS_MEMORY`, from which the dbt
profile's `memory_limit` and `threads` follow as today. Disk encryption is
the operator's too, at the volume. DuckLake's own `encrypted` option stays
off: the views would have to carry each file's key, and anfra would read keys.

**The core, and no one else.** Each of these is fixed because another part
relies on it.

| Option | Fixed at | What relies on it |
|---|---|---|
| `rewrite_delete_threshold` | `0` | the views: a served file has no deletes (D4) |
| `data_inlining_row_limit` | `0` | the views: no served row lives in the catalog (D4) |
| `write_deletion_vectors` | `false` | the views cannot apply deletion vectors |
| `per_thread_output` | `false` | the file count (D16) |
| `hive_file_pattern` | `true` | the views' explicit schema, tested with these folder names |
| `expire_older_than`, `delete_older_than`, `auto_compact` | unset, unset, `true` | retention follows the kept generations (D6), and `lake_maintain` alone compacts |
| `parquet_compression`, `parquet_version` | `zstd`, `1` | the disk sizing rule and the sealed copies' readers |
| `target_file_size`, `parquet_row_group_size` | DuckLake's defaults | DuckDB's guidance, files of 100 MB to 10 GB and row groups of 100,000 to 1,000,000 rows, which today's standard also leaves at the default |
| `sort_on_insert`, `skip_stats_columns` | `true`, none | `sorted_by` and DuckLake's own file pruning for marts that read marts |
| `encrypted`, `data_path`, `version`, `require_commit_message` | off, `LAKE_URI`, the pinned one, off | the views, D14, D9 |

How it holds. The first two checks are hygiene: they run as uid 1000, and a
project can get past them, with `query('...')`, SQL a macro builds, or the
catalog attached as a plain DuckDB file. They exist to give an agent a clear
refusal early. The boundary is publish, which refuses by allowlist over the
catalog's raw rows (D4 3.3), whatever ran before it.
- `dbt_rules` refuses project SQL, a hook included, that calls `set_option`,
  any `ducklake_` function, `attach` or `detach`, or sets a table option with
  `alter table ... set (` (`dbt_rules.lake_option`). The suggestion names the
  per-mart key that does what the option would, or says the option is the
  core's.
- `lake_maintain` reads `lake.options()` and refuses a global, schema or table
  value that differs from this table (`lake.option_refused`, with the option,
  its scope, the value found and the core's value). It never resets one
  silently: a value it did not set means something ran that should not have.
- Publish refuses what would make a view wrong or fail: a file registered by
  name (`mapping_id`, as `ducklake_add_data_files` does), which the views by
  field id would read as NULLs; an encryption key; a delete file of any
  format; an inlined row or delete; another catalog version; a DuckLake view
  as a mart; a struct, a map or a list of lists.

Not adjustable now, and when that stops being right: `target_file_size` and
`parquet_row_group_size` per mart, once a measured mart on the VM reads
faster with another value. They would then be per-mart dbt config with
bounds, refused outside them, like a package's four settings.

## Other reads of marts

The native sessions that open `build.duckdb` attach the lake read-only:
`read_model_previews`, `profile_model`, `orphaned_keys` and `explain_model`.
`storage` reports the lake and the generation folders. Hardlinked bytes count
once. `benchmark_size_bytes` counts the lake. `mb marts build`, `layout` and
`compare` and the dbt rules harness (`apps/cli/src/metrics_book/dbt_profile.py`,
`dbt_rules/harness.py`, `dbt_rules/modes.py`, `model_domains_catalog.py`) use a
local lake beside the dev build file.

## Security review scope

Sensitive paths: the warehouse module, publish, export readers, the jobs image
and compose. The design review of 9 December 2026 (Opus, read-only, on commit
744bf85) asked for changes; this version takes them in. The implementation
review checks:

- **B5.** Served bytes are supervisor copies or links to them. A step can
  rewrite a lake file or the catalog after its tests, and that reaches only
  later builds, never served bytes. D3 also stops it from reaching later
  builds through the catalog. Lake data files stay step-writable, as
  `build.duckdb` is today.
- **The catalog is step-written input** (D4 3.1 to 3.3): no uid 1001 process
  opens it with DuckDB; the uid 1000 parser only refuses a file that is not
  plain tables; the supervisor validates every field by allowlist; the views'
  schema map is bound, never interpolated. An injected type or default would
  otherwise be SQL anfra runs with file access, which can read anything anfra
  can, its credential tmpfs included.
- **The copy child is not a confused deputy** (D4 3.4): the pinned walk, no
  symlink, no mount crossing, owner, link count and size checked, and no
  absolute or `..` path accepted.
- **Folders and links** (D5, D11): every folder sealed before a file lands,
  the marts root without group write, the replacement for `st_nlink == 1` on
  linked files, export copies never linked from.
- **The pipe in D3 and D15**: the supervisor reads only sealed files, by index,
  and the step never reads the sealed folder; the WAL case.
- **`LAKE_URI`** (D14): its validation and the compose test.
- **B8.** The baked extension (D9): pinned, verified at image build, in a
  read-only folder, signed only, configuration locked; local `mb` checks the
  digest.
- **Rule 10.** The `anfra_config` exception stays a file of views. The marts as
  tables are run data, so they live in the generation, on the marts store.
- `docs/security/threat_model.md`, B5 and B8, is updated in the same change,
  including that injected views SQL means arbitrary file reads in anfra.

No security test is deleted, skipped or loosened (rule 13). These name the
old path (`.parquet`, `external`, `carry_marts`, `st_nlink`,
`MB_RUN_MARTS_DIR`) and each is ported to an equal or stronger proof, or the
pull request shows the match is incidental and the test unaffected:

- `stack/runner/tests/warehouses/`: `publish`, `publish_copy`,
  `served_generation`, `serving_trust`, `published_export`, `prune_views`,
  `prune_decisions`, `native_boundary` (the type allowlist now covers field
  ids and defaults), `ddl` (a view over a list of paths), `explain_model`
  (the lake attached, its folders allowed);
- `stack/runner/tests/`: `native_transport` (paged catalog replies),
  `sync_preview`, `sync_destination`, `jobs/sync_packaging`,
  `jobs/sync_startup`, `jobs/prune`, `jobs/partial_build` (D12);
- `apps/cli/tests/`: `marts/marts_sql`, `secrets/host_launch` (`LAKE_URI`),
  `checks/sync_definitions`, `dev/compose_runtime`, `dev/developer_keys`,
  `project/domain_exposure`, `check/result_cache`;
- `stack/tests/`: `compose` (the lake's volume, mounted by `jobs` alone),
  `warehouse_names`;
- `apps/api/src/semantic/`: `engine-errors` and `row-plan-masking`.

The list is `git ls-files '*_security_test.*' | xargs grep -lE` over those
names, run on 9 December 2026; the implementer reruns it before review.

## Acceptance

- After a build changes 3 days of an incremental partitioned mart, `publish`
  copies only that mart's new files and hardlinks the rest. A test reads both
  the copied and the hardlinked bytes.
- Every view equals the lake at its snapshot, row for row and column for
  column. That includes a renamed column, an added column with a default, a
  widened type and an emptied mart (the `views.py correctness` cases, as
  tests).
- A step rewriting a lake data file after `lake_maintain` does not change a
  served byte.
- A step editing `lake.ducklake` after publish has no effect after
  `lake_prepare`.
- A failed build, then a passing one: the passing one increments on the served
  snapshot, not the failed build's writes.
- Rollback, then build: the build increments on the rolled-back snapshot.
- Prune removes a generation, and every kept generation and the lake still
  read. `lake_prepare` never expires a kept snapshot.
- A sync reads a captured mart as today, from copied inodes with per-file
  fingerprints.
- The end-to-end test passes on `duckdb` and `postgres` (rule 11).
- `mb upgrade` takes the example and a format-2 fixture to format 4, through both migrations, and
  `mb check --all` passes on the result. An upgraded project's first run
  rebuilds every mart.
- The D13 grep test passes: nothing outside the migration names the old path.
- anfra's image and `stack/project/anfra.Dockerfile` are unchanged.
- A load, a `dbt build` and `lake_maintain` each stop with
  `build.disk_floor` when free space falls under `BUILD_DISK_FLOOR_BYTES`, on
  the build volume and on `LAKE_URI`'s disk.
- With the lake's folder deleted, `lake_prepare` rebuilds it from the served
  generation, and the next build increments as if nothing was lost.
- `mb marts layout` reports files per mart, and the perf rule flags a mart
  over `marts.max_files` (200 unset), and a project that sets it to 400
  passes a mart of 300 files.
- A model that calls `set_option` in a post-hook fails `mb check` with
  `dbt_rules.lake_option`. A table option set by hand in the lake stops the
  next `lake_maintain` with `lake.option_refused`, and nothing publishes.
- A fact mart with `sorted_by` and no final `order by` passes the date-order
  rule, and its row groups stay in order after `lake_maintain` merges files.
- Publish refuses, each with `publish.lake_refused` and nothing served: an
  absolute or `..` path at schema, table or file level; a symlink or a mount
  crossing in the lake's folders; a file registered by name (`mapping_id`);
  an encryption key; a delete file or deletion vector; an inlined row; a
  nested type; a type or default that is not in the supervisor's table, such
  as a type string carrying SQL.
- A mart with a list column of a scalar type reads the same through its view
  as through the lake at the same snapshot, as today's `T[]` marts do.
- uid 1000 gets EACCES on unlink, rename and create inside a served
  generation's `<mart>/` folder, and cannot create a link in the marts root,
  in the real image.
- A `lake.ducklake.wal` planted between runs does not replay: `lake_prepare`
  removes it before it writes the served catalog.
- `LAKE_URI` inside `MARTS_URI` stops the runner with `lake.location_refused`.
- An export copy in generation N is not linked from N+1; N+1 holds its own
  copy, and a sync reading N still passes.
- `lake_maintain` rewriting a 512 MiB file and a `dbt build` into the lake
  both pass in a jobs container at the default `MB_JOBS_MEMORY`, 2560 MiB.
  The probes ran with 4 GB. This is pass or fail under a cgroup cap, so it can
  run on the Mac; timings wait for the VM.
- The VM repeats `bench.py`, `scale.py`, `views.py scale` and `views.py files`
  before release.

## Plan

Two implementers in their own worktrees, one wave, reviewed together. Task A's
files are the warehouse module. No other task touches them.

| Task | Files | Depends | Verify | Budget |
|---|---|---|---|---|
| A. Lake build and publish | `warehouses/duckdb.py`, `warehouses/__init__.py` where shared, `warehouses/publish_copy.py`, `store_permissions.py`, the native child and `native_transport` paging, `jobs/` build steps for `lake_prepare` and `lake_maintain`, `jobs/transform.py`, `warehouses/pruning.py`, `stack/project/jobs.Dockerfile`, `stack/compose.yml` and `lane_environment.py` (`LAKE_URI`, `BUILD_DISK_FLOOR_BYTES`, `LAKE_CATALOG_MAX_BYTES`), `jobs/load.py` and the floor watch (D14), the D17 options check in `lake_maintain`, the `stack/e2e` and `stack/runner/tests/jobs` helpers in D13, `stack/runner/Dockerfile` (D9), tests beside them | spec approved, security design reviewed | `pytest stack/runner: warehouses`, `serving`, `publish`, `syncs`; the ported security tests; the acceptance tests above | 3 days, a 60-minute run budget per dispatch |
| B. Project format 4 and CLI | the shipped `generate_schema_name.sql`, `upgrade/format_4.py` and `migrations.py`, templates, `examples/ecommerce`, test fixtures, `commands/marts.py`, `marts/`, `dbt_profile.py`, `dbt_rules/`, `model_domains_catalog.py`, `secrets/manifest.py`, the shipped `jobs.Dockerfile`, `template_semantics/check.py`, the agent-eval grader, `dev_anfra.py`, `apps/api/test/cli/ops_jobs_fixture.py`, the D13 grep test, `mb marts layout`'s file counts and the D16 perf rule, the D17 rules and the `partition_by` rewrite in the format 4 migration, `docs/standards/modeling.md`, `performance.md`, the project `AGENTS.md` block | spec approved | `pytest apps/cli: templates`, `project`, `checks`; the upgrade test; `mb check --all` on the upgraded example | 1.5 days |
| C. Docs and threat model | this spec's status, `docs/decisions/ducklake.md`, the open-data-stack spec's Data path, `threat_model.md` B5 and B8, the remaining D13 docs (`serving-state.md`, `apps/docs` pages, `stack/AGENTS.md`, `stack/runner/AGENTS.md`) | A's design settled | review | 0.5 day, by the coordinator |

Then the end-to-end test on `duckdb` and `postgres` on the merged branch, one
general and one security review on the combined commit, one fix round owner,
and the VM proof. It ships in the next minor release with its upgrade note.

## Before implementation

1. Martin approved the spec on 9 December 2026.
2. The security design review asked for three High and five Medium changes
   on 9 December 2026: the catalog parsed at uid 1000 and validated in the
   supervisor, the pinned copy walk, sealed `<mart>/` folders, the marts root
   without group write, export copies never linked from, publish as the
   options boundary, the full list of security tests to port and `LAKE_URI`
   validation. They are in D3 to D5, D9, D11, D12, D14, D15, D17 and the
   review scope. The recheck on commit 0c7d6ca closed every finding but two
   gaps, the pinned path above the lake folder and the root's ACL with the
   link count over leased and grace generations, and three Lows: where the
   parser's file lives, the catalog cap without an owner, and list columns.
   Martin chose the cap as an operator setting, not a constant.
   This version takes all five in. Design review is done.
