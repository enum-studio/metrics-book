# DuckLake behind the duckdb warehouse

Decided on 9 December 2026: the `duckdb` warehouse builds marts in DuckLake.
Martin approved the implementation spec,
`docs/specs/2026-12-09-ducklake-marts.md`, which is what was built. The
evidence is in [evidence/ducklake/README.md](evidence/ducklake/README.md). Its numbers come from a
shared laptop and are indicative, not a VM verdict.

This record is the case that led there. The spec changes four things below,
and where they differ the spec wins:
- Only marts move. Raw, staging and intermediate stay in `build.duckdb`, and
  dlt does not change (D1). Since 18 December 2026 a pipeline can opt in to a
  second lake for its raw tables (`docs/specs/2026-12-18-raw-lake.md`).
- The catalog is a DuckDB file at `LAKE_URI` on the build volume, not
  Postgres, so the stack gains no database, role or secret (D2).
- Every build starts from the served generation's copy of the catalog, so a
  failed build leaves nothing to increment on (D3).
- Publish validates the catalog as untrusted input and serves sealed copies
  of the files, hardlinking the ones an older generation already sealed (D4).
  That is how B5's seal survives, below.

## The question

Today the `duckdb` warehouse rebuilds every mart in full as Parquet per run and
keeps three generations (spec, Data path). dbt-duckdb's `external`
materialization has no incremental mode. Take a large project as an example: a
daily stock snapshot of 20 billion rows (5 TiB compressed), 200 incremental
models and one hour for its daily run. It cannot rebuild every mart each run.
DuckLake stores tables as Parquet with a SQL catalog and native snapshots, and
dbt-duckdb and dlt both write it. Two checks had to pass before it is
considered: anfra reads it read-only at a pinned snapshot, and builds and
queries are no worse.

## anfra does not change

DuckLake stays on the build side. anfra keeps reading the same kind of file it
reads today: a DuckDB file, named in `data_sources.yml` by our publish. It held
views over Parquet files when this was decided. Since 14 December 2026 it holds
tables made from those views (`serve_storage.md`), and the views answer when a run's
tables cannot be served. Nothing in anfra changes, nothing in its image changes, and
nothing waits on its maintainers.

| What | Where it lives | Today | With DuckLake |
|---|---|---|---|
| The image anfra runs | `stack/project/anfra.Dockerfile`, our layer on the pinned upstream image | Upstream image, the project's semantic files, our entrypoint | Unchanged |
| The data source | `data_sources.yml`, written by our publish | `type: duckdb`, `path: serve-<run>.duckdb` | Unchanged |
| The served file | Our publish, in `warehouses/duckdb.py` | Views over the run's own Parquet folder | Views over exactly the Parquet files DuckLake holds at the run's snapshot |

How publish gets there:

1. `ducklake_flush_inlined_data` writes rows kept in the catalog to Parquet.
2. `ducklake_rewrite_data_files`, with the delete threshold at 0, rewrites
   every data file that has deletes. Each table at the new snapshot is then
   plain Parquet files with no delete files.
3. Publish lists each table's files at that snapshot and writes one view per
   mart: `read_parquet([<files>], schema = map {<field id>: {name, type,
   default_value}})`. Columns map by Parquet field id, as DuckLake reads them.
   A renamed column, a widened type and a column added after older files were
   written all read right. The explicit schema also keeps DuckDB from adding
   `year` and `month` columns from the partition folder names.
   Each view also carries `explicit_cardinality`, the files' row count from
   the catalog. With an explicit schema DuckDB reads no footer when it binds
   a view, so without a count it plans every mart as 0 rows. It then may
   build a join's hash table from the fact, and the join filter that would
   skip the fact's rows never reaches its scan (12 December 2026).
4. The manifest swap points anfra at the new file, as today.

The probe proved it on the pinned anfra 0.25.0 image with no DuckLake
extension in it. AQL answered the same totals as DuckLake read at the same
snapshot. Switching to an earlier run's file needed no restart. `load ducklake`
inside anfra still fails, because the extension is not there and nothing needs
it. Each view matched the lake at its snapshot, row for row and column for
column. That held after deletes, an update, inlined rows, an added column with
a default, a rename, a type change, a table emptied by deletes, and after
retention had deleted every file no kept run uses.

What it costs: publish rewrites the files that have partial deletes. On a
73-million-row fact partitioned by month, a daily 3-day refresh left 0 or 1
such files, and publish took 0.22 s (median of 10, at most 0.36 s). A delete
that removes a whole file leaves no delete file, so it costs nothing. A fact
whose look-back cuts into large files rewrites them each run, so it should be
partitioned by day. Queries through the views skip files only by Parquet
footers, not DuckLake's per-file statistics. Through the views, date-window
queries took 8.9, 19.6 and 53.0 ms against 31.2, 34.6 and 70.7 ms through
DuckLake on the Postgres catalog, under the same load.

### The other route, also proved: a frozen catalog

anfra can also read DuckLake itself. Its query runner is DuckDB 1.5.6, the
build's own pin, and it loads `ducklake` offline once our image layer holds
the extension file. DuckDB downloads extensions on first use, and anfra has
no route out and a read-only home. A data source takes only `path`, and no
`ATTACH` option reaches DuckLake through it, so anfra cannot pin a snapshot of
the Postgres catalog. A live read follows the writer and would serve
half-built marts. So publish would freeze the catalog as of the run's snapshot
into `serve-<run>.ducklake`, and the path would become
`ducklake:serve-<run>.ducklake?access_mode=read_only`.

This route rewrites nothing at publish and keeps DuckLake's per-file
statistics. But it adds an extension binary to our anfra image. It also ties
anfra's DuckDB to the build's DuckLake catalog version, and it puts column
statistics, which are data, in the config volume. The views route is
recommended. The frozen catalog is the fallback if footer-only skipping proves
too slow at a large project's size.

## What the checks found

**Check 1 passes.** anfra reads DuckLake's marts at a pinned snapshot through
its unchanged `duckdb` data source: as views over the snapshot's files (above),
or as a frozen catalog with the extension in our image layer.

**Check 2 passes.** On the e-commerce example a DuckLake build took as long as
today's (8.8 s against 8.8 s for `dbt run`, median of five). Disk was the
same, and all 27 marts compared `same` with `mb marts compare` on both runs of
both variants. A publish that freezes the catalog took 0.3 to 0.6 s and copied
no data, and queries gained about 3 ms each for reading the catalog. On a
73-million-row daily snapshot, refreshing the last 3 days took 0.09 s against
6.9 s for rewriting the Parquet. After 30 daily refreshes, queries partitioned
by month were 1.3 to 1.4 times the sorted Parquet's. Without partitions, a
quarter's query took 2.7 times as long.

## The decision proposed

1. **The `duckdb` warehouse stores marts as DuckLake tables.** Its catalog is
   a database and role of its own on the stack's Postgres server, as the
   `postgres` warehouse's is. Data goes in the marts store. The marts schema
   stays `marts`, so anfra's compiled SQL does not change.
2. **Every tool keeps its standard DuckDB connector; the warehouse module owns
   only the connection.**
   - dbt-duckdb uses its `duckdb` adapter with the lake in `attach` and
     `database: <alias>`, so every model lands in the lake.
   - dlt uses its `duckdb` destination, given a
     `duckdb.connect("ducklake:postgres:...")` connection.
   - anfra reads a DuckDB views file, as today.

   All three were run that way. The Postgres password reaches the build as
   `PGPASSWORD` and never sits in a path: dlt prints the path in its run log,
   and DuckDB names the catalog after it. dlt's own `ducklake` destination is
   not needed. So dlt#4595 (that destination fails on DuckDB 2.0, still open on
   9 December 2026) does not touch this route, and it does not apply at the
   DuckDB 1.5.6 pin anyway.
3. **Publish rewrites partial deletes and writes the views file. Rollback and
   retention follow from it.**
   - Publish flushes inlined rows, rewrites files with deletes, records the
     snapshot and writes `serve-<run>.duckdb` over that snapshot's files.
   - Rollback points the manifest at a kept views file, as today.
   - Retention keeps the views files it keeps today. It calls
     `ducklake_expire_snapshots` with the explicit list of versions no kept
     file serves, then `ducklake_cleanup_old_files`. It never uses
     `older_than`, which deletes files a kept run still reads.
4. **Large facts are incremental and partitioned.** `delete+insert` on the
   date with a look-back, `partitioned_by` the day or month of the date and
   `sorted_by` the date. After publish, a maintenance step runs
   `ducklake_merge_adjacent_files`, so the file count each view names stays
   small.

## Why DuckLake and not today's Parquet folders

Today's `duckdb` warehouse is a small table format of our own:

- a folder of Parquet per run;
- a serving file of views over that folder;
- a manifest swap that points anfra at it;
- three kept generations, aged by `st_ctime` with retirement stamps and a
  reader grace;
- a sealed copy of every served mart.

It works, and it is simple to reason about: each run is immutable and
rollback is a pointer. But it does by hand what a table format does, and it
cannot do the one thing a large project needs. DuckLake keeps the serving
half: the views file and the manifest swap stay. It replaces the writing half.

| | Today's folders | DuckLake |
|---|---|---|
| A daily refresh | Every mart rewritten in full. dbt-duckdb's `external` materialization has no incremental mode. | `incremental` with `delete+insert`: 0.09 s for the last 3 days of a 73-million-row fact, against 6.9 s to rewrite it. |
| Publish | Copies every served mart into a sealed generation, so the cost grows with the whole warehouse. | Rewrites only files with partial deletes, then writes the views file: 0.22 s median on that fact. |
| Disk | Three full generations. | One copy of unchanged data. Each kept snapshot adds only the files it changed. |
| One publish point across marts | Our serving file and manifest. | A snapshot, which one transaction across tables writes, served through the same serving file and manifest. |
| Rollback and retention | Our code: run folders, stamps, ageing, grace. | Snapshots, `ducklake_expire_snapshots`, `ducklake_cleanup_old_files`, merge and rewrite. We still own the views writer and expiring by version. |
| Who maintains the format | Us, about 3,000 lines in `warehouses/duckdb.py`. | DuckDB, with first-class support in dbt-duckdb and dlt. |

What DuckLake costs instead:

- Postgres becomes a store the warehouse depends on.
- On a large sorted table the first write took twice as long as Parquet.
- Publish rewrites files with partial deletes, and a maintenance step keeps
  files merged.
- The views writer reads DuckLake's catalog tables for field ids, so it ties
  the build to one DuckLake catalog version. anfra is not tied.
- B5's seal is no longer free (see the security review below).

For a small project that rebuilds every mart well inside its budget,
today's folders stay the simpler choice. The case for DuckLake is the large
project. A full rebuild there is impossible, and an incremental build
without a table format would need us to add incremental merges and deletes
to our own format. That is DuckLake's job, and DuckDB already ships it.

## Why DuckLake and not Iceberg

Both are open table formats over Parquet with snapshots and time travel. For
this stack on one VM, DuckLake fits better today. Iceberg stays the
interchange format to watch for the cloud warehouses.

| | DuckLake | Iceberg |
|---|---|---|
| Catalog | A SQL database. Postgres is already in the stack. | A catalog service. DuckDB writes Iceberg only through a REST catalog (DuckDB docs), so a new container such as Lakekeeper or Polaris, and a new boundary. |
| One publish point | A transaction across tables is one snapshot. | Each table commits alone. A publish across marts needs a manifest of per-table pointers, as today's serving file is. |
| Pinned reads | A views file over a snapshot's files, or a frozen catalog. | Each commit writes an immutable metadata file, so `iceberg_scan('<table>/metadata/vN.metadata.json')` pins without a catalog. It needs the `iceberg` extension in anfra's image. Not tried here. |
| Writes from DuckDB | Insert, update, delete, partitioned and sorted tables, merge and rewrite of files. dbt-duckdb supports `partitioned_by`, `sorted_by` and incremental. | DuckDB's own announcement of Iceberg writes (November 2025) limited update and delete to unpartitioned, unsorted tables. A partitioned daily snapshot refreshed by `delete+insert` is the case this stack needs. Not rechecked on 1.5.6. |
| Small commits | Rows in the catalog database; small inserts can stay inlined there. | Metadata, manifest list and manifests written to storage on every commit. |
| dlt | A `ducklake` destination, and the `duckdb` destination on a DuckLake connection. | The `filesystem` destination with `table_format="iceberg"` (pyiceberg). |
| Readers beyond DuckDB | Mainly DuckDB. | Spark, Trino, Snowflake, BigQuery and more. This is Iceberg's strongest argument. |

Revisit when a second engine must read the marts, when the hybrid setup
should read cloud marts in place instead of copying them, or when DuckDB
writes partitioned Iceberg with deletes.

The hybrid setup (dbt on BigQuery or Snowflake, then dlt's `sql_database`
source copying the served marts into DuckLake) was not built here. Both clouds
write Iceberg natively. An Iceberg route there could skip the copy, at the
cost of reading object storage across a network.

## What changes

In `stack/runner/warehouses/duckdb.py`, and nowhere else (rule 11):

- `dbt_target` attaches the lake and sets `database`. Marts become `table` or
  `incremental`, and `external_root` and `MB_RUN_MARTS_DIR` go.
- `dbt_environment` passes the catalog's `PG*` variables. The catalog password
  goes in the project's `secrets.yml`.
- `publish` flushes, rewrites, records the snapshot and writes the views file
  over that snapshot's files. `current_run`, `rollback_target` and `rollback`
  keep working on views files, keyed by snapshot id instead of run folder.
- `prune_published` and the prune job expire by version and clean up files.
  The run-folder ageing by `st_ctime` and the retirement stamps go.
- `storage` reads `ducklake_table_info`. `explain` is unchanged.
- `read_published` for syncs reads one views file, as today. Its per-file
  fingerprints cover the files the views name.

Elsewhere:

- anfra, its image and `stack/project/anfra.Dockerfile` do not change.
- The templates' marts config, `mb marts build`, `layout` and `compare` read
  tables instead of a folder of Parquet.
- Backups cover the catalog database. Incremental history may not be
  rebuildable from sources that have since purged rows.
- A unit test of an incremental model sets
  `overrides: { macros: { is_incremental: false } }`. dbt refuses otherwise.
- The views writer reads `ducklake_table`, `ducklake_schema`,
  `ducklake_column` and the inlined-data tables by name. A test ties it to
  the catalog version DuckDB reports, and each DuckDB bump reruns it.

## What a security review must cover

anfra's container does not change. It gains no network, no Postgres login, no
secret and no extension. It reads a views file from the config volume and
Parquet from the marts volume, both read-only, as today. The build side moves:

- **B5, the marts store.** Today publish copies each served mart into a sealed
  generation that no step can change after its tests pass. Under DuckLake the
  dbt step writes the data files and the catalog. A step, or an on-run-end
  hook, could rewrite a file or a catalog row after the tests. The review
  decides between sealing the files a views file names (a copy, which is the
  cost DuckLake removes), a writer the steps cannot reach, and object storage
  with write-once rules.
- **The views writer trusts a catalog a step can write.** It must refuse a
  data file path outside the marts root, an absolute schema or table path
  outside the allowed tiers, and a column name or default it would have to
  quote unsafely into the view's SQL.
- **Rule 12 and logs.** The catalog password reaches jobs and dbt as
  `PGPASSWORD`, never in a path or a profile.
- **Rule 10.** The config-volume exception stays a file of views: file paths,
  column names and types, and column defaults. No credential is in it.
- **Masking and row rules.** The security tests that parse anfra's compiled
  SQL must pass against views over DuckLake's files. The SQL shape was the
  same in the probe; that is not the test.
- `ducklake_*` functions are already refused by the plan wall
  (`plan_wall.py`, `masked-plan.ts`).

Not recommended: anfra reading the Postgres catalog directly. It cannot pin a
snapshot. It would need a reader role and `postgres_scanner` and `ducklake`
in the image. And DuckDB names the catalog after its connection string, which
then shows in `duckdb_databases()`.

## Upgrading is a fresh start

Moving a project to format 4 rewrites its files with `mb upgrade`, and nothing
else: the core carries no old run into the lake and no rollback reaches one.
An operator removes the build and marts volumes and runs the load and the build
again. Martin chose this on 10 December 2026 because his one project is small,
so code that converts old on-disk state would serve nobody. What #281 removes
at bootstrap, the step identity's old run folders, is a safety guard, not a
conversion.

## Where data lives

DuckLake can put a schema's or a table's files elsewhere, so hot facts on
local NVMe and cold history in object storage is possible. The format allows
it, but no DDL sets it: the warehouse module would write the absolute path
into `ducklake_schema.path` once, when it creates the schema. Two local folders
were proved. Object storage was not. Views over object storage need `httpfs`
in our anfra image layer, credentials in anfra's environment and a route out,
which is a boundary change of its own.

## When this stops being right

- DuckDB moves to a version whose DuckLake catalog differs. The views writer
  moves with it, and anfra does not care.
- Footer-only file skipping is too slow at a large project's size. Then serve
  a frozen catalog instead, with the extension in our anfra image layer.
- anfra takes `ATTACH` options. Then the frozen-catalog route needs no freeze.
- A second organisation runs the core with more data than a rebuild can
  load in one sitting. Then an upgrade needs a path that keeps the old runs.
- The VM numbers differ from the laptop's. The first VM run repeats `bench.py`,
  `scale.py` and `views.py scale`, and a run at a large project's size
  measures the daily refresh and the publish rewrite against the example's one
  hour.

## Growing beyond one machine

Not planned as of 22 December 2026. The core stays on one machine, and moving to
[DuckDB 2](../specs/2026-10-25-open-data-stack.md#duckdb-2) does not change that.
Which way to go depends on which limit a project reaches first:

- **Pages are slow while a build runs.** Build on one machine and serve from
  another, with the catalog in Postgres and the Parquet files in object storage.
  Publish hardlinks unchanged files today, which only works on one disk, so it
  would have to finish and check a whole generation before switching to it.
- **Jobs wait for each other.** More workers do not help while there is one build
  lock. Each job first needs working files of its own and a way to recover when a
  worker dies.
- **One query is too big for one machine.** That takes an engine that splits a
  query. DuckDB Scales does, and its open-source release is
  [planned for the first half of 2027](https://duckdb.org/overview/). Look at it
  then.
