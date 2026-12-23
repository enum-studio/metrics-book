---
title: Warehouses
description: DuckDB serves every project. BigQuery and Snowflake are planned as places to build.
---

DuckDB serves every project. Pages, reports, syncs and agent questions read DuckDB files on your own server. There is nothing to set up: a new project has `warehouse.type: duckdb`.

```yaml
warehouse:
  type: duckdb
  settings: {}
```

Postgres is the app database. It holds sign-in, the audit log, the catalog index and the job queue, and no marts.

## BigQuery and Snowflake

Both are planned as places to build. Neither works yet.

`mb check` refuses `warehouse.type: bigquery` and `warehouse.type: snowflake` with `warehouse.build_not_ready`.

What is planned for BigQuery:

1. BigQuery loads your sources and transforms them.
2. The finished marts are copied to DuckDB on your server.
3. DuckDB serves them, as on any other project.

A question is then answered on your server, so it is not billed by the warehouse.

anfra, the semantic engine, reads files on your server. It holds no cloud credential and has no route out.

See [the changelog](/docs/changelog/) for what each release adds, and [Warehouse settings](/docs/reference/warehouse-settings/) for the settings that exist today.
