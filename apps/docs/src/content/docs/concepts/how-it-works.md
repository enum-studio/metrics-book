---
title: How it works
description: The parts of Metrics Book, how data gets from a source to an answer, and what changes when you outgrow one VM.
---

Metrics Book runs as a set of containers on one VM. Only one of them, the `api`, faces the internet. Data moves one way: [dlt](https://dlthub.com) loads it, [dbt](https://www.getdbt.com) transforms it, and [anfra](https://anfra.ai) answers questions from the result.

Version 0.1.0 is the first release. The [changelog](/docs/changelog/) lists what it includes.

## The stack

```txt
                      internet
                         │ 443
                 reverse proxy (Traefik under Dokploy, or Caddy)
                         │
             ┌───────────┴────────────┐
             │ api (Hono, Node 24)    │  the only public process
             │ /api/auth  Better Auth │
             │ /api/mcp   connector   │────► cerbos (decisions)
             │ /api/v1    REST        │
             │ /          React SPA   │────► postgres 18 (auth, audit, catalog
             │ /docs      Starlight   │        index, run records, job queue)
             └───────────┬────────────┘
                         │ SemanticEngine: allowlisted ops only, ANFRA_URL
             ┌───────────┴────────────┐
             │ anfra serve --no-apps  │  internal network, no published port
             └───────────┬────────────┘
                         │ reads
         MARTS_URI/<run>/.serve/serve.duckdb ◄── MARTS_URI/<run>/<mart>/*.parquet
                                                        ▲ sealed copies (publish)
   jobs (Python 3.13): runner ── dlt ──► build.duckdb ── dbt ──► DuckLake
                         │
     monitoring: VictoriaMetrics, vmalert, Alertmanager, Gatus,
                 node_exporter and postgres_exporter.
```

The drawing shows the default [DuckDB](https://duckdb.org) warehouse. The monitoring profile ships with the stack on internal networks; its ports are not published.

## The units

| Unit       | What it is                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api`      | One Hono app on Node 24. It serves sign-in (`/api/auth`), the MCP connector (`/api/mcp`), the REST API (`/api/v1`), and the built web app and docs as static files. |
| `web`      | The React single-page app serves the catalog, reports, People and operating screens through the same API as the CLI and service accounts.                                                    |
| `docs`     | This site, built with Starlight and served at `/docs`.                                                                                                              |
| `jobs`     | Python. The runner, the dlt pipelines, dbt, the catalog builder and the sample-data generator.                                                                      |
| `anfra`    | The semantic engine from Holistics. It turns a metric query into SQL and runs it.                                                                                   |
| `cerbos`   | Decides who may see which dataset, metric or report.                                                                                                                |
| `postgres` | Holds sign-in data, the audit log, the catalog index, run records and the job queue.                                                                                |

anfra's compiler and query runner are closed binaries from Holistics. Metrics Book is open source, but those parts of its semantic engine are not. Read about [the other open-source tools](/docs/project/built-on-open-source/). The [interaction gallery](https://anfra.ai/interaction-patterns/interaction-gallery.html) is anfra's work; Metrics Book links to it without copying its unlicensed content.

The MCP tools, the REST routes and the admin routes are thin adapters over one service layer. Every caller reaches data the same way. See the [API and MCP reference](/docs/reference/api-and-mcp/) for the current tools and routes.

## What is public

Only `api` is reachable from outside. On DuckDB and Postgres, anfra, cerbos and postgres sit on internal networks with no route out. The early access cloud warehouses add a separate allowlist gateway overlay for outbound queries. anfra's own MCP endpoint is never exposed. Read [Security](/docs/concepts/security/) for what the `api` does to every request.

## The data path

1. **Load.** dlt writes raw tables into `build.duckdb`, one schema per source, on the jobs container's own volume. A pipeline with `store: lake` loads into a DuckLake beside it instead, which is copied into a new one each week so that deleted rows leave the disk.
2. **Transform.** The build first restores the [DuckLake](https://ducklake.select) catalog from the served run, so it builds on what is served. dbt builds staging and intermediate models in `build.duckdb`, and marts as tables in the DuckLake, full or incremental. dbt tests run in the same build. A last step rewrites any file with deleted rows and merges small files.
3. **Publish.** Only after `dbt build` passed, the worker checks the lake's catalog, copies each new Parquet file into a sealed folder for the run under `MARTS_URI/<run_id>/`, and links the files an earlier run already sealed. It then writes the run's marts again as plain DuckDB tables in one file, `.serve/serve.duckdb` in the same folder, checks that the file holds exactly the marts, and records its SHA-256. anfra reads this file, because tables answer faster than views over Parquet. A run with 256 MB of Parquet or more is served from its views first, and the worker writes its tables when no other run is waiting. The sealed Parquet stays the source of truth: `serve-<run>.duckdb` in `ANFRA_CONFIG_URI` holds views over it, and they answer whenever the tables do not match their record. The worker atomically replaces `data_sources.yml` to select the run. A smaller run whose tables cannot be written, or that has no disk for them, is refused and the last run stays served. Rollback selects a retained run, and the next build starts from that run's lake. The last three runs and the newest non-empty rollback target are retained.
4. **Serve.** anfra opens the selected file read-only. Before the first publish, `serve_init` prepares typed empty marts. New requests see newly published marts and schema without restarting anfra.

Open **Data sources** in the workspace and choose a pipeline to see its schedule, code owner, dlt resources and recent load steps. Expand a resource and choose a raw table to see its columns, keys, cached preview and downstream lineage. A project can document its source in `pipelines/<package>/catalog.json` with a `name`, an `owner`, a `description` and a `grains` object mapping resource or table names to descriptions of one row. The name is what readers call the source: at most 60 characters, and one per source. The owner holds 256 characters, the description and each grain 4,000. A longer one is cut at a word, ends with "…" and is published: the run reports how much is shown, and `mb check` warns without failing. What cannot be used at all, such as a wrong type or an unknown key, `mb check` refuses, and a run leaves it out and reports it. A source whose `pipeline.yml` says `frozen:` reads "One-time copy", with the day from `copied_on:`. One that has never loaded a row reads "Not loaded yet", and only people who may read load history see it. The anonymous ecommerce demo uses the documentation shipped with its sample data.

Open **Reverse ETL** and choose a sync to see its purpose, destination adapter, matching key and field mapping. **Delivery history** lists requests for the current definition, including their published source run and acknowledged row count where recorded. Example recipes illustrate a setup without sending data.

BigQuery and Snowflake remain in early access until their real-account end-to-end runs pass. BigQuery cannot switch several views atomically. A query starting during its publish or rollback can read two runs. After a crash or lost build lock, changed views remain readable until the next lock holder publishes or rolls back. Publish reconciles the served marker with Postgres before starting another switch. See [Warehouse settings](/docs/reference/warehouse-settings/) for deadlines and spend limits.

## Build and serve are separate

The uid 1001 worker owns the serving directory, including the DuckDB catalogs, manifest, history and lock. It refuses an unsafe owner or mode. anfra mounts that directory read-only. Step children run as uid 1000 and write the DuckLake, which only the jobs container mounts. They can change a mart until its tests pass, but they cannot write `MARTS_URI`, change a sealed run or change the SQL in the serving catalogs.

A held reader keeps its run's schema. Files survive for at least five minutes after their run stops being served, even if rollback or retention drops it from history. A reader must finish within that grace period; old pooled connections are not kept usable indefinitely. Expired files are removed by a later retention pass.

A project's own Python job still runs inside the worker with uid 1001 and its privileges. That code reaches production only through a reviewed pull request.

## The warehouse is a choice

You name the warehouse in `stack.yml`:

```yaml
warehouse:
  type: duckdb # or postgres
```

One module per warehouse type is the only code that knows which one is in use. dlt, dbt and anfra all support many warehouses, but version 0.1 ships two: `duckdb`, the default on one VM, and `postgres`. The end-to-end test runs the e-commerce template on both, every time, so pipelines, models and metrics stay portable. With Postgres there are no Parquet files. Each run builds its marts into its own schema, and the served views are replaced to point at it.

BigQuery and Snowflake are in [early access, not yet supported](/docs/deploy/warehouses/).

## How it grows past one VM

[How it grows](/docs/concepts/how-it-grows/) maps each pressure to a first move and separates the two implemented warehouses from future storage and deployment options.

For managed Postgres, set `DATABASE_ALLOWED_HOSTS` in the machine's API service environment and pass it through Compose. It is a comma-separated list of exact TCP host names or IP addresses for `DATABASE_URL`, `MIGRATOR_DATABASE_URL` and `AUDIT_DATABASE_URL`. An explicit list replaces the default, `postgres`. Project secrets cannot set it. Socket paths, wildcards and multi-host URLs are refused.

Next: [Core and projects](/docs/concepts/core-and-projects/) explains where your own files live.


## When data refreshes

Open **Data sources** to see whether the data is fresh. The line at the top
judges the newest runs: a source whose load failed or is late, a run that failed
before the models were built or published, or reports that still show an earlier
build. Below it, every source has its loads and planned times on one timeline,
for a day, 7 days or 30 days. A source is late once the grace after a planned
load has passed with nothing loaded: a quarter of the time to the nearest
planned load, at least 15 minutes and at most 2 hours.

**Start a run now**, on the same line as the answer, loads every source, rebuilds
the models and publishes the reports. It shows only for a person whose role may
start runs. The dialog names a planned run it takes the place of and a rollback
it publishes over, and counts the alert rules it checks and the syncs it starts.
One run goes at a time. The schedule does not change; it stays in git.
[Operating](/docs/guides/operating/#start-a-run-now) has the limits and the
command.

A chain loads the sources, runs dbt and publishes the resulting tables. A
standalone load finishes after ingestion. The ecommerce demo labels illustrative
schedules as examples. Open a source's **Load history** to see the recorded
runs and expand a run to inspect its resource steps.

A metric or dataset can depend on several models. Its catalog page shows the
oldest rebuild among the directly contributing dbt models in the served
generation. The upstream list shows when each raw input last received rows
before that build. A successful check that loaded zero rows leaves that
input date unchanged. The time when a source system edited a record requires
a separate source timestamp and can be unknown.
