---
title: Warehouses
description: DuckDB serves every project. dbt builds the marts in DuckDB or in BigQuery. Snowflake is planned.
---

DuckDB serves every project. Pages, reports, syncs and agent questions read DuckDB files on your own server. `warehouse.type` says only where dbt builds.

| `warehouse.type` | dbt builds in | Status |
|---|---|---|
| `duckdb` | DuckDB, on your server | The default. A new project has it |
| `bigquery` | BigQuery | Supported. [Set it up](/docs/guides/cloud-warehouse/) |
| `snowflake` | Snowflake | Planned. `mb check` refuses it |

```yaml
warehouse:
  type: duckdb
  settings: {}
```

Postgres is the app database. It holds sign-in, the audit log, the catalog index and the job queue, and no marts.

## Build in BigQuery

BigQuery loads your sources and transforms them. The finished marts are copied to DuckDB on your server, and DuckDB serves them. A question is answered on your server, so BigQuery does not bill it.

[Build in BigQuery](/docs/guides/cloud-warehouse/) sets it up step by step, with when to choose it and what it costs. This page describes how it works.

```yaml
warehouse:
  type: bigquery
  settings:
    project: example-project
    location: EU
    max_bytes_billed_per_query: 107374182400
    max_chain_runs_per_day: 4
```

[Warehouse settings](/docs/reference/warehouse-settings/) has every setting with its bounds and default.

### The Google Cloud project, the account and the secret

- The Google Cloud project holds nothing else. The role below shows the names of every dataset and table in it.
- One service account has one role on that project: BigQuery User. It creates datasets, owns what it creates, runs queries and opens read sessions.
- It reads no rows in a dataset that it did not create.
- Its key is the one secret, `WAREHOUSE_BIGQUERY_CREDENTIALS_JSON`. Only `jobs` receives it, with every secrets provider. anfra holds no cloud credential and has no route out.
- `jobs` needs to reach BigQuery, including `bigquerystorage.googleapis.com` for the copy.

The core creates every dataset it uses, with an access list that names only this account. It refuses a dataset with anyone else in its access list, or that this installation did not make, with `publish_foreign_marts`.

**The core does not see access that Google Cloud gives on the whole project or on one table.** An Owner or Editor of the project, anyone with a BigQuery role that reads data, and anyone who may make a key for the service account can read every row, raw data and masked columns too. So can someone who has such a role on the folder or organisation above it. [Check who else can read the data](/docs/guides/cloud-warehouse/#check-who-else-can-read-the-data) has the commands.

### What a run does, in order

1. dlt loads your sources into BigQuery.
2. The run makes its own dataset, `marts__<run>`, and drops the run datasets that are no longer kept.
3. Each incremental mart of the served run is copied into the new dataset, so dbt can add to it.
4. dbt builds and tests in BigQuery.
5. The server's marts are restored from the served run, and what changed is copied from BigQuery into them, all of it or none.
6. Publish switches DuckDB to the new run.

A run that fails at any step leaves the served run answering. A rollback is DuckDB's and changes nothing in BigQuery.

### What a run copies

**A mart that is `incremental` and partitioned by a date or time column is copied by its changed partitions. Every other mart is copied whole, every run.** BigQuery bills the copy's queries for the bytes they read, at least 10 MiB for each mart it reads.

For a large mart, write both settings in the model:

```sql
{{ config(
    materialized="incremental",
    unique_key="order_id",
    on_schema_change="append_new_columns",
    partition_by={"field": "order_date", "data_type": "date", "granularity": "day"}
) }}
```

- **Partition by the row's own date**, such as the order date. It says where the row is stored. It does not have to say when the row changed: BigQuery records that for each partition, also when an old row is updated or deleted.
- **One changed row reads its whole partition again.** So let the model write only rows that are new or changed. A `merge` that writes old rows again, with the same values, makes each of their partitions count as changed.
- `hour`, `day`, `month` and `year` work, on a `DATE`, `DATETIME` or `TIMESTAMP` column. BigQuery cuts partitions in UTC.
- A mart is read whole the first time, after `full_refresh`, and when its columns, types, partitioning or sort keys changed. It is also read whole when it changed in more than 500 separate stretches of dates, or when a row dated before 1960 or after 2159 changed.
- **Leave dbt's `persist_docs` and `grants` off for a large mart.** They make dbt change the table's description or its access after the build. The copy cannot tell that from a write it has not seen, so it reads the mart whole, on every run.
- **Do not end a run with a delete of whole days.** A day that is gone leaves no trace in BigQuery's record, so the copy reads the mart whole. To keep only the last months, delete in a `pre_hook`, before the merge, or set `partition_expiration_days`.
- `require_partition_filter: true` works on a mart with such a partition. On a mart partitioned any other way the run is refused with `copy.plan_refused`, before BigQuery bills the copy. On a mart that a record type names as its entity, leave the setting off: the check for records without a row reads the whole mart, and BigQuery refuses it.

Two things look different from a build on `duckdb`. BigQuery's `NUMERIC` keeps nine decimals where the shop template keeps four on DuckDB, so a divided amount can differ in its last decimals. BigQuery stores a null array as an empty one, so the server gets an empty list.

After the copy, each mart must have as many rows on the server as in BigQuery. If a mart that was copied by its partitions has not, the run reads that mart whole, once. It does the same with every mart it would have copied by partitions when BigQuery would read more than those partitions for one of them. The run's list of steps then shows `marts_copy` twice, the first one failed. If the rows still differ, the run is refused with `copy.rows_differ` and the served run stays.

The `marts_copy` step records for each mart whether it was read whole or by partitions, how many bytes, and why it was read whole. A mart over 1 GiB that is read whole also gives a warning in the log of `jobs`.

### Build part of a project

A chain with `select` or `exclude` builds part of the project, as on `duckdb`: see [Build only what changed](/docs/guides/operating/#build-only-what-changed). BigQuery bills only the models the run builds, and only the marts among them are copied to the server. A mart the run leaves out stays on the server as it was served, and no query reads it.

- **Each run's dataset still holds every mart.** Before dbt starts, the run copies each served mart it leaves out into its own dataset, because a model it builds may read one, and because the next run starts from there. BigQuery's copy jobs are free. The storage is not: each kept run stores a full set of marts.
- **Build every view and function that reads a mart in the same run.** It names the dataset of the run that made it. A run that leaves one out is refused with `partial_build_view_skipped` before dbt starts, and the message names what to add. With many of them, `config.materialized:view` selects every view. So is a run that leaves out a model that was a view and is a table now, until a run has built it.
- **A mart that is served but has no table in BigQuery** refuses the run with `build.served_mart_missing`. Build that mart in the same run, or run the chain without `select` and `exclude`. For an `incremental` mart, read the next section first.

### When a run refuses to start over

A run adds to the served run's incremental marts. When it cannot, it refuses with `build.served_mart_missing`, so that no old row is lost without a word. It refuses before the load, or, for a new commit, before the build.

| Cause | What to do |
|---|---|
| The project moved from `duckdb` to `bigquery` | Run with `{"full_refresh": true}` |
| The BigQuery table or dataset was deleted | Restore it. BigQuery keeps it for seven days by default |
| The server's volumes are new or not mounted | Mount or restore them. The BigQuery datasets stay until another run is published. If a volume is gone for good, first copy the marts the message names into a dataset of your own |

`{"full_refresh": true}` is also the last way on in the other two cases. **It builds every incremental model from nothing. Rows that the sources no longer hold are then gone.** A mart with `full_refresh: false` in its config keeps its rows, so take that setting out first if its table is the missing one.

## What works and what does not yet

Loading, building, testing, publishing, rollback, pruning, syncs and every page work as on `duckdb`. These do not work yet on `bigquery`:

| Not yet | What happens |
|---|---|
| A saved target or other record that shows at once | It shows after the next chain that loads. A build for each save would be billed |
| A materialized view that reads a mart, also through a view | Every run is refused with `project.unusable`: dbt would keep it on an older run's marts. Make it a view or a table |
| A row preview or column profile of a view that joins tables, reads another view, or groups, sums or ranks a large table | The catalog has none, unless [the profiling limits](/docs/reference/warehouse-settings/#warehouse-resources) allow it |
| A row preview of a column of type `STRUCT` | The column is left out, since one of its fields can be private. A model whose `model_previews` list names it has no preview |
| `mb ops bench` | Refused. Run it on a `duckdb` copy of the project |
| A pipeline with `store: lake` | `mb check` refuses it |
| A mart column of type `BIGNUMERIC`, `STRUCT`, `RANGE`, `INTERVAL` or `GEOGRAPHY` | `mb check` refuses it with `copy.type_refused` and names the cast |

## Limits and retention

- `max_bytes_billed_per_query` bounds each query of a build and of the copy. dlt's own queries, which load, are bounded only by the daily warehouse limit.
- `max_chain_runs_per_day` bounds the billable runs of a day. `mb check` refuses a schedule that plans more, and the app may start what the schedules leave. A run started on the server with `mbr run chain` is not stopped.
- `max_copy_bytes_per_run` bounds what one run copies: the changed partitions, and the whole of every other mart. Over it, the run is refused with `copy.over_limit` before a row is read. A second read of a mart counts too, and is refused before it starts.
- BigQuery bills the queries that load, build and copy, and the storage of the datasets.
- The daily warehouse limit under **Settings > System > Warehouse resources** bounds the bytes of a day, the checks after publish included. Once they are used, a load, build or copy is refused with `warehouse_budget_exhausted`. Pages, questions, publication and rollback go on.

DuckDB keeps the served run and the earlier runs a rollback can go to, as on `duckdb`. A `marts__<run>` dataset is dropped when its run is no longer one of them, and so is a failed run's. The core drops only datasets that carry this installation's id.

**A restored copy of the app database must not use the same BigQuery project.** It has the same installation id, so it would treat the datasets of the running stack as its own and could drop them. Give it a Google Cloud project of its own.

## Snowflake

Snowflake is planned as a place to build. `mb check` refuses `warehouse.type: snowflake` with `warehouse.build_not_ready`.

See [the changelog](/docs/changelog/) for what each release adds.
