---
title: Build in BigQuery
description: Load and transform in your own BigQuery, copy the finished tables to your server, and answer every question there.
---

Your sources are loaded into BigQuery, and your tables are built there. The finished ones are copied to DuckDB on your server, and every page, report and agent question reads that copy. BigQuery bills the build. It bills nothing for a question.

## When to choose it

| Your project | Build in |
|---|---|
| The nightly build fits your server's time and memory | DuckDB. It is the default, with nothing more to set up or pay |
| The build is too slow or runs out of memory, and a bigger server costs more than BigQuery would | BigQuery |

The finished tables still have to fit on your server's disk. Only the heavy work moves.

[What it costs](/docs/cost/#build-in-bigquery-ask-on-your-server) compares the two at 1 TB of data, from 300 to 30,000 questions a day.

## What you need

- A Google Cloud project with billing on, **for this stack and nothing else**. Production and a test stack each need their own. The core refuses a dataset that another stack made.
- A server that runs Metrics Book: see [the VM guide](/docs/deploy/vm/).
- Tables that dbt can build in BigQuery's SQL. The shop template already does.

## 1. Make the service account

Metrics Book signs in to BigQuery with one service account. It gets one role, BigQuery User. **A person runs this step, not an agent**, because it makes a key. Sign in to Google as yourself and put your project's id in the first line:

```bash
PROJECT=your-project-id
gcloud services enable iam.googleapis.com bigquery.googleapis.com bigquerystorage.googleapis.com --project "$PROJECT"
gcloud iam service-accounts create metrics-book --project "$PROJECT"
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member "serviceAccount:metrics-book@$PROJECT.iam.gserviceaccount.com" \
  --role roles/bigquery.user
```

### Check who else can read the data

**Metrics Book cannot see who has access through Google Cloud itself, so check it yourself.** These people can read every row, raw data and masked columns too:

- anyone with Owner or Editor on the project, or one of the basic roles Admin, Writer and Reader
- anyone with a BigQuery role that reads data, such as BigQuery Data Viewer or BigQuery Admin
- anyone who may make a key or a token for the service account, such as a Service Account Key Admin or Token Creator
- anyone who may change the project's access, such as a Project IAM Admin, because they can give themselves any of these

A role on the folder or the organisation above the project counts too, and so does one on the service account itself. List all three:

```bash
gcloud projects get-iam-policy "$PROJECT"
gcloud projects get-ancestors-iam-policy "$PROJECT"
gcloud iam service-accounts get-iam-policy "metrics-book@$PROJECT.iam.gserviceaccount.com" --project "$PROJECT"
```

If Google refuses the second command, you may not read the folder or the organisation: ask its administrator who has access. Access given on a single table shows in none of the three.

Keep Owner to one or two people you can name, and give nobody the other roles.

## 2. Say where to build

In `stack.yml`:

```yaml
warehouse:
  type: bigquery
  settings:
    project: your-project-id
    location: EU
    max_bytes_billed_per_query: 107374182400
    max_chain_runs_per_day: 4
schedules:
  - job: chain
    cron: "0 */8 * * *"
    max_wait_seconds: 600
```

`location` is where BigQuery keeps your data. It cannot change later without loading everything again. The two limits guard against a surprise bill. Here no query of a build or a copy may bill more than 100 GiB, and `mb check` refuses schedules that add up to more than four runs a day. A new project runs every hour, so the example also sets the schedule to every eight hours. That is three runs a day, which leaves one that a person can start from the app. [Warehouse settings](/docs/reference/warehouse-settings/) has the rest.

Install `mb` with its BigQuery part, `uv tool install 'metrics-book[bigquery]'`, and run `mb check --json`. It names the functions, column types and settings in your models that it knows BigQuery refuses, and what to use instead.

## 3. Store the key

This comes after `stack.yml`, because `mb` refuses the key of a warehouse the project does not use. A person runs it, with `PROJECT` still set:

```bash
gcloud iam service-accounts keys create ~/metrics-book-key.json \
  --iam-account "metrics-book@$PROJECT.iam.gserviceaccount.com"
mb secrets set WAREHOUSE_BIGQUERY_CREDENTIALS_JSON < ~/metrics-book-key.json
```

Once `mb` says that it is set, delete the file:

```bash
rm ~/metrics-book-key.json
```

With `secrets.provider: env` there is no `mb secrets set`: put the value where your platform keeps the secrets of `jobs`, then delete the file.

Only the `jobs` container receives the key. The API and anfra, which answer questions, never hold it.

If Google refuses to make a key, your organisation blocks them, as new ones do by default. Ask its administrator to allow it for this one project.

## 4. Make large tables incremental

A table that is rebuilt from nothing is copied from nothing, every run. For a table of more than about 1 GB, give it a date and let each run add to it:

```sql
{{ config(
    materialized="incremental",
    unique_key="order_id",
    on_schema_change="append_new_columns",
    partition_by={"field": "order_date", "data_type": "date", "granularity": "day"}
) }}

select order_id, order_date, amount, updated_timestamp
from {{ ref("int_shop__orders") }}
{% if is_incremental() %}
where updated_timestamp > (select max(updated_timestamp) from {{ this }})
{% endif %}
```

Now a run copies only the days that changed. The date is the row's own, such as the order date. BigQuery itself records which days changed, so an old order that is corrected is copied too.

**The last lines matter most: they let the model write only new or changed rows.** A model that writes every row again makes every day count as changed, so everything is copied. The filter needs a column that says when a row changed, such as a source's `updated_at`, or when it was made. If rows can arrive late, look back a few days: those days are then copied again. A source without such a column is loaded, built and copied whole on each run, which is fine while it is small.

[What a run copies](/docs/deploy/warehouses/#what-a-run-copies) lists what makes a table be copied whole.

## 5. The first run

**First, set the two limits that a first run meets.**

- `max_copy_bytes_per_run` in `stack.yml` is 50 GiB unless you set it. A first run copies every finished table whole, so set it above their total size. The check comes after the build, when BigQuery has already billed it.
- The daily warehouse limit, under **Settings > System > Warehouse resources**, is off until you set it. It is the only limit that also stops a load.

Deploy as you always do. The first run makes the datasets, loads every source, builds every model and copies every table, so it takes longest and costs most. Later runs add to it.

**A project that moves from DuckDB** starts its incremental tables again. Run this once in the `jobs` service:

```bash
mbr run chain --args '{"full_refresh": true}' --json
```

A table then holds only the rows its sources still have. Keep the project on DuckDB if a source has already deleted rows you need.

`mb ops run RUN_ID --json` lists the steps of a run, `marts_copy` and `publish` among them. Readers get the new tables once `publish` passes. Until then they see the run before.

## What it costs

BigQuery bills two things. The bytes that loading, building and copying read cost $6.25 per TiB, and the first TiB of each month is free. Storage costs $0.02 per GiB a month, and the first 10 GiB are free. BigQuery keeps all your finished tables once for every run you can roll back to, and bills each copy. These are Google's prices for the EU, read on 27 October 2026.

**Google may also charge for sending the copy to your server**, up to $0.12 per GiB. Its price page does not settle it for a server outside Google Cloud, and we have not yet seen it on a bill.

A small project pays for the number of queries, not for its data. BigQuery counts at least 10 MB for each table a query reads. On 24 December 2026 one run of the example shop, at a tenth of its full size, billed 6.5 GB: about 4 cents. Four such runs a day stay within the free TiB. The 120 questions asked after it billed nothing.

Three limits keep the bill where you want it:

| Limit | Where | What it stops |
|---|---|---|
| `max_bytes_billed_per_query` | `stack.yml` | One query of a build or a copy that reads too much. It does not cap the queries that load |
| `max_chain_runs_per_day` | `stack.yml` | Schedules that add up to more runs a day. The app may start what they leave. A run you start on the server with `mbr run chain` is not stopped |
| Daily warehouse limit | **Settings > System > Warehouse resources** | Loads, builds and copies once the day's bytes are used. Pages and questions go on |

## When a run is refused

A refused run changes nothing for readers. They keep the last good tables.

| Code | What it means | What to do |
|---|---|---|
| `publish_foreign_marts` | A dataset was made by someone else, or someone else has access to it | Take their access away. If they could write, look at the rows first: a changed row goes into every later number. Or use an empty Google Cloud project |
| `build.served_mart_missing` | An incremental table has nothing to add to | See [When a run refuses to start over](/docs/deploy/warehouses/#when-a-run-refuses-to-start-over). Read it first: starting over can lose rows |
| `copy.over_limit` | The run would copy more than `max_copy_bytes_per_run` | Raise the limit for a first run or a `full_refresh`, which copy everything. For later runs, make the largest tables incremental |
| `copy.type_refused` | A column has a type that DuckDB cannot hold | Cast it as the message says |
| `copy.rows_differ` | The server's copy has other rows than BigQuery | Run again. If it stays, something else writes to the dataset |
| `warehouse_budget_exhausted` | The daily warehouse limit is used up | Wait until midnight UTC, or raise the limit |

The output of the run in the `jobs` service has the full message. [Warehouses](/docs/deploy/warehouses/) describes each step of a run, what does not work on BigQuery yet, and what is kept for a rollback.

## Move off BigQuery again

If your server can do the build itself, you can drop BigQuery and keep everything. Your finished tables are on the server already. Three things are only in BigQuery: the rows as they were loaded, the point each pipeline has reached, and your dbt snapshots. One command copies those.

1. **Prepare the change on a branch.** In `stack.yml`, set the warehouse to `duckdb` and take the BigQuery settings out:

   ```yaml
   warehouse:
     type: duckdb
     settings: {}
   ```

   Run `mb check --json`. It names the SQL in your models that DuckDB refuses. Do not merge yet.

2. **See what the copy takes.** Run this in the `jobs` service, while the project still builds in BigQuery. It lists each table, the bytes BigQuery bills and the disk space the server needs, and copies nothing:

   ```bash
   mbr run copy_raw --args '{"plan": true}' --json
   ```

3. **Copy.** Runs go on in BigQuery meanwhile, and readers notice nothing. If the copy stops, run it again: it goes on with what is left.

   ```bash
   mbr run copy_raw --json
   ```

   Run it once more just before you merge. It copies only the tables that changed since. A dbt snapshot taken after your last copy is lost.

4. **Merge and deploy**, with `mb verify-baseline` before and `mb verify` after, as for [any later change](/docs/deploy/#changes-after-the-first-deployment). They show whether a closed month's number moved. Expect some amounts in that list: BigQuery keeps nine decimals and the shop template keeps four on DuckDB, and `mb verify` reports even that. It prints the old and the new value. If they differ only in the last decimals, name the metric under `expected_changes`. If they differ by more, find out why first.

The first run on DuckDB starts from the tables readers see now, so an incremental table keeps rows that its source has since deleted. A pipeline that loads only what is new goes on from where it was.

If that run says that a column `was removed or changed type`, [rebuild that table](/docs/guides/operating/#rebuild-an-incremental-mart-from-scratch). A project that installed the shop template in an older version meets this once, for `fct_ecommerce_high_level__variant_days`. That table is worked out from all its history each time, so a rebuild loses nothing. For a table that keeps rows its source no longer has, change the column's type in the model instead.

**To go back**, run `mb ops rollback` until a run from before the move is served, then revert the pull request and deploy. The server keeps only the latest runs, so decide within the first few. Leave the key and the data in BigQuery until then. After that, [delete the key](#replace-or-remove-the-key) and the datasets in Google Cloud.

## Replace or remove the key

A Google key works until someone deletes it in Google Cloud. Deleting your file does not stop it. Replace it every 180 days:

1. Make a new key and store it, as in step 3 of the setup.
2. Deploy, and see one run pass.
3. Delete the old key. The first command lists the keys with their dates, and `KEY_ID` is the old one:

```bash
gcloud iam service-accounts keys list --iam-account "metrics-book@$PROJECT.iam.gserviceaccount.com"
gcloud iam service-accounts keys delete KEY_ID --iam-account "metrics-book@$PROJECT.iam.gserviceaccount.com"
```

### If the key may have leaked

Deleting a key is not enough at once: access that someone already got with it can last up to an hour more. So stop the whole account first. Runs fail until you are done, and readers keep the last good tables.

1. Disable the account:

   ```bash
   gcloud iam service-accounts disable "metrics-book@$PROJECT.iam.gserviceaccount.com" --project "$PROJECT"
   ```

2. Delete the leaked key, with the commands above.
3. Wait an hour, then enable the account with the same command and `enable`.
4. Make a new key, store it as in step 3 of the setup, and deploy.
5. [Check who else can read the data](#check-who-else-can-read-the-data) again, each table's own access included: whoever held the key could have given it to someone.

## What we have tested

The whole stack passed on a real BigQuery account on 24 December 2026: loading, building, copying, 120 questions, a second run with changed data, a rollback and the clean-up. Compared with a build on DuckDB, 110 of the 120 answers were the same to the last decimal, and the other ten differed by less than a millionth. It was the example shop, on a laptop, and its tables are copied whole. Copying only the changed days passed in a test of its own on BigQuery, with small tables. We have not yet measured a table of many gigabytes, so watch the first runs of a large project and set the limits above before you start.
