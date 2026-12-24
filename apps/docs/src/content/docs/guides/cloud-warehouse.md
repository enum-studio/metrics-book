---
title: Build in BigQuery
description: Load and transform in your own BigQuery, copy the finished tables to your server, and answer every question there.
---

BigQuery loads your sources and builds your tables. The finished ones are copied to DuckDB on your server, and every page, report and agent question reads that copy. BigQuery bills the build. It bills nothing for a question.

## When to choose it

| Your project | Build in |
|---|---|
| The nightly build fits your server's time and memory | DuckDB. It is the default, with nothing more to set up or pay |
| The build is too slow or runs out of memory, and a bigger server costs more than BigQuery would | BigQuery |
| Your raw data is already in BigQuery | BigQuery |

The finished tables still have to fit on your server's disk. Only the heavy work moves.

[What it costs](/docs/cost/#build-in-bigquery-ask-on-your-server) compares the two at 1 TB of data, from 300 to 30,000 questions a day.

## What you need

- A Google Cloud project with billing on, **for this stack and nothing else**. Production and a test stack each need their own. The core refuses a dataset that another stack made.
- A server that runs Metrics Book: see [the VM guide](/docs/deploy/vm/).
- Tables that dbt can build in BigQuery's SQL. The shop template already does.

## 1. Make the service account

Metrics Book signs in to BigQuery with one service account. It gets one role, BigQuery User. Run this with your own Google sign-in, with your project's id in the first line:

```bash
PROJECT=your-project-id
gcloud services enable bigquery.googleapis.com bigquerystorage.googleapis.com --project "$PROJECT"
gcloud iam service-accounts create metrics-book --project "$PROJECT"
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member "serviceAccount:metrics-book@$PROJECT.iam.gserviceaccount.com" \
  --role roles/bigquery.user
gcloud iam service-accounts keys create ~/metrics-book-key.json \
  --iam-account "metrics-book@$PROJECT.iam.gserviceaccount.com"
```

**Give nobody else a BigQuery role on this project.** Someone with BigQuery Data Viewer on the project can read every row, raw data and masked columns too, and the core cannot see that they can.

## 2. Store the key

```bash
mb secrets set WAREHOUSE_BIGQUERY_CREDENTIALS_JSON < ~/metrics-book-key.json
```

Then delete the file. Only the `jobs` container receives the key. The API and anfra, which answer questions, never hold it.

## 3. Say where to build

In `stack.yml`:

```yaml
warehouse:
  type: bigquery
  settings:
    project: your-project-id
    location: EU
    max_bytes_billed_per_query: 107374182400
    max_chain_runs_per_day: 4
```

`location` is where BigQuery keeps your data. It cannot change later without loading everything again. The two limits are your guard against a surprise bill: here no query may bill more than 100 GiB, and no day more than four runs. [Warehouse settings](/docs/reference/warehouse-settings/) has the rest.

Run `mb check --json`. It names the functions, column types and settings in your models that it knows BigQuery refuses, and what to use instead.

## 4. Make large tables incremental

A table that is rebuilt from nothing is copied from nothing, every run. For a table of more than about 1 GB, give it a date and let each run add to it:

```sql
{{ config(
    materialized="incremental",
    unique_key="order_id",
    partition_by={"field": "order_date", "data_type": "date", "granularity": "day"}
) }}
```

Now a run copies only the days that changed. The date is the row's own, such as the order date. BigQuery itself records which days changed, so an old order that is corrected is copied too.

**Let the model read only new or changed rows.** For that the source needs a column that says when a row changed, such as `updated_at`, or when it was made. Without one, the load and the model read everything on each run, which is fine for a small source.

[What a run copies](/docs/deploy/warehouses/#what-a-run-copies) lists what makes a table be copied whole.

## 5. The first run

Deploy as you always do. The first run makes the datasets, loads every source, builds every model and copies every table, so it takes longest and costs most. Later runs add to it.

**A project that moves from DuckDB** starts its incremental tables again. Run this once in the `jobs` service:

```bash
mbr run chain --args '{"full_refresh": true}' --json
```

A table then holds only the rows its sources still have. Keep the project on DuckDB if a source has already deleted rows you need.

Open **Data sources** to follow the run. Its last steps are `marts_copy` and `publish`. Until `publish` passes, readers see the run before.

## What it costs

BigQuery bills two things. The bytes that loading, building and copying read cost $6.25 per TiB, and the first TiB of each month is free. Storage costs $0.02 per GiB a month, and the first 10 GiB are free. These are Google's prices for the EU, read on 27 October 2026.

A small project pays for the number of queries, not for its data. BigQuery counts at least 10 MB for each table a query reads. On 24 December 2026 one run of the example shop, at a tenth of its full size, billed 6.5 GB: about 4 cents. Four such runs a day stay within the free TiB. The 120 questions asked after it billed nothing.

Three limits keep the bill where you want it:

| Limit | Where | What it stops |
|---|---|---|
| `max_bytes_billed_per_query` | `stack.yml` | One query that reads too much |
| `max_chain_runs_per_day` | `stack.yml` | A schedule that runs too often |
| Daily warehouse limit | **Settings > System > Warehouse resources** | Loads, builds and copies once the day's bytes are used. Pages and questions go on |

## When a run is refused

A refused run changes nothing for readers. They keep the last good tables.

| Code | What it means | What to do |
|---|---|---|
| `publish_foreign_marts` | A dataset was made by someone else, or someone else has access to it | Take their access away, or use an empty Google Cloud project |
| `build.served_mart_missing` | An incremental table has nothing to add to | See [When a run refuses to start over](/docs/deploy/warehouses/#when-a-run-refuses-to-start-over). Read it first: starting over can lose rows |
| `copy.over_limit` | The run would copy more than `max_copy_bytes_per_run` | Make the largest tables incremental, or raise the limit |
| `copy.type_refused` | A column has a type that DuckDB cannot hold | Cast it as the message says |
| `copy.rows_differ` | The server's copy has other rows than BigQuery | Run again. If it stays, something else writes to the dataset |
| `warehouse_budget_exhausted` | The daily warehouse limit is used up | Wait until midnight UTC, or raise the limit |

The step's error holds the code and names the table it is about. [Warehouses](/docs/deploy/warehouses/) describes each step of a run, what does not work on BigQuery yet, and what is kept for a rollback.

## What we have tested

The whole stack passed on a real BigQuery account on 24 December 2026: loading, building, copying, 120 questions, a second run with changed data, a rollback and the clean-up. Compared with a build on DuckDB, 110 of the 120 answers were the same to the last decimal, and the other ten differed by less than a millionth. It was the example shop, on a laptop. We have not yet measured a table of many gigabytes, so watch the first runs of a large project and set the limits above before you start.
