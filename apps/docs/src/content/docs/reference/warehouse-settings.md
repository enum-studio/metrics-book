---
title: Warehouse settings
description: Early access cloud warehouse settings, deadlines and publish limits.
---

DuckDB and Postgres are the supported warehouse choices.

For DuckDB, `warehouse.settings.export_max_bytes` in `stack.yml` caps the bytes
one publish copies into the run's sealed folder: the lake's new files, and every
file of a mart a sync reads. Files an earlier run already sealed are linked, not
copied, and do not count. It defaults to 549755813888 bytes (512 GiB). Publish
needs the bytes it copies plus 1 GiB free and refuses while a build step is
alive. These checks protect every served copy.

BigQuery and Snowflake are in [early access, not yet supported](/docs/deploy/warehouses/). Each requires a real-account end-to-end run before that changes. See [the changelog](/docs/changelog/) for what exists today.

## Warehouse resources

Open **Settings → Warehouse resources** to set profiler limits for DuckDB or
daily allowances for the early access BigQuery and Snowflake adapters. DuckDB applies
its saved memory, thread and deadline limits only to the profiler.

The cloud allowance combines reserved capacity for supported statements with
provider-reported usage for monitored dbt and dlt jobs. The soft threshold
alerts through the configured monitoring receiver. At the observed hard limit,
after a day change or if monitoring fails, Metrics Book stops the local job and
requests cancellation of its tagged work. Warehouse reporting and cancellation
can lag, so usage can exceed the allowance. An invocation with unknown final
usage holds new covered work until recovery confirms its outcome.

The in-app allowance covers work attributed to Metrics Book. Configure native
BigQuery project quotas or Snowflake resource monitors for other warehouse work.
Interactive queries, publication and rollback pause under a configured budget.
Saved profiles remain available. Paid cloud profiling and real-account
enforcement still require verification before support.

## BigQuery

Set these under `warehouse.settings` in `stack.yml`. Secrets reach processes through environment variables, never settings.

| Setting | Meaning |
|---|---|
| `project` | Project holding the run datasets, `serving` state and served `marts` views. |
| `location` | Dataset location, such as `EU`. |
| `reader_service_account` | Reader email that receives access to `marts`. Run datasets authorize the `marts` dataset's views. |
| `max_bytes_billed_per_query` | Required positive signed 64-bit byte cap on wrapper queries and dbt queries. dlt queries are outside this cap. |
| `max_chain_runs_per_day` | Required peak number of scheduled billable jobs per UTC day, from 1 to 1440. Runs started by hand get what the busiest scheduled day leaves free. |
| `job_timeout_seconds` | Optional requested server job deadline and client timeout, from 1 to 3600 seconds. The default is 600. dbt receives the same execution timeout. Server deadline enforcement remains unproven until the real-account run. |
| `threads` | Optional positive dbt thread count. |

BigQuery replaces each served view separately and writes `_MB_SERVED_RUN` last. A query starting during publish or rollback can read two runs. Mixed views after a crash remain readable until the next switch. A writer that loses its lock can finish one flip. The switch-window duration has not been measured on a real account.

Publication history comes only from Postgres `run_step`. Before switching, publish reconciles a disagreeing served marker into that history. No independent warehouse history survives a Postgres restore. Restore before the next flip. Rollback can use only restored history and refuses missing run datasets.

Retention runs after the passed publish step is recorded. It keeps three runs plus the newest non-empty run, the served marker's run and the run just published. Cleanup failures are recorded separately and do not fail a landed publish. Only correctly named run datasets with Metrics Book labels and the configured owner ACL can be dropped. Labels record intent; they cannot prove ownership against a principal able to rewrite labels and ACLs. Real IAM must restrict dataset writers. Persisted ACLs and reader denial remain unproven until a real-account run.

## Schedule budgets

The schedule guard counts every scheduled job except the core's `noop` and `expire_query_results` jobs. Unknown project jobs count. It checks the busiest UTC day across all fourteen calendar types, covering every combination of month, date and weekday, including February 29. Results are cached and the guard enumerates days rather than every scheduled minute.

This guard covers schedules only. Runs started by hand get what its busiest day leaves free of `max_chain_runs_per_day`. It is not an account spending limit. Byte caps do not cover dlt, and actual BigQuery cap refusals, including caps below its 10 MB query minimum, still need the real-account run.

## Snowflake

The early access Snowflake path serves `MARTS` through a schema swap.
Do not create `MARTS` by hand.
Its marker identifies what is served, while passed non-bench publish and rollback
steps in Postgres are the only publication history.
Publish records marts and whether the run is empty in its step detail.
Before switching, it records any marker disagreement as a reconciled publish or
rollback step.
Retention follows the recorded publish; a failed drop warns without failing the
passed publish.

After a Postgres restore, keep writers stopped until recovery completes and
restore before the next publication flip.
Rollback can use only restored history and refuses missing run schemas.
Publish can reconcile the marker and continue.
A writer that loses its lock can still finish one in-flight flip.
Staged views may remain readable by the reader role until a later lock holder
cleans them; anfra queries only the relations named by AML.
SWAP atomicity and grant transfer require a real-account run.

### Reviewed pruning

On early access Snowflake, prune drops only tables and views authorized by the reviewed
`warehouse_drops.yml`. Listed raw schemas scope which dlt tables may be removed.
Prune leaves the schema and its other objects, including stages, pipes, sequences,
file formats and policies. The plan and applied outcome report `retained_schemas`
and a suggestion: a person may inspect and drop those schemas manually.
An empty schema costs nothing.

There is no prune transaction. A failed drop leaves earlier drops done.
The next run replans what remains and finishes; `_dlt_version` is kept until the
other table drops finish so its metadata can authorize that retry.
A completed entry is one shot by ID. Retaining its schema does not leave it pending.
An apply replans once at its start and records a checkpoint before and after each
drop. A retry may only narrow the latest recorded remainder, using the first
attempt's warehouse-clock cutoff. SHOW's `created_on` and the lock are checked
before each drop. A newer object, unreadable creation time or uncertain checkpoint
blocks retry. A future cutoff refuses as `prune_future_cutoff`. A pre-drop refusal
does not replace recorded progress. Concurrent replacement after the metadata read
and a drop already in flight after lock loss remain possible.

Unreadable view definitions, unresolved dependent kinds, SHOW errors and any SHOW
result reaching 10,000 rows keep the entry waiting. SHOW only lists objects visible
to the role. A permission-limited empty result can record an empty plan as applied
while hidden objects remain. Those objects stay in the retained schema.
Real-account SHOW output and objects in other databases remain unproven.
