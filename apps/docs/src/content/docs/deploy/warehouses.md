---
title: Warehouses
description: DuckDB serves every project. BigQuery can build the marts, in early access. Snowflake is planned.
---

DuckDB serves every project. Pages, reports, syncs and agent questions read DuckDB files on your own server. `warehouse.type` says only where dbt builds.

| `warehouse.type` | dbt builds in | Status |
|---|---|---|
| `duckdb` | DuckDB, on your server | The default. A new project has it |
| `bigquery` | BigQuery | Early access, not yet supported |
| `snowflake` | Snowflake | Planned. `mb check` refuses it |

```yaml
warehouse:
  type: duckdb
  settings: {}
```

Postgres is the app database. It holds sign-in, the audit log, the catalog index and the job queue, and no marts.

## Build in BigQuery

BigQuery loads your sources and transforms them. The finished marts are copied to DuckDB on your server, and DuckDB serves them. A question is answered on your server, so BigQuery does not bill it.

**Early access:** BigQuery is not yet supported. No recorded run against a real account proves this setup.

**Every run copies every mart whole.** Incremental copies are not built yet, so each run reads all the rows of every mart from BigQuery, also of a mart that dbt builds incrementally.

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

- Use a Google Cloud project that holds nothing else. The role below shows the names of every dataset and table in it.
- Make one service account and give it one role on that project: BigQuery User. It creates datasets, owns what it creates, runs queries and opens read sessions.
- It reads no rows in a dataset that it did not create.
- Store its key as the one secret, `WAREHOUSE_BIGQUERY_CREDENTIALS_JSON`, with `mb secrets set`. Only `jobs` receives it, with every secrets provider. anfra holds no cloud credential and has no route out.
- `jobs` needs to reach BigQuery, including `bigquerystorage.googleapis.com` for the copy.

The core creates every dataset it uses, with an access list that names only this account. It refuses a dataset with anyone else in its access list, or that this installation did not make, with `publish_foreign_marts`.

**The core does not see access that Google Cloud gives on the whole project or on one table.** Someone with BigQuery Data Viewer or BigQuery Admin on the project can read every row, raw data and masked columns too. Give nobody such a role on this project.

### What a run does, in order

1. dlt loads your sources into BigQuery.
2. The run makes its own dataset, `marts__<run>`, and drops the run datasets that are no longer kept.
3. Each incremental mart of the served run is copied into the new dataset, so dbt can add to it.
4. dbt builds and tests in BigQuery.
5. The server's marts are restored from the served run, and every mart is copied from BigQuery into them, all of them or none.
6. Publish switches DuckDB to the new run.

A run that fails at any step leaves the served run answering. A rollback is DuckDB's and changes nothing in BigQuery.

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
| Building part of a project | A run with a selection is refused |
| A saved target or other record that shows at once | It shows after the next full run |
| Model previews and profiles | The catalog has none |
| `mb ops bench` | Refused. Run it on a `duckdb` copy of the project |
| A pipeline with `store: lake` | `mb check` refuses it |
| A mart column of type `BIGNUMERIC`, `STRUCT`, `RANGE`, `INTERVAL` or `GEOGRAPHY` | `mb check` refuses it with `copy.type_refused` and names the cast |

## Limits and retention

- `max_bytes_billed_per_query` bounds each query, the copy's queries too.
- `max_chain_runs_per_day` bounds the billable runs of a day. `mb check` refuses a schedule that plans more.
- `max_copy_bytes_per_run` bounds what one run copies. Over it, the run is refused with `copy.over_limit` before a row is read.
- BigQuery bills the queries that load, build and copy, and the storage of the datasets.

DuckDB keeps the served run and the earlier runs a rollback can go to, as on `duckdb`. A `marts__<run>` dataset is dropped when its run is no longer one of them, and so is a failed run's. The core drops only datasets that carry this installation's id.

**A restored copy of the app database must not use the same BigQuery project.** It has the same installation id, so it would treat the datasets of the running stack as its own and could drop them. Give it a Google Cloud project of its own.

## Snowflake

Snowflake is planned as a place to build. `mb check` refuses `warehouse.type: snowflake` with `warehouse.build_not_ready`.

See [the changelog](/docs/changelog/) for what each release adds.
