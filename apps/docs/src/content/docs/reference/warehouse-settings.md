---
title: Warehouse settings
description: The settings of the duckdb and bigquery warehouses, their bounds and defaults, and the limits on the profiler.
---

`warehouse.type` in `stack.yml` says where dbt builds. DuckDB serves every project. [Warehouses](/docs/deploy/warehouses/) has what works on each type. `snowflake` is planned and `mb check` refuses it.

## duckdb

| Setting | Required | Bounds | Default |
|---|---|---|---|
| `export_max_bytes` | No | A positive number of bytes | 549755813888 (512 GiB) |

`export_max_bytes` caps the bytes one publish copies into the run's sealed folder: the lake's new files, and every file of a mart a sync reads. Files an earlier run already sealed are linked, not copied, and do not count.

Publish needs the bytes it copies plus 1 GiB free, and refuses while a build step is alive. These checks protect every served copy.

## bigquery

| Setting | Required | Bounds | Default |
|---|---|---|---|
| `project` | Yes | A Google Cloud project id | None |
| `location` | Yes | A BigQuery location, such as `EU` | None |
| `max_bytes_billed_per_query` | Yes | 1 to 9223372036854775807 bytes | None |
| `max_chain_runs_per_day` | Yes | 1 to 1440 | None |
| `max_copy_bytes_per_run` | No | 1073741824 (1 GiB) to 10995116277760 bytes (10 TiB) | 53687091200 (50 GiB) |
| `max_bytes_billed_per_preview` | No | 10485760 (10 MiB) to 1099511627776 bytes (1 TiB) | None: such a view has no preview |
| `job_timeout_seconds` | No | 1 to 3600 | 600 |
| `threads` | No | At least 1 | 4 |

- `max_bytes_billed_per_query`: BigQuery fails a query of a build or a copy that would bill more. dlt's own queries, which load, do not carry it: the daily warehouse limit bounds those.
- `max_chain_runs_per_day`: the billable runs of one UTC day. `mb check` refuses schedules that plan more. Runs started from the app or with `mb ops refresh` take what the schedules leave. A run started on the server with `mbr run chain` is not stopped.
- `max_copy_bytes_per_run`: the bytes of marts one run copies from BigQuery into DuckDB, counted from table metadata. It counts the changed partitions of a mart that is `incremental` and partitioned by a date, and the whole of every other mart. The first run and a `full_refresh` copy every mart whole, so allow for the size of all your marts. See [What a run copies](/docs/deploy/warehouses/#what-a-run-copies).
- `max_bytes_billed_per_preview`: what one row preview or column profile may bill, for a view that BigQuery has to read whole. That is a view that joins tables, or one that groups or sums more rows than a sample holds. Stored tables and other views need no setting. See [what previews cost](/docs/guides/cloud-warehouse/#what-previews-and-profiles-cost).
- `job_timeout_seconds`: the deadline of each BigQuery job, a slow model's too.
- `threads`: how many models dbt builds at once.

The one secret is `WAREHOUSE_BIGQUERY_CREDENTIALS_JSON`, the service account's key.

## Warehouse resources

Open **Settings > System > Warehouse resources**. On `duckdb` it sets the profiler's limits. The saved memory, thread and deadline limits apply to the profiler only. [Sizing](/docs/deploy/vm/#step-3) sets what builds and queries may use.

On `bigquery` it sets a daily limit in bytes, off by default. It counts what loads, builds, copies and the checks after publish bill in one UTC day, and 10 MiB for each preview or profile of a view. Once it is reached, Metrics Book stops the running job and refuses the next one until midnight. Pages, questions, publication and rollback read DuckDB, so the limit never stops them.
