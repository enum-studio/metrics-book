---
title: Warehouse settings
description: The DuckDB warehouse settings and the limits on the profiler.
---

DuckDB is the warehouse of every project. [BigQuery and Snowflake are planned](/docs/deploy/warehouses/) and `mb check` refuses them today.

## stack.yml

`warehouse.settings.export_max_bytes` caps the bytes one publish copies into the run's sealed folder: the lake's new files, and every file of a mart a sync reads. Files an earlier run already sealed are linked, not copied, and do not count. It defaults to 549755813888 bytes (512 GiB).

Publish needs the bytes it copies plus 1 GiB free, and refuses while a build step is alive. These checks protect every served copy.

`warehouse.settings.max_copy_bytes_per_run` is a `bigquery` setting. It caps the bytes of marts one run copies from BigQuery into DuckDB, and a run over it is refused before a row is read. It takes 1073741824 (1 GiB) to 10995116277760 bytes (10 TiB), and defaults to 53687091200 bytes (50 GiB). `bigquery` is refused today, so it has no effect yet.

## Warehouse resources

Open **Settings → Warehouse resources** to set the profiler's limits. The saved memory, thread and deadline limits apply to the profiler only. [Sizing](/docs/deploy/vm/#step-3) sets what builds and queries may use.
