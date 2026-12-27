# Build in a cloud warehouse, always serve from DuckDB, 23 December 2026

Status: phase 1 started on 23 December 2026. The scope is the maintainer's: DuckDB is
always the serving layer, a cloud warehouse only builds, and the earlier support for
serving from a cloud warehouse or from Postgres is deleted. Breaking changes are wanted.
The rest of D2 to D16 is the spec writer's recommendation.
Work happens on `feature/cloud-transforms`, which reaches `main` as one pull
request when a maintainer says it is ready.

## The goal

A project with more data than one server can transform loads and transforms in its
cloud warehouse, and serves every page, report and agent question from DuckDB on its
own server:

1. dlt loads the sources into BigQuery.
2. dbt builds and tests every model in BigQuery.
3. The run copies the finished marts into the DuckLake on the server.
4. Publish seals them, and anfra serves them, exactly as on `duckdb` today.

`warehouse.type: bigquery` and `warehouse.type: snowflake` mean this and nothing else.
There is no setting to serve from the cloud warehouse. BigQuery is built here;
Snowflake follows on the same design (D12).

Until now `bigquery` and `snowflake` did 1 and 2 and then had anfra query the
warehouse, so every question was billed. That way of serving is removed (D10). It was
in early access and no run against a real account was ever recorded.

The DuckLake marts spec named this setup "the hybrid warehouse", left it out, and kept
a place for it (`2026-12-09-ducklake-marts.md`, D10): publish takes "a closed
`lake.ducklake` whose latest snapshot is to be served" and does not ask which tool
wrote it.

Out of scope: raw, staging and intermediate models on the server; reading cloud
tables in place (Iceberg or BigLake); a stable `marts` dataset in BigQuery for
other tools to read; Databricks and Redshift.

## What exists

- `warehouses/bigquery.py` builds each run's marts in a dataset of its own,
  `marts__<run>`, with labels, ownership checks and retention. A fake client and
  an emulator cover it. **No part had run against a real account** when this was written.
- A new dataset per run means dbt finds no earlier table there. Every
  `incremental` mart is therefore built in full on every run, and
  `refuse_partial_build` refuses to build part of a project.
- `warehouses/duckdb.py` and the `lake*.py` modules restore the served catalog,
  compact the lake, publish, roll back and prune.
- `WarehouseConfig` is one `type` and its `settings`. That one type picks the
  dialect of dbt's SQL and of anfra's SQL, the image, the secrets and the network
  overlay.

## Decisions

### D1. The type says where dbt builds, and what serves follows from it

```yaml
warehouse:
  type: bigquery
  settings:
    project: example-project
    location: EU
    max_bytes_billed_per_query: 107374182400
    max_chain_runs_per_day: 4
    max_copy_bytes_per_run: 53687091200   # optional, D8
```

Two settings go: `reader_service_account` and `extra_outbound_hosts`. Nothing reads
BigQuery for a page any more. `max_copy_bytes_per_run` is new here and optional. The
`duckdb` warehouse's `export_max_bytes` is as it was.

There is no `served_by` setting or trait: with `postgres` gone (D15) the answer is always
DuckDB. Every reader of `warehouse.type` that means "where anfra reads" stops asking and
uses DuckDB. The others keep the type:

| Reads the type, where dbt builds | Stops asking, because DuckDB serves |
|---|---|
| the jobs image's extra and stand-in profile | anfra's data source, and the baked one |
| `sqlfluff` and `dbt_dialect` in `mb check` | the anfra check's dialect |
| column lineage and policy tag lineage | `compile_context` in `dataset_catalog.py` |
| the owner credential | the sync contract and the sync reader role |
| `max_chain_runs_per_day` | `prepare_sync_inputs`, which refuses every type but `duckdb` and `postgres` at worker start |
| `store: lake`, still refused | `mb sizing`: the server needs `duckdb`'s memory to serve |
| | the `dbt_rules` check that a mart is a `table` or `incremental`, never a view |

A test lists every use of `warehouse.type`, and every function that takes a
`WarehouseConfig`, inside `warehouses/` too, and fails on one that is not in this table.
A new reader has to choose.

**This breaks existing projects on purpose.** Every project holds
`compose.warehouse_gateway.yml`, and a `bigquery` one holds the removed settings, so
this is the next project format (rule 16). `mb upgrade` does the least it can: it
deletes the overlay file and the two settings. The core accepts no old setting, reads
no old dataset and has no fallback.

The upgrade note tells a `bigquery` project what a person does: delete the reader's
secret and service account, and delete the old `marts`, `serving` and `marts__*`
datasets once the new version serves. The first run builds and copies every mart. The
core leaves the old datasets alone, because they carry no installation id (D9).

### D2. One warehouse object made of two

`warehouses/cloud_build.py` implements the `Warehouse` protocol from a build half, the
`BigQueryWarehouse`, and a serve half, the `DuckdbWarehouse`. `load_warehouse`
returns it for every type but `duckdb`. No code outside
`warehouses/` learns that there are two (rule 11).

| | Methods |
|---|---|
| Build half | `prepare_load` (D11), `monitor_child`, `dlt_loader_file_format`, `dlt_destination`, `dlt_read_destination`, `source_tables`, `sql_dialect`, `dbt_target`, `dbt_catalog_target`, `dbt_environment`, `explain_model`, `orphaned_keys`, `plan_prune`, `apply_prune`, `defined_functions` |
| Build half, which refuses or answers nothing as today | `dlt_lake_destination`, `refuse_unsafe_raw_lake`, `refuse_moved_raw`, `refuse_unsafe_build_file`, `refuse_build_per_save` (D10), `benchmark_environment`, `benchmark_size_bytes` |
| Serve half | `publish`, `rollback`, `rollback_target`, `current_run`, `prepare_serving`, `serving_catalog_missing`, `read_published`, `explain`, `build_disks`, `clear_stale_build`, `remove_stale_staging`, `engine_limit_mib`, `refuse_unbuilt_marts`, and the two of `ServesTables`, `tables_wanted` and `write_tables` |
| Both | `read_model_previews` and `profile_model`: a mart from the serve half, any other relation as a sample that the build half reads and the serve half measures (`docs/decisions/catalog.md`) |
| Its own | `type`, `bind_run` (binds both), `prepare_lake` (D3), `fill_lake` (D4), `prune_published` (D9), `storage` (both halves' parts), `dbt_catalog_environment`, `refuse_unreadable_served_generation` (the serve half's, then D3's check) |

A test fails on a method of the protocol, or of `ServesTables`, that this object does
not assign on purpose. `ServesTables` is found by its shape at run time, so leaving it
out would keep every page on the slower views without an error.

- `type` is the build half's name. `require_sync_supported` reads it today and goes: every
  project can sync.
- `current_run` is the serve half's. `dbt_catalog_environment` passes that run to the
  build half, which today asks BigQuery's own marker.
- The build half has no `publish`, no `marts` views and no `_MB_SERVED_RUN` marker.
  `serving` and `marts` are not created in BigQuery.
- The object is not a `ReplayPublication`: DuckDB's own served history decides, as on
  `duckdb`.
- Two places in the serve half learn that a mart may be built elsewhere.
  `refuse_marts_outside_the_lake` expects each mart at the build half's database and
  schema. The empty views before a first publish read the mart contract's types,
  which are BigQuery's names (`int64`, `float64`, `string`, `datetime`); they go
  through D6's type table.

### D3. A run starts from the served run's incremental marts

An incremental mart must add to what is served, not to what the last run left
behind. Otherwise a run whose tests failed, or one that was rolled back, stays in
the numbers. `duckdb` gets this by restoring the served catalog before every build
(D3 of the marts spec). Here:

- Before dbt builds, `prepare_lake` copies each `incremental` mart from the served
  run's dataset, `marts__<served>`, into this run's `marts__<run>`, with a BigQuery
  copy job. dbt then finds the table and adds to it.
- Marts that are full tables are not copied. dbt rebuilds them. A build of part of the
  project copies each one it leaves out (D10).
- With `full_refresh`, or for a mart the served generation does not hold, nothing is
  copied and dbt builds the mart in full. A mart whose own config says
  `full_refresh: false` is copied under `full_refresh` too, because dbt then adds to it.
- With nothing served and no run ever published, nothing is copied. **With nothing served
  though runs were published, the run refuses** when the project has an incremental mart:
  a volume of the server is new or not mounted, and the datasets of the published runs
  may hold the only copy of the old rows. They stay until another run is published. The
  refusal names the dataset and the marts to save before a `full_refresh`.
- **A missing table refuses.** When the served generation holds a mart that is
  `incremental` now and `marts__<served>` has no such table, the run refuses with
  `build.served_mart_missing`, naming the mart. Building it in full without a word would
  drop every row its sources no longer hold and then publish the result. The way on is a
  person's choice: restore the table, or `{"full_refresh": true}`, which builds every
  incremental model from nothing. When a partial build leaves out a full table that is
  missing, no row is at stake, so the refusal says to build that mart too. A chain asks
  about incremental marts before it loads anything, for a commit
  that has a recorded build. No project is parsed by then, and the served run's says
  nothing: the new commit may be the change that no longer needs the table. So a new
  commit loads once before `prepare_lake`, which always asks with the parsed project,
  refuses.
- **A dataset somebody else was let into refuses as that**, with `publish_foreign_marts`.
  Taking the entry out loses nothing, so the refusal names no rebuild.
- A copy job that fails stops the run before dbt starts.

This refusal is what a project meets when it moves from `duckdb` to `bigquery`, when
someone deletes a dataset, and when a server is restored to a run whose dataset is
gone. The runbook, `docs/operations/serving-state.md`, has a line for each.

The schema macro, the labels, the ownership checks and the names stay as they are, so
no project file changes.

**Why a copy and not a clone.** A clone stores only what differs and looks like the
obvious choice. BigQuery allows [a chain of at most three clones and
snapshots](https://docs.cloud.google.com/bigquery/quotas), and a run that clones the
run before it adds one link each time, so the build would fail within a week. A copy
is an independent table.

**What it costs.** Storage for all marts of each kept run: at the
[list price](https://cloud.google.com/bigquery/pricing) of about $0.023 per GiB and
month, 1 TiB of them kept four times is about $94 a month. One fixed dataset with
snapshots would store less, but it needs a reset after every failed or rolled-back
run and a new schema macro in every project. Revisit when a project's kept copies
cost more than its queries.

### D4. The copy runs after the tests, into a freshly restored lake

After dbt's build and tests pass, and before `policy_tag_lineage` and publish:

1. `lake_restore` is today's `lake_prepare`, and copies every file back from the served
   generation, not only those that are missing. A project's code can write the build
   volume, and a mart that is copied in part no longer overwrites what it changed there.
2. `lake_count`, a new step, counts the restored lake's rows by partition, for the marts
   that may be copied in part (D5). It gets no credential, as the other `lake_` steps. A
   run without such a mart does not start it.
3. `marts_copy`, a new step, writes what changed into the lake (D5). A run in which no
   mart changed does not start it.
4. `lake_maintain`, today's step, compacts it.

On `duckdb`, `lake_prepare` runs before dbt. Here the restore runs after, for two reasons: a
failed build costs the server nothing, and no project code runs between the restore
and the seal.

The protocol's `fill_lake(context, manifest_path)` takes the place of `maintain_lake`, which
`duckdb` runs under that name. `prepare_lake` gets the project as dbt parsed it and the
nodes it will build, so every warehouse has the `dbt select` step, and records the served
run it copied from. `fill_lake` refuses when the lake would be restored from another.

**The step.** `marts_copy` is a child of the step identity under `python -I`, like the
lake steps: core code only, no project code, no dbt. It opens the lake with the lake
step's settings, the pinned extension, a locked configuration and the session time zone
UTC, and writes all marts in one transaction.

**Its environment.** It is a step of kind `dbt_build`, as the lake steps are, so the
recorded kinds do not change. A step of that kind receives every `DBT_ENV_SECRET_*` the
project declares, except where its name starts with `lake_`. `marts_copy` gets a complete
list of its own instead, so a secret added later does not reach it. The `lake_` steps
still get none.

It reads the owner credential from a pipe, as the sync worker does, and never from its
environment: it runs as the same user as dbt and dlt, and a project process left behind
could read that. The supervisor ends every process of the step identity before it
restores the lake, and refuses to go on if one is left.

**The daily allowance.** `monitor_child` follows dbt and dlt by the jobs they submit,
and refuses any other program but the `dbt select` step's. No monitor is asked for on
`lake_*` and `marts_copy`. Before `marts_copy` reads, it reserves each mart's bytes in the
same ledger, and at least the 10 MiB that BigQuery bills a query for. So the project's
daily limit covers it and refuses it with `warehouse_budget_exhausted`. The copy jobs of D3 process no query bytes and are not
counted.

**When the copy fails**, the run fails with a `StepRefusal` or `StepFailed`, which
transform catches, so the model and test records are kept. The served generation stays.
dbt's build did pass, and `record_failed_build` looks only at builds that failed, so it
would leave what those rows may hold unrecorded, and a later run could flag columns
that hold nothing. It therefore also judges a passed build whose copy or lake step
failed, which transform marks `lake_failed` on the build's step.

**Its time limit** is four hours, or the time its bytes take at 10 MiB per second where
that is more.

### D5. The copy is incremental where the mart has a date

The rule a project has to know is short: **a mart that is `incremental` and partitioned by
a date is copied by its changed partitions. Every other mart is copied whole.**

| Mart in this run | What is read |
|---|---|
| `incremental`, partitioned by a date or time column, same columns as served | the partitions that changed |
| everything else: a full `table`, no date partition, new, built in full, or other columns, types or partitioning than the served lake's | all of it |

The copy step warns about a mart over 1 GiB that it copies whole, and names the two config
keys that change it. `mb check` cannot: it does not know a mart's size.

**Which date.** The partition column is the row's own date, such as the order date or
`created_at`. It says where a row lives. It does not have to say when the row changed,
because BigQuery keeps that per partition. Filtering on a date column instead was
considered:

- `created_at` finds new rows and misses every later change to an old one;
- `updated_at` finds changes and misses deleted rows, and a model has to carry it through
  every join, where a change in a joined table does not move it;
- unless the table is partitioned or clustered by that column, BigQuery scans every row to
  answer the filter.

A partition's record in BigQuery covers new, changed and deleted rows, whatever the model
does. The price is that one changed row reads its whole partition again. If a project's
changes spread thinly over many partitions, an `updated_at` column with a `unique_key`, or
BigQuery's
[`CHANGES`](https://docs.cloud.google.com/bigquery/docs/change-history) function, would read
less. That waits for a project that needs it.

**How a changed partition is found.** Three readings are compared, each a row count per
partition, with BigQuery's modified time and logical bytes where it has them:

1. the restored lake, which is what is served;
2. BigQuery's table right after D3's copy job, from `INFORMATION_SCHEMA.PARTITIONS`;
3. the same table after dbt's tests.

Readings 2 and 3 are one query each, over the run's dataset, for the marts that D3 copied.
Each may bill 100 MiB and reserves that of the day's allowance, not the
project's cap for a query. Reading 1 also says how the lake holds the mart: its columns,
types, partitioning and sort keys. It is taken before the limits are checked, so it cannot
come from the step that holds the credential.

A partition is read when 2 and 3 differ in any value, which means this run wrote it, or
when 1 and 2 differ in rows, which means the lake and BigQuery had drifted apart. A mart
with `partition_expiration_days` does that. All three values are compared because Google
says of the modified time that ["Modifications that involve record deletions might not be
reflected"](https://docs.cloud.google.com/bigquery/docs/information-schema-partitions). No
state is kept between runs.

For a changed partition, the lake's rows in its range are deleted and the partition's
rows inserted. For one that is gone, they are deleted. Rows with no date (`__NULL__`)
are a partition like any other. If the partition of out-of-range dates changed
(`__UNPARTITIONED__`), the mart is read in full. Partition bounds are UTC, as BigQuery's
are. A partition that is empty in BigQuery and in the lake needs nothing: a `merge` that
matches nothing leaves one.

**In doubt the mart is read in full**, and the step's record says why:

- it is new, built in full, or no `incremental` mart with a date partition;
- the lake holds it with other columns, column order, types, partitioning or sort keys;
- the partitions of reading 3 do not add up to the table's own number of rows;
- the table changed after its newest partition did, and after this run started from it;
- a partition has an id the core does not know;
- it changed in more than 500 separate ranges of dates. Neighbouring partitions are one
  range. A query takes 1 MB of text, and a range names its column twice.

**A record that is late.** The view is in preview, and Google's page promises nothing
about how soon it shows a write. Of its sibling `TABLE_STORAGE` it says that updates are
["typically delayed by a few seconds to a few
minutes"](https://docs.cloud.google.com/bigquery/docs/information-schema-table-storage). A
late record of an update that keeps the number of rows would leave the old value served.
So the table's own time is compared too: a write gives the table and each partition it
touches the same time. A table that is newer than all its partitions is read in full. On
23 December 2026 the trial made 35 writes, an update, a delete, an insert, a `merge` or a
whole day replaced, and read the view right after each. It showed every one at once, and
the newest partition had the table's time to the millisecond. A change of the table's
description moves the table's time alone, so a mart with dbt's `persist_docs` is read in
full on every run that changes its description or writes it again. So is one whose last
write only deletes whole partitions, since a partition that is gone has no time. What stays
open is a record that shows a run's last write and not an earlier one: the old value of the
earlier one would be served. The trial wrote two partitions in turn 8 times and never saw it.

The decision is one function over the three readings that reads nothing itself
(`warehouses/changed_partitions.py`). The query's condition and the lake's `delete` are
written from the same ranges, as `column >= start and column < end` with the edges as
parameters.

**`require_partition_filter`.** BigQuery
[refuses a query](https://docs.cloud.google.com/bigquery/docs/querying-partitioned-tables#require_a_partition_filter_in_queries)
of such a table without a condition on its partition column. A full read then says
`column >= <the type's first value> or column is null`, which every row meets. A mart with
the option that is partitioned by a number or by load time is refused with
`copy.plan_refused` before anything is reserved.

After the writes, each mart's row count in the lake must equal BigQuery's. If a mart that
was copied by its partitions does not, it is read in full once, within D8's limit, and
those bytes are reserved before they are read. If it still does not, or if it was copied
whole, the step refuses with `copy.rows_differ` and the transaction is dropped. A second
read of a mart that was copied whole would prove nothing: only this run writes the
dataset.

The step checks every mart and names all that differ. The full read is a second
`marts_copy`, over the lake as it was restored, so the other marts are read again too. The
second plan is reserved whole, and both plans together fit `max_copy_bytes_per_run`, or it
does not start. There is no third. The first step is recorded as failed.

A query may bill what was reserved for its mart and no more. If BigQuery refuses the
query of changed partitions for that, and the project's own cap leaves room for the whole
mart, every mart copied by its partitions is read in full
in that same second step: the condition does not keep BigQuery to the partitions, and the
next run would meet the same refusal.

**In the lake**, a mart that is partitioned in BigQuery is partitioned by month, or by
year when BigQuery's is by year. Every mart is sorted by its `sorted_by`, else by its
partition column and `cluster_by`. A changed day then rewrites one month's file, and
publish links the other files as it does today.

### D6. Column types

The step creates each lake table from BigQuery's own schema through one table in the
core. It never takes a type from the data.

| BigQuery | Lake |
|---|---|
| `INT64`, `FLOAT64`, `BOOL`, `STRING`, `BYTES`, `DATE`, `TIME` | `BIGINT`, `DOUBLE`, `BOOLEAN`, `VARCHAR`, `BLOB`, `DATE`, `TIME` |
| `DATETIME` | `TIMESTAMP` |
| `TIMESTAMP` | `TIMESTAMP WITH TIME ZONE` |
| `NUMERIC` | `DECIMAL(38, 9)` |
| `NUMERIC(p, s)` | `DECIMAL(p, s)` |
| `JSON` | `JSON` |
| `ARRAY` of one of these | a list of it |
| `BIGNUMERIC`, `STRUCT`, `RANGE`, `INTERVAL`, `GEOGRAPHY`, an array of a `STRUCT` | refused |

`mb check` reads the types in the mart contracts and refuses these before a run spends
anything, naming the column and the cast to use. The step refuses them again.
`BIGNUMERIC` has to be refused and not converted: DuckDB 1.5.6 cannot read its 256-bit
form at all, so the cast belongs in the model.

### D7. One query per mart, its result streamed

**Decision.** Each mart is read with one query. Google's Python client then streams the
result table through the Storage Read API as Arrow batches, compressed, and DuckDB writes
them into the lake. The query names the columns, and for a mart with changed partitions
the ranges of days that changed (D5). BigQuery runs the queries of the next four marts
while DuckDB writes one: a submitted job runs by itself, and none is submitted twice. After
a failure the submitted ones end within their own deadline and byte cap, and were reserved.
There is one route, with no bucket and no
setting that chooses between routes.

**What was measured**, on 23 December 2026, with the e-commerce example built in BigQuery
and read from a laptop in Europe into a fresh DuckLake. The first table is four marts,
1.1 million rows and 143 MiB, four at a time (the extension reads one after another):

| Route | Time | Peak memory |
|---|---:|---:|
| Storage Read API on the table | 2.4 s | 491 MiB |
| the same, written by dlt | 3.8 s | 643 MiB |
| extract job to a bucket, then download | 4.0 s | 391 MiB |
| **query, result through the Storage Read API** | **4.8 s** | **538 MiB** |
| DuckDB's community `bigquery` extension | 5.3 s | 493 MiB |
| `tabledata.list` | 22.5 s | 1,566 MiB |
| query, result over the REST API | 32.8 s | 983 MiB |

The second is one mart of 83,000 rows in 1,096 day partitions. This is the shape D5 asks
projects to use:

| Route | Time |
|---|---:|
| Storage Read API on the table | 20 to 36 s: one stream however many are asked for, one small batch per day |
| extract job to a bucket | 4.8 s, and then 1,096 files to download |
| **query, result through the Storage Read API** | **2.8 to 4.1 s** |

Reading the table itself wins the first race and loses the second badly. The query is
close to the fastest in both. All 29 marts, 4.3 million rows and 668 MiB, took 17.9
seconds and 1,072 MiB of memory. These are single runs on a shared laptop: they rank the
routes, and phase 5 measures the chosen one on a server.

**What it costs.** Google's [pricing page](https://cloud.google.com/bigquery/pricing), read
the same day:

- The query is billed like any other: $6.25 per TiB scanned, 1 TiB a month free. 50 GiB a
  night is about $3 a month after the free part, or $9 without it.
- "Bytes scanned as part of reads from temporary tables are free", and a query's result is
  a temporary table.
- "You are not charged for data extraction or data transfer when accessing query results
  in the Google Cloud console, BigQuery API, or any other clients".

The page's table for the Storage Read API also lists transfer from result tables as free,
but under the heading "within Google Cloud". Whether that holds for a server elsewhere is
read from the trial's bill. If it does not, transfer is about $0.12 per GiB sent, and the
rows were sent at a quarter of their logical size.

**The other routes** cost more or do less. Reading tables directly pays for transfer. A
bucket needs a second permission, a lifecycle rule and cleanup, and refuses `JSON` columns
in Parquet. The extension is not Google's or DuckDB's own and would run in the step that
holds the credential.

**Not with dlt.** dlt loads every source into BigQuery, and it could write the lake too: all
marts took 20.7 seconds with parallel reads. It was tried for D5's changed days, with
`merge` and the date as `merge_key`. A day whose rows were all deleted in BigQuery sends no
rows, so dlt left that day's 162 orders in the lake. The same days, deleted and inserted
in one transaction, were right. dlt also writes tables of its own and a staging schema
into the lake that publish checks, and commits each table by itself.

A stack that runs inside Google Cloud, in the dataset's location, pays for no transfer.

### D8. A limit on what one run copies

`max_copy_bytes_per_run` counts the logical bytes of the partitions and tables the run
is about to read, from table metadata, before it reads a row. Over it, the step refuses
with `copy.over_limit`, naming the largest marts and their bytes. The default is
50 GiB, the bounds are 1 GiB and 10 TiB, and `stack.yml` owns it. At the speed D7 measured,
50 GiB takes about 23 minutes.

The bytes that copy queries scan are billed like dbt's own.
`max_bytes_billed_per_query` bounds each of them, and the project's daily limit counts
them (D4).

A mart with nothing changed counts nothing and runs no query.

The step also watches the build disk floor, as the build does, and checks before it
starts that the lake's disk has room for the bytes it will write.

### D9. Retention and rollback

- **Rollback** is DuckDB's and touches nothing in BigQuery. The next run copies its
  incremental marts from the dataset of the run that is then served.
- **Retention.** A `marts__<run>` dataset is dropped when its run is neither a kept
  generation nor the served one. The checks of today apply: the name, the labels, the
  owner and the lock. A dry run lists them. A failed run's dataset goes the same way.
- **When.** Twice: in `prune_published`, after the sealed generations, and in
  `prepare_lake`, before D3's copies. The prune job is a chain's last, so a chain that
  fails each night never reaches it, and each failed run would leave one more copy of
  every incremental mart.
- **When the server is behind.** After a restore from an older backup, or with a new
  volume, the server does not serve the run that was published last. Every published
  run's dataset then stays until the next publish: one may hold the only copy of rows.
  The dataset of a run that the app database does not know stays until a person deletes
  it: the database came from a backup, and the run may be the newest one published.
- **Whose.** Today's labels and owner say "a Metrics Book run", not whose. Two stacks
  with one service account and project, such as a laptop beside production, would each
  see the other's datasets as leftovers and delete them. The labels gain an installation
  id, made once and kept in the app database, and only datasets with this
  installation's id are dropped or copied from. A restored copy of the app database has
  the same id, so the docs say that it must not use the same BigQuery project.

### D10. Serving from a cloud warehouse is removed

It goes on this branch and first, not later: two ways to serve would each need a
real-account run, a security review and docs. The code is deleted, not switched off or
kept behind a setting, and so are its tests, fixtures, schema entries, refusal codes and
shipped copies.

| Goes | Stays |
|---|---|
| In `bigquery.py`: the `marts` views, the served marker, their switch and rollback, the reader's grants and login, `explain` for anfra's SQL, the anfra data source | login of the owner, dlt's destination, dbt's target, run datasets with labels and owner checks, their deletion, prune, orphaned keys, the byte cap and the budget ledger |
| In `snowflake.py`: the staged schema and its swap, the marker, the reader's role checks, the anfra data source | the same build half as BigQuery's, for D12 |
| `compose.warehouse_gateway.yml`, `warehouse_gateway.py`, the relay, their check, their copies in the shipped assets and the example | |
| The two reader secrets, and the cloud part of `anfra_render.sh` that writes a reader credential | the script's other work: its scratch folder, and removing cloud variables from anfra's environment |
| The step that reconciles a cloud marker, and the marker's part of `run_schemas.py` | the run datasets' names, and `replay_publications` where the catalog reads history |

**The break is complete when** `git grep` finds none of these outside the changelog, the
migration, dated specs and decision history: `warehouse_gateway`, `warehouse_relay`,
`reader_service_account`, `extra_outbound_hosts`, `_MB_SERVED_RUN`, `MARTS__STAGED__`,
`WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON`, `WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY`. A
test in the fast suite holds it.

**Security tests (rule 13).** Some of these parts have security tests. None is deleted
to make the change pass. For each one the pull request names either the test it was
ported to, or the removed code that was its only subject, and the security reviewer
agrees to the list. New tests take the place of the boundary: no BigQuery or Snowflake
variable, file or host reaches anfra, and no container outside `jobs` can use the
owner's credential.

**What works, compared with today's `bigquery`:**

| | |
|---|---|
| Queries, pages, reports, agents | DuckDB, as on `duckdb` |
| Syncs | allowed: they read the sealed generation, as on `duckdb`. Refused today |
| Building part of a project | works, as on `duckdb`, except that no run leaves out a view of a mart |
| An edit that shows at once (`records_refresh`) | off: each save would start a billed build. The next chain serves it |
| Previews and profiles of models | none at first, as today |
| `mbr bench` | refused, as today |
| Backups | the server's as on `duckdb`. The sealed generation holds the marts; raw data in BigQuery is not backed up |

**Building part of a project.** A run with `select` or `exclude` differs from a whole one in
these points:

- **The run's dataset gets every mart.** `prepare_lake` copies each served mart the run
  does not build, full tables too, beside the incremental ones it adds to. A model it
  builds may read one, and the next run starts from this dataset. Copy jobs are free. Each
  kept run then stores a full set of marts, so D3's figure counts all of them.
- **The lake gets only what the run built**, by dbt's own answer before the build. A mart
  that was left out stays in the restored lake as it was served: no query, no bytes, and
  no reading of its partitions.
- **A mart that was never served** refuses before dbt with `partial_build_mart_unserved`.
  `duckdb` finds that after the build. A served one without its table refuses as D3 says.
- **A view of a mart is never left out.** Its SQL names `marts__<run>` of the run that made
  it. It would answer from an older run, and with an error once that dataset is dropped. The
  run refuses before dbt with `partial_build_view_skipped`, naming what to add. The same goes
  for a function and for a materialization the core does not know. An ephemeral model has
  no name, so what reads one names what it reads. The rule has no exception for a view that
  no model reads: a person or an exposure may read it in BigQuery. A table, an incremental model, a snapshot and a seed hold rows and no name. A
  test's stored failures can be a view, which nothing else in the project can read. A view
  that reads only such a view names that one, which stays the same, and may be left out.
- **No run, whole or partial, has a materialized view of a mart.** dbt refreshes one that
  is there: it compares its options and never its SQL, so the view would keep the first
  run's dataset even when it is built. One that reads a mart through a plain view counts
  too. Every run refuses it before dbt with `project.unusable` and says to make it a view
  or a table. One that reads no mart is fine.
- **A view that the project now makes as something else is a view until it is built.** So a
  partial run asks BigQuery which of the models it leaves out are views there, and refuses
  one that the project makes a table or a materialized view. The manifest of an earlier run
  may be missing. A function whose SQL changed is refused when it is left out, as a view is,
  on `duckdb` too.
- **Two answers of dbt must agree.** The marts that dbt built, by its results, are those it
  said it would build. The copy goes by the one, and tags, tests and freshness by the other,
  so a run where they differ is refused before the copy, a whole run too.
- **`state:` selectors compare a mart without its run.** dbt compares the configured schema,
  not the rendered one, so `state:modified` calls no mart changed because its dataset has
  another name. The core's own comparison does look at the name in the warehouse, so
  `baseline.py` gives the marts of an earlier manifest the dataset of this run first.
- **Every dataset of a model, seed or snapshot that the run reads is checked**, and not only
  those it builds in: a staging table left as it was is read as an earlier run left it, so
  nobody else may be able to write there. A raw dataset is checked when a run loads into it.

No warehouse refuses a partial build any more, so `refuse_partial_build` is gone from the
protocol. `records_refresh` asks `refuse_build_per_save`, which refuses with the code
`partial_build_unsupported` where a build is billed.

### D15. The `postgres` warehouse is removed

Postgres stays as the app database, beside DuckDB, as today. It stops being a place to
build and serve marts. The types are `duckdb`, `bigquery` and, once built, `snowflake`.

| Goes | Stays |
|---|---|
| `warehouses/postgres.py`, its extra, dbt target, profile stand-in, SQL dialect in the checks, sample builds and `mbr bench` on it | the app database, its roles, backups and restore |
| The warehouse database and its roles in `stack/postgres/init`: owner, reader, publisher, diagnostics and benchmark owner; their secrets, provisioning and `activate_sender` part | the sync grant and result roles, which live in the app database, and an empty `warehouse_export_reader`, below |
| The Railway target: `mb build --target railway`, the baked data source, the `railway` image stages, their tests and docs | the compose, Dokploy and Coolify deployments |
| Traits that only told `postgres` apart: `sync_reader_role`, `railway_target`, `builds_in_stack`, and the build's share of Postgres in `mb sizing` | |

**One role stays as a name.** The migration `0038_reverse_etl.sql` stops unless
`warehouse_export_reader` exists, and a historic migration is never edited. The init scripts
keep making the role: no login, no password, no membership and no right on any database. A
security test holds that.

**Railway goes with it** because its services share no disk: its target requires
`warehouse.type: postgres`, and DuckDB's marts are files that `jobs` writes and anfra
reads.

**Rule 11 changes.** It has every end-to-end test pass on `duckdb` and `postgres`. It
becomes: no code outside `stack/runner/warehouses/` knows which warehouse builds, and
every end-to-end test whose subject passes through warehouse code passes on `duckdb`,
and on `bigquery` against the emulator where the build half is its subject. A test that ran
on both keeps its `duckdb` case. A security test that ran only on `postgres` follows
D10's rule.

**An existing `postgres` project** gets no conversion of its data. `mb upgrade` sets
`type: duckdb`, removes the settings, and lists for the agent any
model SQL that only Postgres accepts. The next chain loads from the sources and builds
everything. The upgrade note says two things first: rows that no source still holds are
lost unless they are exported before the upgrade, and the old warehouse database is left
in place for a person to drop.

**The old secret names go by a person's hand, before the new version starts.** `mb upgrade`
removes none. Under `sops` they go before the build: `mb check` and `mb build` refuse a
stored name the manifest does not have. `mb upgrade` reads the names, never a value, and
lists each with its container and its `mb secrets remove` command. The commit before the
upgrade keeps the encrypted files for going back. Under Infisical they go just before the
deploy, because the old version needs them if it restarts and the new anfra does not start
with one. Under `env`, `mb secrets provision` runs again first: the old Compose override
still asks for each name. The databases, their roles and the cloud accounts go later, once
the new version serves. The empty `warehouse` and `warehouse_benchmark` databases exist on a
`duckdb` deployment too, so that step is every project's.

### D16. Moving from a cloud warehouse to DuckDB alone

A project that no longer needs BigQuery can drop it, without a gap in serving and without
loading its sources again. The design does most of it. The marts are already in the
server's lake, and a build on `duckdb` starts from the served catalog, so incremental
marts keep their history and rollback reaches the runs from before the move.

What is left in BigQuery alone is what no later run can make again: the raw data, dlt's
own tables with each pipeline's position, and dbt's snapshots. One new job copies those.
Everything else about the move uses what exists:

| Step | With |
|---|---|
| Which models DuckDB does not accept | a chain in the development stack, on a branch with `type: duckdb`. `mb check` names BigQuery's `partition_by` |
| Whether the server can take the builds | `mb sizing` |
| Copy what only BigQuery holds | **new:** `mbr run copy_raw` in `jobs`, while the type is still `bigquery` |
| Switch | the reviewed pull request with `type: duckdb` and the changed SQL |
| Whether a number moved | `mb verify-baseline` before the merge, `mb verify` after the first chain on `duckdb` |
| The way back | `mb ops rollback` for the marts, a revert for the code, before the third run on `duckdb` |

An earlier version of this section had a command of its own, `mb ops move-warehouse`, with
`--plan` and a `--compare` that built the branch without publishing it. A chain in the
development stack and `mb verify` answer the same two questions, so neither is built. What is given up: a wrong
number is found just after the switch, and not before it. `mb verify` compares almost
exactly, so it also lists amounts that moved only in their last decimals. The guide says
to read the two values it prints.

**The job.** `mbr run copy_raw` runs on the host, like `mbr run chain`, under the same
build lock. `--args '{"plan": true}'` lists each table with its rows and bytes and what
reading them costs, and copies nothing.

- **What.** Every `raw_` dataset, without the ones dlt stages a merge in, and the
  snapshots that the served run's manifest names. Each dataset must pass D9's checks, or
  the job refuses. Never a mart, a staging or an intermediate model: the first run on
  `duckdb` builds those.
- **Where.** Into the build file. `store: lake` is refused on `bigquery`, so no pipeline
  has it. A snapshot keeps its schema. One without a schema of its own is in `public` on
  BigQuery and goes into `main`, which is where dbt looks for it on `duckdb`.
- **Types.** dlt makes the raw tables from its own stored schema with its `duckdb`
  destination, in a database in memory, and the step makes the same columns. Its next load
  finds the tables it would have made. A table or column that the stored schema does not
  have refuses by name. A snapshot's tables take their types as the marts do. A
  `BIGNUMERIC` is read as text, which DuckDB can turn into a decimal of up to 38 digits.
  Where a type may not hold every value, each value is compared with what was written.
- **How.** D7's reader, with the same credential handling, in one step for each dataset.
  Each table is made, written, counted against BigQuery's rows and recorded in one
  transaction. A job that stopped goes on with the tables that are left when it is run
  again. `{"again": true}` starts over.
- **What counts as copied.** A table that is on record, that BigQuery has not changed
  since, and that still has as many rows in the build file. A table that was only copied
  once is not enough: loads go on after a job that stopped, and an old copy of a table
  beside a newer position would lose the rows between them for good. For the same reason
  each pipeline's position is copied after its rows.
- **What it never replaces.** Rows in the build file that it did not put there, or that
  changed since, such as those of a project that was on `duckdb` before. It refuses with
  `copy.raw_in_use`, and `{"again": true}` replaces them.
- **Limits.** The daily warehouse limit counts it (D4). `max_copy_bytes_per_run` does not
  apply: that is for a run on a schedule, and here a person has read the plan. The free
  space on the build disk is checked first, for the bytes the plan names.
- **Between the copy and the switch** no run in BigQuery may be served. Its newest rows
  would be in the marts and not in the copied raw tables. The first load on `duckdb` brings
  them again under new load ids, and a mart that adds what a load brought would hold them
  twice. The first chain and transform on `duckdb` therefore refuse with
  `copy.raw_outdated`, before anything loads, when the served run was built in the cloud
  and no whole copy came after it. A copy that stopped later counts against it, because it
  leaves raw tables half replaced: `copy_raw` records a step before it writes.
  `{"full_refresh": true}` without a selection passes, as it adds to no old row. After
  half a copy it does not: the rows are there and dlt's position is not, so a load would
  bring them twice. A person deletes the build file first. Where a
  mart sets `full_refresh: false` it does add, so the build refuses there, once dbt has
  parsed the project.
- **After the switch** each pipeline continues from the copied position. A source without a
  cursor is loaded whole, as on every run.
- **Types of money.** A mart built in BigQuery has `DECIMAL(38, 9)` where the model gives
  less on `duckdb`. dbt's own strategies cast into it. The template's `changed_rows` lets
  that column stay, because it holds every narrower amount.
- **What starts again.** An incremental model that is no mart is built from the raw rows.
  The plan names each one.

The BigQuery datasets and the key are left for a person to delete.

To keep this simple later, two things hold from the start: no core file format, page,
metric or report names BigQuery, and a new template model is written so that both
dialects accept it.

The other way, from `duckdb` to `bigquery`, starts with `{"full_refresh": true}` (D3). A
project whose sources no longer hold its history needs its served marts loaded into
BigQuery first. That is not in this branch.

### D11. Fewer credentials and less network

- anfra gets no cloud credential, no gateway, no relay and no route out. It reads
  files, as on `duckdb`.
- One service account remains, the owner's, and only `jobs` holds it. It needs one project
  role, BigQuery User: it creates datasets, owns the ones it creates, runs queries and
  opens read sessions. That role alone loaded, built, copied and dropped everything in the
  trial. It reads no rows in a dataset it did not create, which needs BigQuery Data Viewer
  on that dataset. It does see the names of every dataset and table in the project, so the
  guide asks for a Google Cloud project that holds nothing else.
- The core creates every dataset it uses, dlt's raw ones and dbt's `staging` and
  `intermediate` included, with an access list that names only the owner. A dataset made
  without one can be read by every Viewer of the project, and raw data holds personal data
  before any mask. Before it copies from a dataset or builds into one, the core compares
  the whole access list. Today's `dataset_owned` compares only the `OWNER` entries, so a
  foreign reader or writer passes.
- `jobs` already has a route out. The copy adds the host `bigquerystorage.googleapis.com`.
- The rule that a cloud warehouse cannot start with the `env` or `infisical` provider
  exists because no launcher injects anfra's reader credential
  (`docs/decisions/anfra.md`). That credential is gone, and so is the rule.

### D12. Snowflake next, on the same two halves

`fill_lake` works against a small reader that a build half supplies: list the marts
with their columns and sizes, copy the served incremental marts, say what changed, and
stream rows as Arrow. BigQuery's is the first. Snowflake's is a module of its own and
needs no change to the lake side.

Until it is built, `mb check` and the runner refuse `type: snowflake`, and the docs say
"planned". That is a step back in name only: its serving path never ran against a real
account, and D10 removes it.

Snowflake has no user-visible partitions with modified times, so D5's comparison does
not carry over. Its first version copies whole marts, and a cheaper way is a design of
its own. Nothing here was checked against Snowflake.

### D13. Status until it is proven

`bigquery` was "early access, not yet supported" until the evidence rule of
`docs/decisions/warehouses.md` was met: a recorded real-account run of this setup. That
run passed on 24 December 2026, so it is supported. The guide says what the run did not
show: a server, and a mart of many gigabytes.

### D14. The guides, the docs and both sites change with it

The pages that describe the old way are rewritten on this branch, and reach `main` with
the code, so no released version is described wrongly. The message is one sentence:
build in your cloud warehouse, serve from your own server, and a question never costs
a query.

| Where | What changes |
|---|---|
| A new guide, `guides/cloud-warehouse.md` in `apps/docs` | Setting it up from start to end, and moving off it again (D16): when to choose it, the Google Cloud project and roles, the secret, `stack.yml`, `partition_by` and `incremental` for large marts, the first run, what it costs, and what each refusal means |
| `deploy/warehouses.md`, `reference/warehouse-settings.md` | Rewritten: one way, its settings, limits and retention. No gateway, reader or view switch |
| `concepts/how-it-works.md`, `concepts/how-it-grows.md` | The data path with a cloud build. How it grows: "transforms outgrow the server" now has an answer |
| `guides/operating.md`, `guides/upgrading.md`, `guides/workspace-settings.md` | Rollback and retention, the upgrade note, what the daily limit covers |
| `deploy/railway.md` | Deleted, with its links and its row in every list of targets |
| `deploy/vm.md`, `deploy/dokploy-coolify.md`, `deploy/index.md`, `quickstart.md`, `reference/cli/sync.md`, `integrations.md`, `faq.md`, `why.md` | The overlay, the `MARTS` warning, "syncs do not work here" and "the warehouse is a choice" go |
| `cost.mdx` and its data | The comparison with serving from a cloud warehouse stays: it is the case for this. It gains the cost of this setup, from D8 and measured in phase 5, each figure with its source |
| The site: `build/index`, `govern/server`, `ask/syncs`, `pricing`, `manifesto`, `lib/stack.ts`, the integrations data | The warehouse section shows build and serve as two places. The answers about BigQuery, Snowflake and syncs change |
| `README.md` | The warehouse paragraph, in step with the site |
| In-app help, `--help`, the block `mb init` writes, the shipped standards and `workflow.md` | Every line that names the old way |
| `docs/decisions/warehouses.md` | Rewritten around this setup. What was learned about views, markers and the schema swap goes with the code |
| The main spec's "The warehouse is a choice", `docs/operations/`, `docs/security/threat_model.md`, the `AGENTS.md` files | The same |

Snowflake is "planned" everywhere until D12 is built. `test_warehouse_status.py` lets the
site and the docs call a warehouse supported only with a recorded run (D13). The visual changes to the
site and the docs are checked at 1920, 1280, 768 and 375.

## What was tried

DuckDB 1.5.6, its `ducklake` extension and pyarrow 26.0.1, with made-up rows, on
23 December 2026:

- Every type D6 allows went into a lake table with the type shown, `JSON` and an array
  of decimals included. A 256-bit decimal was refused, also inside a cast.
- A mart of 90 days, partitioned by month: replacing its last two days in one
  transaction, then the maintain step's statements, rewrote one of three files. The
  other two kept their names, and no delete file was left. Rows and sums were right.
- A connection closed in the middle of a replacement left the table as it was.

In a real BigQuery project, the same day, with the e-commerce example at its full size:

- dlt loaded 829,679 rows in 89 seconds. dbt then built and tested the project, 506 nodes,
  in about a minute. It did not at first. What was wrong is fixed in the template:
  - `date_trunc` by week starts on a Sunday in BigQuery and a Monday in DuckDB, which gave
    a wrong unit cost without an error until a unit test compared it;
  - dividing `NUMERIC` keeps nine decimals, so a sum divided and multiplied again was off;
  - staging contracts named DuckDB's types, and three unit tests its casts.
- All 29 marts had the same row counts as the DuckDB build, and 21 were equal in every
  value. In eight, money differed in the last decimals: by at most 0.0007 on a row in the
  four compared row by row, and by 0.07 on a total of 12 million,
  because BigQuery's `NUMERIC` keeps nine decimals and DuckDB's contract four. A
  comparison of the two after a move (D16) therefore needs a tolerance for money.
- A table copy took 2 seconds and kept partitioning and clustering. The copy's partitions
  get a new modified time, so D5's second reading has to be taken after the copy.
- `INFORMATION_SCHEMA.PARTITIONS` showed every change: an updated row and a rewritten
  partition in the modified time alone, a deleted or added row in all three values, and
  a deleted day as a missing partition. A `merge` that matched nothing added an empty
  `__NULL__` partition and changed no other. Each reading is billed as 10 MiB.

- **What a query of partitions bills.** With the ranges as parameters BigQuery processed
  33,014 bytes, which is what the partitions' own record adds up to, for three days in two
  ranges and the rows without a date, beside a row dated 9999-12-31. The condition of a full
  read was accepted by a table with `require_partition_filter`.

Prices and quotas are from Google's pages, read the same day.

## What only a real account can prove

- D7's price, on a bill, and its speed from a server.
- The whole stack on a Linux server. A first chain and its questions have run there.
- What reading the partitions of very many marts bills, against its limit of 100 MiB. For
  seven marts it billed 10 MiB a reading, the least BigQuery bills.

## What the real account showed

`stack/e2e_real/test_build_and_copy.py` passed on 23 December 2026, with the e-commerce
example at scale 0.02 and nine marts of the test's own. It took
49 minutes and billed 17 GiB in all. After each run every served mart was
compared with the run's dataset, value by value, and each time all were equal. Figures are of
two passing runs, before and after the change of the copies.

- **Whole runs.** 520 dbt nodes took 3 minutes, against 9 seconds on DuckDB: BigQuery starts a
  job for each. Such a run billed 5.4 GiB, nearly all of it the least of 10 MiB for each
  query. Copying 38 marts, 63 MB, took 50 seconds and billed 411 MiB.
- **Against a build on DuckDB.** 29 of the 38 marts were equal in every value. In the other
  nine an amount differed by at most 0.0004, for the reason above.
- **Changed partitions.** dbt's own `merge`, `insert_overwrite`, also with
  `copy_partitions: true`, `microbatch` and a mart that deletes a day itself were each read by their
  changed partitions, and so was a mart whose old partitions had expired. A night with
  nothing new read 87 of the 6,859 bytes of a merged mart.
- **dbt's `grants` make a mart be read in full on every run**, as `persist_docs` does: they
  move the table's time past its partitions'.
- **Part of the project.** The other marts were found by the models that read them. Copying
  37 or 38 of them one at a time took 64 to 85 seconds, of a run whose build took 5 to 10. They are
  now copied as many at a time as dbt has threads: 23 to 30 seconds with four.
- **A lost answer.** One run of seven ended in its first load: BigQuery left one question about a
  running job unanswered, and the job monitor took that for a failure. It now asks again, for up
  to 30 seconds. At least 3,800 questions afterwards were all answered.
- **The whole stack.** `stack/e2e_real/test_real_account.py` passed on 24 December 2026, in
  Docker on a laptop, with the example at scale 0.1. A chain took 6 to 8 minutes and billed
  6.1 GiB. anfra, which has no route to Google and no key, gave the recorded answer to all
  120 golden questions, and BigQuery billed nothing for them. 110 answers were equal to the last
  decimal. In the other ten an amount differed by less than a millionth of itself. A second chain
  with other data changed the answers, and a rollback brought the first ones back in 7 seconds.
- A failed test, a rollback, the refusal of a dataset somebody was let into, BigQuery's own
  refusal over `maximum_bytes_billed` and pruning did what D3, D8 and D9 say. A materialized
  view whose base view dbt replaced had the right rows after both runs.

BigQuery also said what unusual work is billed, asked on its own on 24 December. A failed query
has no billed number and costs nothing. A cancelled query, one past its deadline, and a
script that failed or was cancelled after a billed step each have their number at once.

- **The move to DuckDB (D16).** On 24 December 2026, at scale 0.1, 29 raw tables and one
  snapshot table with 249,510 rows were copied and billed 307 MB. Every value was equal.
  The first chain on `duckdb` passed all 521 nodes. A source with a cursor loaded the one
  new event and no other, the snapshot kept its history, and no amount in the shop's marts
  differed by more than 0.0006. A rollback then served the last run from BigQuery. It
  passed twice, the second time on commit `2be9f921`. The first attempt had failed: the
  shop's largest mart refused BigQuery's type for money.

- **App feeds.** On 26 December 2026 a feed was loaded five times into BigQuery and into a DuckDB
  file, on commit `1a1deb5e`: whole, with new, changed and deleted rows, without a change, from a
  state that was no longer the last, and whole again. Each time both tables held what the app
  held. The run also passed the first and the changed chain. It then reached its limit
  of 60 minutes in the move to DuckDB, which had passed on 24 December, so that step was not
  proven again. It billed 12.0 GiB. The first run took 29 minutes on that server, where it
  had taken 10 on 24 December.
- **A Linux server.** On 26 December the whole stack ran on one, on commit `05afeca3`: a chain
  took 13 minutes and billed 6.1 GiB, and 119 of the 120 golden questions got the recorded
  answer. The api refused the last one, which it does on `duckdb` too, and the test ended there. The
  question is now two. The second chain and the rollback have not run on a server with BigQuery.

The first test last ran whole with the side by side copies, but before the test's marts declared
their types and before the fixes of 24 December. The second passed twice, the last time on
commit `0c08bdb9`.

The two tests also found faults that no stand-in had, each fixed with a test. Under a daily
warehouse limit the first load could not settle, because BigQuery gives a query that failed
no billed bytes. And dlt asked for `NUMERIC(38, 2)`, which BigQuery does not have.
The catalog refused every project with a `microbatch` model, on `duckdb` too. `mb ops bench`
was refused without its reason.

The tests' emulator, `bigquery-emulator`, documents the Storage Read API for Python
clients. Whether version 0.8.1 also has copy jobs and `INFORMATION_SCHEMA.PARTITIONS`
is tried first in phase 2. What it lacks is covered by the fake driver and listed here
as unproven.

## Plan

Each phase is reviewed on the feature branch before the next one starts.

1. **Delete the old ways.** D10's removals and its `git grep` test, then D15's, D1's
   settings and the format migration. At the end `duckdb` passes as before, and
   `bigquery` and `snowflake` are refused with a message that says why.
2. **Build there, serve here**, for BigQuery: D2, D3, D4, D6, D7, D8, D9 and D11, with
   whole-mart copies. At the end a chain on a fake or emulated BigQuery loads, builds,
   copies, publishes, answers through anfra and rolls back.
3. **Incremental copies**, D5.
4. **Building part of a project**, D10. Built on 23 December 2026.
5. **The real account.** `stack/e2e_real` is rewritten for this setup, on 23 December
   2026. `test_build_and_copy.py` needs no Docker and carries the detail;
   `test_real_account.py` runs the whole stack. Both passed by 24 December 2026.
   A maintainer runs both, or asks an agent to (`docs/agents/checking.md`). They need a
   disposable BigQuery project with billing on, a service account with D11's roles, and a
   budget. What they disprove is fixed before the merge.
6. **Guides, docs and sites**, D14. The reference pages are written in the phase that
   changes what they describe; the new guide, the cost page and the site come here, with
   phase 5's figures.
7. **The move to DuckDB alone**, D16.
8. **The merge.** One pull request to `main`, when a maintainer says so.

The parts of phase 5 that need no code came first ("What was tried"), and phase 2 is built
on what they showed.

Snowflake's half is not in this branch.

`main` is merged into the branch at the start of each phase. One change is expected
there: `publish()` gets a `replace_served` argument in every adapter.

## What a security review must cover

- The new holder of the owner credential, `marts_copy`: core code only, no secret in
  its arguments, output or errors, none of the project's dbt secrets, and no `lake_`
  step gets it.
- Names and types from BigQuery reach SQL only through D6's table and quoted
  identifiers, and a partition id only as a parsed date bound as a parameter.
- That publish trusts the lake no more than today: the step runs as the step identity,
  so the catalog is still untrusted input to the supervisor.
- That no cloud secret reaches anfra, and that removing the gateway, the relay and the
  reader leaves nothing that assumed them. The list of security tests in D10.
- That dataset deletion cannot reach a dataset without the core's name, labels, owner
  and installation id, or the served run's.
- That a policy tag or masked column behaves as on `duckdb`: lineage reads BigQuery's
  SQL, and the masking proofs read DuckDB's.
- `docs/security/threat_model.md` and the outbound list in `docs/security/agents.md`
  name the copy, and three risks that stay:
  - Whoever can write a kept run dataset can change a later number. D5 compares the lake
    with BigQuery by row counts, so a value changed between runs is not noticed, and is
    served when its partition is next read.
  - A query's result stays in a temporary table for about a day, with the values of masked
    columns in it. Only the owner's account can read it.
  - BigQuery's record of the partitions could show a run's last write and not an earlier
    one, whose old value would then be served (D5).

## Tests

On real Postgres, a real DuckLake and real dbt where dbt runs:

- D1: each reader gets the right one of the two; the migration removes the settings and
  the overlay, and leaves a project that passes `mb check --all`.
- D10 and D15: `duckdb` behaves as before the removals, and a `postgres` project upgrades
  to one that passes `mb check --all`.
- D16: a project with a pipeline, an incremental mart and a rollback moves from BigQuery to
  DuckDB. Its pages answer throughout, a source with a cursor loads no row twice, a dbt
  snapshot keeps its history, and `mb verify` finds a mart that was changed on purpose.
- A chain with an incremental mart, twice: the second run adds to the first, and copies
  only what changed.
- After a failed test, a failed copy and a rollback, the next run starts from the served
  rows and none of the others.
- A copy killed before, during and after its transaction leaves the served generation
  answering, and the next run passes.
- Each row of D5's table, a partition that only lost rows, one that is gone, and one that
  is in the lake but expired in BigQuery.
- A served incremental mart without its table refuses before anything loads, and passes
  with `full_refresh`.
- A build of part of the project serves each mart it left out as before and asks no query of
  it, its dataset holds every served mart, and each refusal of D10 comes before dbt starts.
- A failed copy in a project with policy tags leaves the next run no extra flags.
- A server clock and `TZ` outside UTC change nothing.
- Column and policy tag lineage run their full set of cases on `duckdb` and on `bigquery`,
  because BigQuery's SQL is then what decides a tag.
- A dataset with a foreign reader or writer is refused before anything is read from it or
  built into it, and a raw dataset the core made has the owner alone in its access list.
- `marts_copy` has no credential in its environment, and does not start while a process of
  a project step is alive.
- Each type of D6 with a null, and each refused one, in `mb check` and in the step.
- `copy.over_limit`, `copy.rows_differ` and a spent daily limit refuse before anything is
  published, the first and the last before a row is read.
- Retention keeps what D9 says, runs when chains keep failing, and never drops another
  installation's dataset.
- Security tests for each point above.

On a real BigQuery account, run by a maintainer:

- Every mart of the shop template, and one mart for each kind of incremental build, equals
  the same project built on `duckdb`, by value. An amount that differs only because
  BigQuery keeps nine decimals and DuckDB four is named in the evidence with its gap.
- After each of the runs that follow (changed rows, no change, part of the project,
  `state:modified+`, after a failed test, after a rollback), every served mart equals the
  run's own dataset, by value.
- A failed test and a left-out view of a mart change nothing that is served. A query over
  the byte cap and a dataset with another reader are refused. Prune drops the datasets of
  runs that are gone and no other.
- Written down and not asserted: which marts were read by partitions and why the others
  were not, what each step billed and took, and what a materialized view answers after the
  view under it was replaced.
- Through compose, the golden questions are answered without a billed byte, and neither a
  cloud variable nor a network with a way out reaches anfra.

The same steps run without an account on a stand-in, in `stack/e2e_real/test_stand_in.py`.

## When this stops being right

- A project's marts no longer fit the server's disk, or a night's changes no longer
  copy in time. Then read an open table format in place, or grow the serving side.
- dlt replaces a partition that has become empty. Then the step can go.
- A project changes a few rows in many partitions each night. Then D5 reads changed rows.
- Google charges for the transfer of query results, and it costs a project more than a
  bucket would. Then an extract job to a bucket is worth its setup.
- BigQuery lifts the limit on clone chains. Then D3 clones and stores less.
- anfra or DuckDB reads BigQuery storage directly at a price that does not grow with
  the number of questions.
