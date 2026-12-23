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
  an emulator cover it. **No part has run against a real account.**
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
    export_bucket: example-copies         # optional, D7
```

Two settings go: `reader_service_account` and `extra_outbound_hosts`. Nothing reads
BigQuery for a page any more. `max_copy_bytes_per_run`, `export_bucket` and the `duckdb` warehouse's
`export_max_bytes` are new here, all optional.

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
| Build half | `dlt_loader_file_format`, `dlt_destination`, `dlt_read_destination`, `source_tables`, `sql_dialect`, `dbt_target`, `dbt_catalog_target`, `dbt_environment`, `explain_model`, `orphaned_keys`, `plan_prune`, `apply_prune` |
| Build half, which refuses or answers nothing as today | `dlt_lake_destination`, `refuse_unsafe_raw_lake`, `refuse_moved_raw`, `refuse_unsafe_build_file`, `refuse_partial_build`, `read_model_previews`, `defined_functions`, `profile_model`, `benchmark_environment`, `benchmark_size_bytes` |
| Serve half | `publish`, `rollback`, `rollback_target`, `current_run`, `prepare_serving`, `create_unpublished_views`, `serving_catalog_missing`, `read_published`, `explain`, `build_disks`, `clear_stale_build`, `remove_stale_staging`, `engine_limit_mib`, `refuse_unbuilt_marts`, and the two of `ServesTables`, `tables_wanted` and `write_tables` |
| Its own | `type`, `bind_run` (binds both), `monitor_child` (D4), `prepare_lake` (D3), `fill_lake` (D4), `maintain_lake` (nothing: `fill_lake` runs that step), `prune_published` (D9), `storage` (both halves' parts), `dbt_catalog_environment`, `refuse_unreadable_served_generation` (the serve half's, then D3's check) |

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
- Marts that are full tables are not copied. dbt rebuilds them.
- With `full_refresh`, with nothing served, or for a mart the served generation does not
  hold, nothing is copied and dbt builds the mart in full.
- **A missing table refuses.** When the served generation holds a mart that is
  `incremental` now and `marts__<served>` has no such table, the run refuses with
  `build.served_mart_missing`, naming the mart. Building it in full without a word would
  drop every row its sources no longer hold and then publish the result. The way on is a
  person's choice: `{"full_refresh": true}`. A chain asks this before it loads
  anything.
- A copy job that fails stops the run before dbt starts.

This refusal is what a project meets when it moves from `duckdb` to `bigquery`, when
someone deletes a dataset, and when a server is restored to a run whose dataset is
gone. The runbook has a line for each.

The schema macro, the labels, the ownership checks and the names stay as they are, so
no project file changes.

**Why a copy and not a clone.** A clone stores only what differs and looks like the
obvious choice. BigQuery allows [a chain of at most three clones and
snapshots](https://docs.cloud.google.com/bigquery/quotas), and a run that clones the
run before it adds one link each time, so the build would fail within a week. A copy
is an independent table.

**What it costs.** Storage for each kept run's incremental marts: at the
[list price](https://cloud.google.com/bigquery/pricing) of about $0.023 per GiB and
month, 1 TiB of them kept four times is about $94 a month. One fixed dataset with
snapshots would store less, but it needs a reset after every failed or rolled-back
run and a new schema macro in every project. Revisit when a project's kept copies
cost more than its queries.

### D4. The copy runs after the tests, into a freshly restored lake

After dbt's build and tests pass, and before `policy_tag_lineage` and publish:

1. `lake_prepare`, today's step, restores the lake from the served generation.
2. `marts_copy`, a new step, writes the marts into it (D5).
3. `lake_maintain`, today's step, compacts it.

On `duckdb`, `lake_prepare` runs before dbt. Here it runs after, for two reasons: a
failed build costs the server nothing, and no project code runs between the restore
and the seal.

The protocol gains `fill_lake(context, manifest)`, called where transform calls
`maintain_lake` today; the other warehouses keep their behaviour. `prepare_lake` records
the served run it copied from, and `fill_lake` refuses when the lake would be restored
from another.

**The step.** `marts_copy` is a child of the step identity under `python -I`, like the
lake steps: core code only, no project code, no dbt. It opens the lake with the lake
step's settings, the pinned extension, a locked configuration and the session time zone
UTC, and writes all marts in one transaction.

**Its environment.** It is a step of kind `dbt_build`, as the lake steps are, so the
recorded kinds do not change. A step of that kind receives every `DBT_ENV_SECRET_*` the
project declares, except where its name starts with `lake_`. `marts_copy` becomes the
second exception, by name: it gets the owner credential and nothing else that is
secret. The `lake_` steps still get none.

**The daily allowance.** `monitor_child` follows dbt and dlt by the jobs they submit,
and refuses any other program. The new object asks for no monitor on `lake_*` and
`marts_copy`. `marts_copy` reserves the bytes it is about to read in the same ledger
before it reads, so the project's daily limit covers it and refuses it with
`warehouse_budget_exhausted`. The copy jobs of D3 process no query bytes and are not
counted.

**When the copy fails**, the run fails with a `StepRefusal` or `StepFailed`, which
transform catches, so the model and test records are kept. The served generation stays.
dbt's build did pass, and `record_failed_build` looks only at builds that failed, so it
would leave what those rows may hold unrecorded, and a later run could flag columns
that hold nothing. It therefore also judges a passed build whose copy or lake step
failed.

### D5. The copy is incremental: a run reads what changed

No mart is read in full on every run because of how it is built. For each mart the step
finds the smallest part that changed, reads that part, and leaves the rest of the
restored lake as it is:

| Mart in this run | How the change is found | What is read |
|---|---|---|
| `incremental`, partitioned by a date or time column | three free metadata readings, below | the changed partitions |
| `incremental` with a `unique_key`, not partitioned | BigQuery's `CHANGES` function, from D3's copy job to the end of the tests | the changed rows |
| a full `table`, partitioned by a date or time column | a fingerprint per partition | the partitions whose fingerprint changed |
| a full `table`, not partitioned | one fingerprint | nothing if it is the same, else all of it |
| any mart under 256 MiB whose rows may have changed | not asked | all of it |
| new, built in full, or with other columns, types or partitioning than the served lake's | nothing to compare with | all of it |
| partitioned by an integer range or by ingestion time | treated as not partitioned | as its row above |

**The three readings** are a row count per partition, with BigQuery's modified time and
logical bytes where it has them:

1. the restored lake, which is what is served;
2. BigQuery's table right after D3's copy job, from `INFORMATION_SCHEMA.PARTITIONS`;
3. the same table after dbt's tests.

A partition is read when 2 and 3 differ in any value, which means this run wrote it, or
when 1 and 2 differ in rows, which means the lake and BigQuery had drifted apart. A mart
with `partition_expiration_days` does that. All three values are compared because Google
says of the modified time that ["Modifications that involve record deletions might not be
reflected"](https://docs.cloud.google.com/bigquery/docs/information-schema-partitions).

**Changed rows.** Google describes
[`CHANGES`](https://docs.cloud.google.com/bigquery/docs/change-history) as a way to keep a
copy outside BigQuery. D3 turns `enable_change_history` on for the copied table before
dbt runs. In the lake, every key that `CHANGES` returns is deleted, and the last row of
each key that still exists is inserted. It does not work across multi-statement
transactions or for more than a day; then, and for a mart without a `unique_key`, the
mart counts as not partitioned and is compared by fingerprint.

**Fingerprints.** One query per mart returns, per partition, the row count and a hash of
all rows that does not depend on their order. Each run writes its own into
`marts__<run>._mb_copied`, so the next run compares with the served run's, and the record
is dropped with the dataset it describes. The query scans the table once, which costs
the same as reading it (D7), and saves the transfer, the time and the rewrite of the
lake.

For a changed partition, the lake's rows in its range are deleted and the partition's
rows inserted. For one that is gone, they are deleted. Rows with no date (`__NULL__`)
are a partition like any other. If the partition of out-of-range dates changed
(`__UNPARTITIONED__`), the mart is read in full. Partition bounds are UTC, as BigQuery's
are.

After the writes, each mart's row count in the lake must equal BigQuery's. If it does
not, that mart is read in full once, within D8's limit. If it still does not, the step
refuses with `copy.rows_differ` and the transaction is dropped.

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

### D7. Query results by default, a bucket for large copies

There are four ways to get a table out of BigQuery, and they are billed differently. The
prices are from Google's pages for
[BigQuery](https://cloud.google.com/bigquery/pricing) and
[Cloud Storage](https://cloud.google.com/storage/pricing), for a server outside Google
Cloud in Europe or North America:

| Route | Reading | Leaving Google | Limits |
|---|---|---|---|
| **Query results** over the BigQuery API | $6.25 per TiB scanned, 1 TiB a month free | not charged | 3.7 GB a minute per project, 7.5 GB in the `eu` and `us` multi-regions; 10 GB compressed per result; JSON on the wire |
| **Extract job** to a Cloud Storage bucket, then download | free, up to 50 TiB a day | $0.12 per GiB of the file | a bucket in the dataset's location; no `JSON` columns in Parquet |
| **Storage Read API** | $1.10 per TiB after 300 TiB a month free | $0.12 per GiB | Google points here for more throughput than the quota above; Arrow, which can be compressed |
| **`tabledata.list`** | not a query | the pages do not say | the same quota as query results |

Google's words on the first are: "You are not charged for data extraction or data
transfer when accessing query results in the Google Cloud console, BigQuery API, or any
other clients". Some third-party pages say otherwise and cite nothing, so the trial below
reads it from a real bill.

For 50 GiB of logical data copied each night, 1,500 GiB in a month:

| Route | As logical bytes | If files are a quarter of that |
|---|---:|---:|
| Query results | $9 | $9 |
| Extract job and download | not sent this way | $45 |
| Storage Read API | $175 | $45 |

The quarter is an assumption to show the effect of compression, not a measurement.

**Decision:**

- **Query results are the default.** They are the cheapest by far, and need no bucket and
  no extra permission. Each changed partition is one query with the columns named, so
  BigQuery scans only that partition. The rows arrive as Arrow batches from Google's
  client and go straight into DuckDB.
- **`export_bucket` is an optional setting** for large copies: a first load, a full
  rebuild, or a mart whose result passes 10 GB compressed. With it, reads over 10 GiB in a
  run go through an extract job to Parquet with ZSTD, and the server downloads the files.
  A `JSON` column makes that mart use `EXPORT DATA`, which is billed as a query. The step
  deletes its files after the copy, and the docs set a one-day lifecycle rule on the
  bucket for what a crash leaves. Without the setting, a result that is too large refuses
  with `copy.needs_bucket`.
- **The Storage Read API is not used.** It pays for the transfer without needing less of
  it, and a large copy has the bucket.

**This is measured before it is built.** The first thing done in the real account is to
read the same tables through all four routes from a server outside Google Cloud, and to
record time, bytes sent, memory and the billed SKUs. The default is the cheapest route
that copies 10 GiB in under 15 minutes. If the bill shows a transfer charge for query
results, the bucket becomes the default.

A stack that runs inside Google Cloud, in the dataset's location, pays for no transfer on
any route.

**Not with dlt.** The marts spec expected dlt here. Version 1.31.0 cannot replace one
partition or apply changed rows by D5's comparison, and its DuckLake destination adds
dlt's own tables to the marts' lake. dlt still loads every source.

### D8. A limit on what one run copies

`max_copy_bytes_per_run` counts the logical bytes of the partitions and tables the run
is about to read, from table metadata, before it reads a row. Over it, the step refuses
with `copy.over_limit`, naming the largest marts and their bytes. The default is
50 GiB, the bounds are 1 GiB and 10 TiB, and `stack.yml` owns it. The trial of D7 checks
the default: at the quota above, 50 GiB of query results take at least 7 minutes in a
multi-region and 14 in a region.

The bytes that fingerprints and copy queries scan are billed like dbt's own.
`max_bytes_billed_per_query` bounds each of them, and the project's daily limit counts
them (D4).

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
| Building part of a project | refused at first, as today; phase 4 |
| An edit that shows at once (`records_refresh`) | off, also after phase 4: each save would start a billed build. The next chain serves it |
| Previews and profiles of models | none at first, as today |
| `mbr bench` | refused, as today |
| Backups | the server's as on `duckdb`. The sealed generation holds the marts; raw data in BigQuery is not backed up |

Building part of a project needs the marts a run skips in its dataset, because another
model may read them. Phase 4 copies those too. `records_refresh` asks
`refuse_partial_build` today, so phase 4 gives it a question of its own.

### D15. The `postgres` warehouse is removed

Postgres stays as the app database, beside DuckDB, as today. It stops being a place to
build and serve marts. The types are `duckdb`, `bigquery` and, once built, `snowflake`.

| Goes | Stays |
|---|---|
| `warehouses/postgres.py`, its extra, dbt target, profile stand-in, SQL dialect in the checks, sample builds and `mbr bench` on it | the app database, its roles, backups and restore |
| The warehouse database and its roles in `stack/postgres/init`: owner, reader, publisher and `warehouse_export_reader`; their secrets, provisioning and `activate_sender` part | the sync grant and result roles, which live in the app database |
| The Railway target: `mb build --target railway`, the baked data source, the `railway` image stages, their tests and docs | the compose, Dokploy and Coolify deployments |
| Traits that only told `postgres` apart: `sync_reader_role`, `railway_target`, `builds_in_stack`, and the build's share of Postgres in `mb sizing` | |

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
`type: duckdb`, removes the settings and the secrets' names, and lists for the agent any
model SQL that only Postgres accepts. The next chain loads from the sources and builds
everything. The upgrade note says two things first: rows that no source still holds are
lost unless they are exported before the upgrade, and the old warehouse database is left
in place for a person to drop.

### D16. Moving from a cloud warehouse to DuckDB alone

A project that no longer needs BigQuery can drop it, without a gap in serving and
without loading its sources again. Most of the move is done by the design: the marts are
already in the server's lake, and a build on `duckdb` starts from the served catalog. The
incremental marts therefore keep their history, the pages keep answering, and rollback
reaches the runs from before the move.

Three things are left, and `mb ops move-warehouse --to duckdb` does or lists them:

1. **`--plan`** changes nothing. It lists the raw datasets with their bytes and what
   reading them costs, every model whose SQL DuckDB does not accept, the config keys that
   have another name there, and whether the server has the memory and disk for the builds
   (`mb sizing`).
2. **Raw data** is copied with D7's reader into the build file, or into the raw lake where
   the pipeline says `store: lake`. dlt's own tables go with it, so each pipeline goes on
   from its last cursor. A stopped copy continues with the next table.
3. **SQL.** The agent rewrites the models that `--plan` lists, on a branch. The shipped
   macros in `portable_sql.sql` already cover both.

**A trial build proves it.** `--compare` builds the branch on DuckDB from the copied raw
data, publishes nothing, and compares each mart with the served one: rows, and the sum of
every numeric column. The switch is then one line, `type: duckdb`, in a reviewed pull
request. The BigQuery datasets and the key are left for a person to delete.

To keep this simple later, two things hold from the start: no core file format, page,
metric or report names BigQuery, and a new template model is written so that both
dialects accept it.

The other way, from `duckdb` to `bigquery`, starts with `{"full_refresh": true}` (D3). A
project whose sources no longer hold its history needs its served marts loaded into
BigQuery first. That is not in this branch.

### D11. Fewer credentials and less network

- anfra gets no cloud credential, no gateway, no relay and no route out. It reads
  files, as on `duckdb`.
- One service account remains, the owner's, and only `jobs` holds it. It needs the
  project roles BigQuery Data Editor and BigQuery Job User, and with `export_bucket`,
  Storage Object Admin on that one bucket.
- `jobs` already has a route out. With `export_bucket` the copy adds the host
  `storage.googleapis.com`.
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

`bigquery` stays "early access, not yet supported". It becomes supported by the
evidence rule of `docs/decisions/warehouses.md`: a recorded real-account run of this
setup.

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

Snowflake is "planned" everywhere until D12 is built, and BigQuery "early access" until
D13's run. `test_warehouse_status.py` keeps the site to that. The visual changes to the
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

Prices, quotas and API behaviour are from Google's pages, read the same day. They also say
that a table copy within a location is free, and that it keeps partitioning and
clustering.

## What only a real account can prove

- Login, dlt load, dbt build and the copy, from end to end.
- That D5's comparison sees each of dbt's strategies (`merge`, `insert_overwrite`,
  `microbatch`), a delete alone, and nothing on an untouched partition.
- That `CHANGES` works on a table made by a copy job, right after dbt's merge.
- D7's prices, on a bill, and its four routes compared.
- The roles in D11, and no more than them.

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
3. **Incremental copies**, D5: changed partitions, then fingerprints, then changed rows.
4. **Building part of a project**, D10.
5. **The real account.** `stack/e2e_real` is rewritten for this setup. A maintainer runs
   it. It needs a disposable BigQuery project with billing on, a service account with
   D11's roles, and a budget. What it disproves is fixed before the merge.
6. **Guides, docs and sites**, D14. The reference pages are written in the phase that
   changes what they describe; the new guide, the cost page and the site come here, with
   phase 5's figures.
7. **The move to DuckDB alone**, D16.
8. **The merge.** One pull request to `main`, when a maintainer says so.

The parts of phase 5 that need no code come first, as soon as an account exists: D7's four
routes, and what copy jobs, `INFORMATION_SCHEMA.PARTITIONS` and `CHANGES` do. Phase 2 is
built on what they show.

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
  name the copy.

## Tests

On real Postgres, a real DuckLake and real dbt where dbt runs:

- D1: each reader gets the right one of the two; the migration removes the settings and
  the overlay, and leaves a project that passes `mb check --all`.
- D10 and D15: `duckdb` behaves as before the removals, and a `postgres` project upgrades
  to one that passes `mb check --all`.
- D16: a project with a pipeline, an incremental mart and a rollback moves from BigQuery to
  DuckDB. Its pages answer throughout, no source row is loaded twice, and `--compare` finds
  a mart that was changed on purpose.
- An unchanged full table is not copied again, and a changed row in a mart without
  partitions is copied alone.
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
- A failed copy in a project with policy tags leaves the next run no extra flags.
- A server clock and `TZ` outside UTC change nothing.
- Each type of D6 with a null, and each refused one, in `mb check` and in the step.
- `copy.over_limit`, `copy.rows_differ` and a spent daily limit refuse before anything is
  published, the first and the last before a row is read.
- Retention keeps what D9 says, runs when chains keep failing, and never drops another
  installation's dataset.
- Security tests for each point above.

## When this stops being right

- A project's marts no longer fit the server's disk, or a night's changes no longer
  copy in time. Then read an open table format in place, or grow the serving side.
- dlt copies tables between destinations by partition or by changed rows. Then the step can
  go.
- Google starts to charge for the transfer of query results. Then the bucket is the
  default.
- BigQuery lifts the limit on clone chains. Then D3 clones and stores less.
- anfra or DuckDB reads BigQuery storage directly at a price that does not grow with
  the number of questions.
