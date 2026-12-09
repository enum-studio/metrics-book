# DuckLake behind the duckdb warehouse

Draft of 9 December 2026, not approved. Martin decides. The evidence is in
`stack/probe/ducklake/README.md`. Its numbers come from a shared laptop and
are indicative, not a VM verdict.

## The question

Today the `duckdb` warehouse rebuilds every mart in full as Parquet per run and
keeps three generations (spec, Data path). dbt-duckdb's `external`
materialization has no incremental mode. A large project has a 29.7-billion-row
daily stock snapshot (6.7 TiB compressed), about 220 incremental models and a
30-minute budget for its daily run. It cannot rebuild every mart each run.
DuckLake stores tables as Parquet with a SQL catalog and native snapshots, and
dbt-duckdb and dlt both write it. Two checks had to pass before it is
considered: anfra reads it read-only at a pinned snapshot, and builds and
queries are no worse.

## anfra does not change

anfra keeps talking to DuckDB, as it does today. Nothing in anfra changes, and
nothing waits on its maintainers. Every change is in Metrics Book's own setup:

| What | Where it lives | Today | With DuckLake |
|---|---|---|---|
| The image anfra runs | `stack/project/anfra.Dockerfile`, our layer on the pinned upstream image | The upstream image, the project's semantic files and our entrypoint | The same, plus the `ducklake` extension file copied in and pinned |
| The data source | `data_sources.yml`, written by our publish | `type: duckdb`, `path: serve-<run>.duckdb` | `type: duckdb`, `path: ducklake:serve-<run>.ducklake?access_mode=read_only` |
| The served file | Our publish, in `warehouses/duckdb.py` | A DuckDB file of views over that run's Parquet | The DuckLake catalog frozen at that run's snapshot |

Why the extension: DuckLake is a DuckDB extension, not part of DuckDB itself.
DuckDB normally downloads it on first use. anfra runs with no route out and a
read-only home, so the download fails, and our image layer must hold the file.

Why a frozen file: DuckLake keeps its catalog in Postgres. A reader of that
catalog sees each write as the build makes it, so it would serve half-built
marts. DuckLake pins a snapshot only through an `ATTACH` option, and anfra's
`duckdb` data source takes a path and nothing else. So our publish writes the
catalog as of the run's snapshot into a file, and points the path at it. That
is the manifest swap of today with a different file. If anfra ever takes
connection options, the freeze can go. Nothing else depends on it.

A route that needs no extension either was not tried. Publish would run
`ducklake_rewrite_data_files` on the tables that have deletes, so each served
table is plain Parquet files again. Then it would write today's
`serve-<run>.duckdb`, with views over exactly those files. anfra would get the same kind of file it
gets today. The costs are rewriting the changed files
at every publish, and losing DuckLake's per-file statistics for skipping files.
Parquet's own row-group statistics still apply.

## What the checks found

**Check 1 passes, with a constraint.** anfra 0.25.0's query runner is DuckDB
1.5.6, the build's own pin. It loads `ducklake` offline once our image layer
holds the extension. It reads a DuckLake through its plain `duckdb` data
source, AQL and the switch without a restart included. The constraint is the
one above: the data source cannot pin a snapshot of the Postgres catalog, so
our publish freezes one into a file.

**Check 2 passes.** On the e-commerce example a DuckLake build took as long as
today's (8.8 s against 8.8 s for `dbt run`, median of five). Disk was the
same, and all 27 marts compared `same` with `mb marts compare` on both runs of
both variants. Publish wrote catalog rows only (0.3 to 0.6 s) and copied no
data. Queries gained about 3 ms each for reading the catalog. On a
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
   only the connection.** dbt-duckdb uses its `duckdb` adapter with the lake in
   `attach` and `database: <alias>`, so every model lands in the lake. dlt uses
   its `duckdb` destination, given a `duckdb.connect("ducklake:postgres:...")`
   connection. anfra uses its `duckdb` data source unchanged; only the path
   our publish writes becomes `ducklake:<file>?access_mode=read_only`. All three were run that way. The
   Postgres password reaches each process as `PGPASSWORD` and never sits in a
   path: dlt prints the path in its run log, and DuckDB names the catalog after
   it. dlt's own `ducklake` destination is not needed, so dlt#4595 (that
   destination fails on DuckDB 2.0, still open on 9 December 2026) does not
   touch this route, and does not apply at the DuckDB 1.5.6 pin anyway.
3. **Publish freezes the catalog; rollback and retention follow from it.**
   - Publish records the run's last snapshot and writes `serve-<run>.ducklake`,
     the catalog as of that snapshot.
   - Rollback points the manifest at a kept frozen catalog.
   - Retention keeps the frozen catalogs it keeps today. It calls
     `ducklake_expire_snapshots` with the explicit list of versions no kept
     catalog serves, then `ducklake_cleanup_old_files`. It never uses
     `older_than`, which deletes files a kept catalog still reads.
4. **Large facts are incremental and partitioned.** `delete+insert` on the
   date with a look-back, `partitioned_by` a month or day of the date and
   `sorted_by` the date. A maintenance step after publish runs
   `ducklake_rewrite_data_files`, then `ducklake_merge_adjacent_files`. Merge
   skips files that have delete files.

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
cannot do the one thing a large project needs.

| | Today's folders | DuckLake |
|---|---|---|
| A daily refresh | Every mart rewritten in full. dbt-duckdb's `external` materialization has no incremental mode. | `incremental` with `delete+insert`: 0.09 s for the last 3 days of a 73-million-row fact, against 6.9 s to rewrite it. |
| Publish | Copies every served mart into a sealed generation, so the cost grows with the whole warehouse. | Writes catalog rows only, 0.3 to 0.6 s on the example. No data moves. |
| Disk | Three full generations. | One copy of unchanged data. Each kept snapshot adds only the files it changed. |
| One publish point across marts | Our serving file and manifest. | A snapshot, which one transaction across tables writes. |
| Rollback and retention | Our code: run folders, stamps, ageing, grace. | Snapshots, `ducklake_expire_snapshots`, `ducklake_cleanup_old_files`, merge and rewrite. We still own the freeze, and expiring by version. |
| Pruning inside a mart | Row groups in one sorted file. | Partitions and per-file min and max values in the catalog, plus row groups. |
| Who maintains it | Us, about 3,000 lines in `warehouses/duckdb.py`. | DuckDB, with first-class support in dbt-duckdb and dlt. |

What DuckLake costs instead:

- Postgres becomes a store the warehouse depends on.
- Queries pay about 3 ms to read the catalog.
- On a large sorted table the first write took twice as long as Parquet.
- A maintenance step must keep files merged.
- The freeze code reads DuckLake's catalog tables, so it ties the build,
  the freeze and anfra to one DuckLake version.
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
| Pinned reads | Pinned by `ATTACH` option, which anfra cannot pass, so by a frozen catalog file. | Each commit writes an immutable metadata file, so `iceberg_scan('<table>/metadata/vN.metadata.json')` pins without a catalog. A serving file of such views would need no export. Not tried here. |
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
- `prepare_serving` writes an empty frozen catalog for the first boot.
- `publish`, `current_run`, `rollback_target` and `rollback` work on frozen
  catalogs and snapshot ids instead of run folders and serving views.
- `prune_published` and the prune job expire by version and clean up files.
  The run-folder ageing by `st_ctime` and the retirement stamps go.
- `storage` reads `ducklake_table_info`. `explain` is unchanged.
- `read_published` for syncs reads one frozen catalog. Its per-file
  fingerprints become per data file and delete file.

Elsewhere:

- Our anfra image layer, `stack/project/anfra.Dockerfile` and its shipped
  copy, adds the `ducklake` extension for amd64 and arm64, pinned by digest.
  A run-time download would be egress, and anfra's home is read-only anyway.
  The untested route above would not need it.
- The templates' marts config, `mb marts build`, `layout` and `compare` read
  tables instead of a folder of Parquet.
- Backups cover the catalog database. Incremental history may not be
  rebuildable from sources that have since purged rows.
- A unit test of an incremental model sets
  `overrides: { macros: { is_incremental: false } }`. dbt refuses otherwise.
- The freeze reads DuckLake's catalog tables by name. A test ties it to the
  catalog version DuckDB reports, and each DuckDB or anfra bump reruns it.
  We need nothing from anfra. If it accepts `ATTACH` options one day, the
  freeze can go; nothing on its roadmap or in its issues mentions DuckLake on
  9 December 2026.

## What a security review must cover

anfra's code does not change, and its container changes little. It gains no
network, no Postgres login and no secret. It reads a catalog file from the config
volume and data from the marts volume, both read-only, as today. The build
side moves more:

- **B5, the marts store.** Today publish copies each served mart into a sealed
  generation that no step can change after its tests pass. Under DuckLake the
  dbt step writes the data files and the catalog. A step, or an on-run-end
  hook, could rewrite a file or a catalog row after the tests. The review
  decides between sealing what a frozen catalog names (a copy, which is the
  cost DuckLake removes), a writer the steps cannot reach, and object storage
  with write-once rules.
- **The freeze trusts a catalog a step can write.** It must refuse a data or
  delete file path outside the marts root, an absolute schema or table path
  outside the allowed tiers, and inlined data where marts allow none.
- **Rule 12 and logs.** The catalog password reaches jobs and dbt as
  `PGPASSWORD`, never in a path or a profile.
- **Rule 10.** The config-volume exception grows from serving views to frozen
  catalogs: metadata, file paths and column min and max values, which are
  data. No credential is in it.
- **B8, supply chain.** A DuckDB extension binary in our anfra image layer,
  pinned and verified at build. The untested route needs none.
- **Masking and row rules.** The security tests that parse anfra's compiled
  SQL must pass against a DuckLake-backed anfra. The SQL shape was the same
  in the probe; that is not the test.
- `ducklake_*` functions are already refused by the plan wall
  (`plan_wall.py`, `masked-plan.ts`).

Not recommended: anfra reading the Postgres catalog directly. It cannot pin a
snapshot. It would need a reader role and `postgres_scanner` in the image. And
DuckDB names the catalog after its connection string, which then shows in
`duckdb_databases()`.

## Where data lives

DuckLake can put a schema's or a table's files elsewhere, so hot facts on
local NVMe and cold history in object storage is possible. The format allows
it, but no DDL sets it: the warehouse module would write the absolute path
into `ducklake_schema.path` once, when it creates the schema. Two local folders
were proved. Object storage was not. It needs `httpfs` in our anfra image layer,
credentials in anfra's environment and a route out, which is a boundary change of its own.

## When this stops being right

- anfra or DuckDB move to versions whose DuckLake catalogs differ. The
  build, the freeze and anfra must stay on one DuckLake version, because a
  read-only reader cannot migrate a catalog.
- anfra takes `ATTACH` options. Then our publish can pin by
  `SNAPSHOT_VERSION` and drop the freeze. This is a simplification, not a
  dependency.
- The VM numbers differ from the laptop's. The first VM run repeats `bench.py`
  and `scale.py`, and a run at a large project's size measures the daily
  refresh against the 30-minute budget.
