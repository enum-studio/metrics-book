# DuckLake probes, 9 December 2026

Evidence for `docs/decisions/ducklake.md` (a draft). Two checks decide whether
DuckLake becomes the storage behind the `duckdb` warehouse and the one store
anfra reads. All numbers come from an Apple silicon laptop shared with other
agent sessions, so they are indicative, not a VM verdict. Each number carries
the load average it was measured under.

The probe scripts named below ran by hand and nothing ran or shipped them
afterwards, so they are no longer in the tree. They are in git history at
b408d2e46d13ad61611329fac4c030c6359fa21e, the last commit that held them, under
`stack/probe/ducklake/`: `git show b408d2e46d13:stack/probe/ducklake/views.py`
prints one. This folder keeps this record and the raw numbers.

Pins: DuckDB 1.5.6 (the build and anfra's query runner), the `ducklake`
extension that DuckDB 1.5.6 installs, dbt-duckdb 1.11.0, dlt 1.31.0, anfra
0.25.0, Postgres 18 (`pgvector/pgvector:pg18`) as the DuckLake catalog.

| File (in git history) | What it is |
|---|---|
| `lake.py` | Postgres catalog helpers and `freeze`, which writes the Postgres catalog as of one snapshot into a DuckLake file catalog |
| `bench.py` | Check 2: the e-commerce example built three ways, five interleaved repeats |
| `scale.py` | Check 2 at a larger size: one 73-million-row daily snapshot fact |
| `views.py` | The route that leaves anfra unchanged: publish rewrites partial deletes and writes today's views file over the snapshot's Parquet files |
| `anfra_query.py` | Sends SQL or AQL to anfra's core API from a helper container |
| `dbt_config.py` | dbt-duckdb on a DuckDB-file catalog |
| `bench_results.json`, `scale_results.json`, `views_scale_results.json`, `views_files_results.json`, `dbt_config_results.json` | The raw numbers below, kept in this folder |

## Check 1: anfra reads DuckLake's marts, unchanged

anfra does not change in either route below. Both are Metrics Book's own
publish and image setup.

### Recommended: today's views file over DuckLake's files

`views.py correctness` builds a DuckLake on a Postgres catalog with four
tables and publishes twice. At each publish it flushes inlined rows, rewrites
every data file that has deletes (`rewrite_delete_threshold` 0) and writes
`serve-<run>.duckdb`. That file has one view per table over exactly the
snapshot's Parquet files, with columns mapped by field id through
`read_parquet(..., schema = map {...})`. Run 2 does what incremental builds and
model changes do:
- delete and insert the last days of a partitioned fact;
- update older rows;
- insert two rows, which stay inlined below the limit of 10;
- add a column with a default;
- rename a column, widen a type, then delete a tenth of the rows;
- delete every row of a table.

| Question | Answer |
|---|---|
| Every view equals the lake at its snapshot | Yes, both runs, all four tables: no row only in the view, none only in the lake, same column names and types. Added rows took the column default (900 old rows read `channel = 'web'`). The emptied table is a typed view with no rows. |
| After retention | Snapshots neither file serves expired by version, then `ducklake_cleanup_old_files(cleanup_all => true)`: both views files still equal the lake. |
| Plain DuckDB, no extension | A DuckDB with extension autoload off reads the run 2 file. Loaded extensions: `core_functions`, `icu`, `json`, `parquet`. Totals equal DuckLake's at the same snapshot (24,388 rows, 13,138,178.50). |
| anfra 0.25.0, image unchanged | Same hardening and internal network as below, no extension folder mounted, data source `type: duckdb`, `path: <config>/serve-run2.duckdb?access_mode=read_only`. AQL `total_net_sales_excl_vat` answered 13,138,178.50, and by country 3,281,257.50 / 3,286,288.75 / 3,283,414.75 / 3,287,217.50. `duckdb_extensions()` shows `ducklake` and `postgres_scanner` not installed, and `load ducklake` fails as before. |
| Switch without a restart | Pointing the path at `serve-run1.duckdb` answered 13,038,038.75 on the next query, which DuckLake gives at run 1's snapshot. |
| Publish cost | 0.22 s and 0.39 s on these small tables. Run 2 flushed 7 inlined rows and rewrote 5 files. |
| Partition folders | DuckLake writes `year=2026/month=10/` folders. The explicit `schema` keeps DuckDB from adding `year` and `month` columns from them. |

`views.py scale` measures it on the 73-million-row fact of `scale.py`,
partitioned by month and sorted. It runs 10 daily refreshes of the last 3
days, each followed by a publish. Load 16.1 to 21.4, higher than the other
runs.

| | |
|---|---|
| Refresh, median | 0.10 s |
| Publish, median / max | 0.22 s / 0.36 s |
| Files rewritten per publish | 0 or 1. A refresh that deletes a whole earlier refresh file leaves no delete file. |
| Files the view names | 25 |
| 19 days / quarter / year through the views | 8.9 / 19.6 / 53.0 ms |
| The same through DuckLake on the Postgres catalog | 31.2 / 34.6 / 70.7 ms |
| Totals equal | Yes |

What the number of files costs a read (`views.py files`). The same 73-million-row
fact, partitioned by month (24 files) and by day (1,051 files). A view skips a
file only after reading its footer, while DuckLake skips it from the per-file
statistics in its catalog. Milliseconds, median of five, at load 12 to 13.
"Warm" keeps one connection, which is what anfra does: a temporary table made in
one `core.query` call was still there in the next. "Cold" opens a new
connection per query. In 1.5.6, `enable_object_cache` is a legacy setting that
does nothing. `parquet_metadata_cache` cannot be set through anfra's path:
canal-query applies it before the Parquet extension loads, and refuses to open.

| 19 days / quarter / year | Views, warm | Views, warm, metadata cache | Views, cold | DuckLake, warm | DuckLake, cold |
|---|---|---|---|---|---|
| Month, 24 files, 128 MB | 6.1 / 8.2 / 16.8 | 5.5 / 7.6 / 19.3 | 13.4 / 13.6 / 26.6 | 11.0 / 16.5 / 28.0 | 104 / 107 / 120 |
| Day, 1,051 files, 176 MB | 32.2 / 34.6 / 40.3 | 27.6 / 28.0 / 38.3 | 44.3 / 41.9 / 68.0 | 7.7 / 11.5 / 38.4 | 62 / 70 / 134 |

At about 30 µs a file, views pay for every file a mart has, whatever the
filter. With few large files they beat DuckLake, which reads its catalog first.
Day partitions of 100,000 rows also made files 38% larger in total, because
small files compress worse.

dbt-duckdb on a DuckDB-file catalog (`dbt_config.py`, two builds of a small
project). A `generate_database_name` macro put the `marts/` models in the lake.
`partitioned_by` (year and month) and `sorted_by` (the date) reached a table,
a contracted table, a `delete+insert` incremental and a daily microbatch:
24 files for 24 months, hive folders, row groups in order in every file. The
second build's look-back added one file to the incremental. The microbatch
wrote one file per daily batch, 39 files for 39 days, and a rerun batch
replaced its file whole. `dbt docs generate` listed all four marts in the
lake with their columns.

### Also proved: a frozen catalog with the extension in our image

This route changes two things in Metrics Book's setup. Our anfra image layer
(`stack/project/anfra.Dockerfile`) holds the extension file, and our publish
writes a frozen DuckLake catalog and its path into `data_sources.yml`. The
probe below tests whether the pinned anfra image can read that.

anfra 0.25.0 ran as `stack/compose.yml` runs it: uid 1000, read-only root,
`cap_drop: ALL`, tmpfs for `/tmp` and `~/.anfra`, on an internal Docker
network with no route out. Queries went through `core.query`.

| Question | Answer |
|---|---|
| DuckDB in anfra's query runner | `select version()` answers `v1.5.6`, the build's own pin. |
| `ducklake` in the image | Not installed. `load ducklake` fails: `Failed to create directory "/home/anfra/.duckdb": Read-only file system`. With a network it would download the extension at run time. That is an egress change, and anfra's read-only home refuses it anyway. |
| Offline from a baked folder | Yes. With the extension files mounted read-only at `/home/anfra/.duckdb/extensions/v1.5.6/linux_arm64/`, `load ducklake` works on the internal network. Our anfra image layer, `stack/project/anfra.Dockerfile`, would copy `ducklake.duckdb_extension` in at build time (32 MB unpacked for linux_arm64), pinned by digest. `postgres_scanner` is needed only if anfra reads a Postgres catalog itself. |
| Attach a Postgres catalog read-only | Yes, as a data source path: `path: "ducklake:postgres:dbname=lake host=<pg> ...?access_mode=read_only"`. `CREATE` and `INSERT` are refused: "attached in read-only mode". |
| ... at a pinned `SNAPSHOT_VERSION` | No. canal-query hands `path` to DuckDB as a DSN. Its query options reach DuckDB, but none reaches DuckLake's `ATTACH`: `snapshot_version`, `snapshot_time`, `metadata_schema`, `data_inlining_row_limit`, `override_data_path` and `ducklake_version` each fail with "The following options were not recognized". A role-level `search_path` over pinned views does not work either: DuckLake names `public` itself. anfra's data-source docs offer only `path` for `duckdb`. So the pin is our publish's job, not anfra's. |
| Live reads of a Postgres catalog | A read-only attach follows the writer: a fifth snapshot written while anfra ran showed up in the next query. Without a pin, anfra would serve half-built marts during a build. |
| Pinned through a frozen file catalog | Yes. `lake.py`'s `freeze` copies the Postgres catalog as of snapshot n into a DuckLake file catalog (DuckDB file). anfra reads it as `path: "ducklake:<config>/serve-<run>.ducklake?access_mode=read_only"`. A catalog frozen at snapshot 2 answered 1,100 rows while the Postgres catalog was at snapshot 4 with 1,300. |
| AQL on the frozen catalog | Yes. The probe project's `total_net_sales_excl_vat` answered 99,990,000 at the first run's snapshot, and by country through the `dim_customers` join. The compiled SQL is unchanged: `FROM "marts"."fct_orders"`, with no catalog name. The plan wall and the masking tests read the same shape. |
| Switch without a restart | Yes. Changing the data source's `path` in `data_sources.yml` to the second run's file answered 90,419,000 on the next query, with deletions applied from a DuckLake delete file. That is today's manifest swap. |
| A file catalog copied whole | Also pins. A DuckLake whose catalog is a DuckDB file, copied after the writer closed it, serves the snapshot it was copied at (1,000 rows while the original had 1,500). That needs no export code, but allows one writer process. |
| Retention | `ducklake_expire_snapshots(versions => [...])` keeps a served snapshot readable as long as that version is not expired. Expiring the snapshot a kept frozen catalog serves and then `ducklake_cleanup_old_files` deleted its delete file, and that catalog then failed with `Cannot open file ... No such file or directory`. A loud failure, never wrong numbers, but retention must expire by version, never `older_than`. |
| Per-table or per-schema data paths | Supported by the format, not by DDL. Rewriting `ducklake_schema.path` (or `ducklake_table.path`) to an absolute path with `path_is_relative = false` sent every later write of that schema's tables there, `create or replace` included. Proved with two local folders. Object storage was not tried: it needs `httpfs`, credentials and a route out for every reader. |

Not proved: object storage, a VM's disk, anfra on amd64 (same extension, other
platform folder), and the masking and row-rule security tests against a
DuckLake-backed anfra.

Also seen: canal-query in the 0.25.0 image answers
`current_setting('allow_community_extensions')` with `true`. anfra's own
design (issue 205) turned it off by default in canal-query 2.28.1, so the
pinned image predates that. With baked core extensions only, nothing needs it
on.

How the probe ran, in outline: a Postgres 18 container on an internal network
and on a second network with a loopback port for the writer; anfra on the
internal network only, with the project, the extension folder, the data path
and the frozen catalogs mounted read-only at the paths the writer used; the
writer is DuckDB 1.5.6 on the host. `anfra_query.py` asked the questions.

## Standard DuckDB connectors, one DuckLake connection

Can dbt and dlt use their ordinary DuckDB connectors, with only the connection
pointing at DuckLake, as anfra's does? On a Postgres catalog created once with
its data path:

| Tool | What worked | What did not |
|---|---|---|
| DuckDB (Python) | `duckdb.connect("ducklake:postgres:dbname=... host=... user=...")`, with the password from `PGPASSWORD` | |
| dbt-duckdb 1.11.0 | The `duckdb` adapter with `attach: [{path: "ducklake:postgres:...", alias: lake}]` and `database: lake`. A table, a `delete+insert` incremental and a view built twice, and the incremental ran incrementally. | `path: "ducklake:postgres:..."` as the main database. dbt-duckdb names it `dbname=lake4 host=127.0.0` and DuckDB names it `postgres:dbname=lake4 host=127`, so dbt refuses the profile. A file catalog (`ducklake:/x/lake.ducklake`) gets the same name, `lake`, from both. |
| dlt 1.31.0 | The `duckdb` destination given `duckdb.connect("ducklake:postgres:...")`. A `merge` with `delete-insert` wrote Parquet under the lake's data path. | The same path as a string: dlt reads it as a file path. dlt also printed the whole connection string, password included, in its run log. |
| anfra 0.25.0 | The `duckdb` data source with `path: "ducklake:...?access_mode=read_only"` | |

dlt#4595, still open, is in dlt's separate `ducklake` destination and only on
DuckDB 2.0. The route above does not use that destination, and the pin is
1.5.6.

dbt's rename dance (`__dbt_tmp`, `__dbt_backup`) makes several snapshots per
model. Only the snapshot publish records is ever served, so readers never see
them.

## Check 2: build and query speed

### The e-commerce example, three ways

`bench.py` builds `examples/ecommerce` at its sample scale on a copy of one
loaded build catalog, five repeats, the variants interleaved in each repeat:

- `external`: today's path, marts as Parquet per run (`materialized: external`).
- `lake_full`: every mart a DuckLake table in schema `marts` of an attached
  DuckLake (Postgres catalog, data on local disk), zstd, built twice.
- `lake_incr`: as `lake_full`, with `fct_inventory_base__stock_snapshots`,
  the daily snapshot fact, incremental: `delete+insert` on its key with a
  3-day look-back. The second run is the incremental refresh.

Median of five. "Marts s" is the sum of the mart models' own times, so it can
exceed the wall time of a run with four threads. Load is the 1-minute load
average before the run: median 12 to 13.5, range 8.9 to 15.9.

| Variant | Run | dbt run wall s | Marts s | Publish s | Marts on disk | Catalog in Postgres |
|---|---|---|---|---|---|---|
| external | 1 | 8.8 | 3.9 | 0.01 | 52.8 MB | |
| lake_full | 1 | 8.8 | 7.0 | 0.51 | 52.5 MB | 131 kB |
| lake_full | 2 | 7.8 | 11.3 | 0.64 | 105.4 MB | 287 kB |
| lake_incr | 1 | 8.0 | 6.9 | 0.33 | 51.8 MB | 139 kB |
| lake_incr | 2 | 7.5 | 9.4 | 0.55 | 99.0 MB | 287 kB |

- Publish for `external` is only the serving file of views. Today's real
  publish also copies every served mart into a sealed generation
  (threat model B5), which this does not time. DuckLake's publish is
  `freeze`: catalog rows only, no data copied.
- The second DuckLake run keeps the first run's files until their snapshots
  expire, so disk doubles until retention runs, as three kept generations do
  today.
- Numbers: `mb marts compare` of the external marts against each DuckLake
  build exported to Parquet, both runs of both variants, gave `same` for all
  27 marts every time. The incremental refresh read unchanged sources, so it
  shows the mechanics give the same rows, not that a 3-day look-back is enough
  for late data.

Queries, DuckDB directly (anfra's runner is the same DuckDB 1.5.6): the sum of
a fact joined to `dim_ecommerce_high_level__dates`, filtered on the dimension's
date. External reads the serving file's views; DuckLake reads the frozen file
catalog. Milliseconds, median of five repeats of the median of three.

| Query | external | lake_full | lake_full run 2 | lake_incr | lake_incr run 2 |
|---|---|---|---|---|---|
| snapshots, 19 days | 1.1 | 7.1 | 4.7 | 6.1 | 3.7 |
| variant_days, 19 days | 1.3 | 5.3 | 5.3 | 5.0 | 4.1 |
| snapshots, quarter | 1.1 | 5.0 | 4.0 | 3.5 | 3.4 |
| variant_days, quarter | 1.8 | 5.5 | 4.3 | 5.6 | 3.9 |
| snapshots, year | 1.3 | 4.5 | 4.2 | 5.4 | 3.7 |
| variant_days, year | 2.3 | 5.2 | 4.8 | 6.5 | 4.3 |

At this size DuckLake adds about 3 ms a query for reading its catalog. A query
through the API costs several hundred milliseconds, so it does not show there.

### One larger fact

`scale.py`: one daily snapshot fact of 730 days by 100,000 rows (73 million
rows), DuckDB with 4 threads and 4 GB. Load before each step: 7.3 to 16.6.
Queries are a date window on the fact alone, median of five.

| | Parquet, sorted | DuckLake, sorted | DuckLake, month partitions, sorted |
|---|---|---|---|
| First write | 6.9 s | 13.3 s | 13.7 s |
| Size | 132 MB, 1 file | 126 MB, 1 file | 129 MB, 24 files |
| 19 days / quarter / year | 7.1 / 13.5 / 42.3 ms | 8.6 / 18.7 / 52.0 ms | 6.0 / 15.6 / 52.0 ms |
| Refresh the last 3 days | 6.9 s, a full rewrite | 0.09 s | 0.11 s |
| Files after 30 refreshes | | 32 | 55 |
| Queries after 30 refreshes | | 12.3 / 36.8 / 83.1 ms | 9.9 / 19.3 / 54.3 ms |
| After rewrite and merge | | 12.8 / 23.0 / 63.0 ms, 2 files | 8.8 / 18.8 / 53.4 ms, 25 files |

- The daily refresh is where DuckLake pays: 3 days of a 730-day fact cost
  0.09 s instead of rewriting all of it. For a large project, say a daily
  stock snapshot of 1,000 days by 20 million rows (20 billion), a full rewrite
  each run is impossible and a 3-day refresh is 60 million rows.
- Without partitions, each refresh leaves a delete file over the big file and
  a new small file, and a quarter's query took 2.7 times the Parquet's after
  30 runs. Partitioned by month, the deletes fall inside one partition, and
  queries stayed at 1.3 to 1.4 times the Parquet's.
  `ducklake_merge_adjacent_files` skips files that have delete files:
  `ducklake_rewrite_data_files` must run first.
- The first write took twice as long as Parquet. A sorted table sorts on
  insert as `copy ... order by` does, so where the rest goes was not measured.
