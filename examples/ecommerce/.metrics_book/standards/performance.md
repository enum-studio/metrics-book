# Performance: how a page gets fast

A page is made fast from the ground up, one layer at a time. Finish a layer,
or measure that it is not the cost, before you start the next. Caching comes
last: a cache in front of a slow query hides the cost; it does not remove it.

1. **Storage.** The tables a page reads are laid out for the filters it uses.
2. **Queries.** A page asks for exactly the data it shows in as few queries as
   possible.
3. **Parallel.** Queries that do not depend on each other start together.
4. **Filters.** Every query narrows its scan to the rows it can use.
5. **Caching.** Pre-aggregated tables the semantic layer routes to, then a
   cache of answers between page loads.
6. **The screen.** The UI shows what it already has and asks only for what
   changed.

When you propose a speed change, name the layer it belongs to and say what
you measured in the layers below it.

A run's build is made fast in its own order:
[Builds](#builds-how-a-run-gets-fast) below.

## Find the opportunities

These are DuckDB's own tools and mb's; start with them. Use them from the
cheapest up, and keep each finding with its measurement:

| Question | Tool |
|---|---|
| Which models take the longest to build | `mb ops run <id>`: the slowest models with their 7-day median |
| How a served query or a model is planned | `mb ops explain query:<audit id>` or `mb ops explain model:<unique id>` |
| Whether each mart is laid out for its date filter | `mb marts build --out <folder>`, then `mb marts layout <folder>`: rows, row groups, files, median file size, bytes and the date column each mart is in order of. `mb check --all` refuses a fact mart built out of date order, and a mart with too many files or too small ones |
| Whether a change kept every number | `mb marts build` before and after the change, then `mb marts compare <before> <after>`: a verdict per mart (`same`, `summation_noise`, `same_apart_from` the columns named with `--regenerated`, or `differs`) and the columns that differ, with counts, never values. It exits 1 only on `differs`. Name each column made at load, such as a key built from dlt's `_dlt_id`: `mb marts compare <before> <after> --regenerated <column>` |
| Where a query spends its time and how much it reads | on sample data, `EXPLAIN ANALYZE <query>` or `set enable_profiling = 'json'`: compare each scan's rows read with the rows it passes on, and look for a scan with no pushed-down filter, a nested loop join, or a join whose rows explode |
| Which dbt models break the modeling rules | `dbt_project_evaluator`, which `mb check` already runs |

The [DuckDB plan visualizer](https://db.cs.uni-tuebingen.de/explain/) draws a
JSON profile. It is a third-party website: give it plans from sample data
only, never a deployment's, since a plan holds table names, column names and
the literals of the query.

## Storage: lay marts out for the date filter

Almost every question reads a date window: this quarter so far, the same
window last year, the full period. The semantic layer joins each fact to
`dim_ecommerce_high_level__dates` (or your project's date dimension) and
filters the date there. The warehouse can skip the rows outside the window
only when the fact is stored in date order.

On `duckdb` a mart is a DuckLake table, and a fact mart sets `sorted_by` the
date join column in its config. DuckLake keeps that order when it inserts
rows and when `lake_maintain` merges files:

```sql
{{ config(sorted_by="order_created_date") }}
```

A final `order by` on the date still passes, and other warehouses use it
(the e-commerce template writes `{{ order_by_date("order_created_date") }}`,
which writes nothing where it does not help). A final `order by` sorts only
the rows of one insert, so on an incremental mart prefer `sorted_by`.
`dbt_rules`, which `mb check` runs, refuses a mart whose name starts with a
prefix in `models.date_ordered_prefixes` (`fct_` by default) and that has
neither `sorted_by` nor a final `order by`. A project sets
its own prefixes, turns the rule off, or waives one model in
`conventions.yml`. Unset, `models.date_ordered_prefixes` follows the
project's fact-mart prefix in `models.prefixes.marts`: a project that renamed
`fct_` to `fact_` is held by `fact_` with no other line. Where no fact prefix
can be told apart, `mb check` passes with the note
`conventions.fact_prefix_unknown`, which names the setting. Views and
ephemeral models store no rows, so the rule skips them. On BigQuery and Snowflake the macro writes nothing; a project there
uses the macro, or turns the rule off and sets `partition_by` or `cluster_by`
on the date instead.

| Warehouse | Do | Why |
|---|---|---|
| `duckdb` | `sorted_by` the date, or the final `order by` | marts are DuckLake tables of Parquet files. Each row group, 122,880 rows by DuckLake's default, keeps the minimum and maximum of every column, and DuckDB skips a row group whose dates miss the window, also when the filter is on the date dimension's column |
| `postgres` | the same `order by`, and an index on the date join column (`indexes:` in the mart's config, as the template does for every fact mart) | a table in date order keeps each day's rows on a few pages, so the index reads few of them |
| `bigquery` | no `order by`: it only adds a sort to every build. `partition_by` the date join column by day or month, and `cluster_by` the one or two breakdowns people filter on most | BigQuery prunes by partition and cluster, not by the order rows were written |
| `snowflake` | no `order by`; on a large fact, `cluster_by` the date join column | Snowflake prunes micro-partitions by their own minimum and maximum. Not measured here: the stack has no Snowflake run yet |
| any | dimensions and small facts need nothing more | a fact under one row group, about 120,000 rows, is read whole anyway |

The date join column is the fact's own date that the dataset joins to the
date dimension, such as `order_created_date` on orders. When a fact has
several dates, sort by the one its metrics' `values.date` reaches.

How much it saves, measured by an agent on 1 December 2026 on an Apple
silicon laptop (M5 Pro, 18 cores, 64 GB), DuckDB 1.5.6 limited to four
threads. The template's `fct_ecommerce_high_level__variant_days` from a sample
build (1.75 million rows) was copied 20 times with a distinct key per copy
(35 million rows), shuffled, and written to Parquet twice: as is, and through
`copy (from copies order by calendar_date)`. Each window ran
`select sum(units_on_hand), sum(unit_cost_excl_vat_eur)` over the fact joined
to `dim_ecommerce_high_level__dates` on `calendar_date`, filtered on the
dimension's `calendar_date`, once to warm up and then five times; the table
shows the median.

| Window | Unsorted | Sorted by `calendar_date` | Faster |
|---|---|---|---|
| 19 days | 62 ms | 7 ms | 9x |
| a quarter | 68 ms | 16 ms | 4x |
| a year | 94 ms | 38 ms | 2.5x |
| file size | 1,542 MB | 1,094 MB | |
| write | 3.3 s | 11.6 s | |

The sums were identical. To see the skipping yourself, run
`EXPLAIN ANALYZE` on the query: the Parquet scan's rows read fall from all
rows to the window's.

Read the numbers for what they are. Sorting saved at most 55 ms a query at 35
million rows, while one query through the API takes several hundred
milliseconds. At this size storage comes first in the order, not first in
cost. It grows with the fact: an unsorted scan reads every row group however
short the window, a sorted one reads only the window's. At the sample's 1.75
million rows a quarter read 2 of 15 row groups instead of all 15, and every
query took under 5 ms either way.

To check the marts, build them on the sample data and read their layout:

```bash
mb marts build --out /tmp/marts --json
mb marts layout /tmp/marts --json
```

`sorted_by` names the date column a mart's row groups are in order of. A fact
mart over one row group with none is refused. The same read by hand, for one
mart: in date order each row group covers a short span; unsorted, every row
group spans all dates. Read it on the files `mb marts build` exported, one
`<out>/<mart>/<n>.parquet` per file of the mart in the lake:

```sql
select file_name, row_group_id, stats_min, stats_max
from parquet_metadata('/tmp/marts/fct_orders_base__order_lines/*.parquet')
where path_in_schema = 'order_created_date'
order by stats_min;
```

The order survives dbt's contract on both warehouses. On DuckDB, a sample
build of the template stored all 20 fact marts in date order, each row
group's dates after the last one's. Every mart kept the same rows and values
as an unsorted build, apart from the last binary digit of one `double` rate,
which depends on the order its inputs are summed in. On Postgres 18, in the
stack's pinned image, 2 million shuffled rows inserted the way dbt-postgres
builds a contracted table came out with a date correlation of 1.0 sorted and
0.006 unsorted, and a quarter's sum through the date index read 1,213 pages
instead of 12,927.

Sort before you split a DuckDB mart into files by date: the row group
statistics already skip the rows, and many small files each cost an open.

## Storage: file count is read cost

A view reads every file's footer before it can skip the file, about 30 µs a
file. At 24 files the views read faster than DuckLake's own pruning; at 1,051
they were three to four times slower over short windows. So the number of
files a mart has is its read cost, and `mb check` keeps it low. `mb marts
layout` reports each mart's files and median file size, measured after the
build merged small files.

| Setting in `conventions.yml` | Default | Refuses a mart |
|---|---|---|
| `marts.max_files` | 200 (1 to 100000) | with more files than this. The rule may be turned off |
| `marts.min_median_file_bytes` | 64 MiB (1 MiB to 10 GiB) | whose median file is smaller, once it has more than `marts.small_file_count` files |
| `marts.small_file_count` | 16 (1 to 100000) | the file count below which a small median is not refused |

A value outside its bounds is refused (`conventions.invalid`, with the bounds
in the suggestion). To bring a mart under the limits:

- **Partition by the coarsest grain whose partition still reaches the target
  file size**, 512 MiB: `partitioned_by` the month of the date, or no
  partition. A day partition suits a fact that writes a large file each day.
- **Keep a full mart `table`.** A small mart rebuilt each run is one or a few
  files.
- **A microbatch writes one file per batch**, whatever the partition, and
  `lake_maintain`'s merge brings the count back down. The rule counts files
  after that merge.
- Raise the setting in `conventions.yml` only when the measured read stays
  fast with that many files.

### What DuckDB's own performance guide adds

From the [DuckDB performance guide](https://duckdb.org/docs/1.5/guides/performance/overview)
for 1.5, the version the core pins (1.5.6), checked 1 December 2026.

- **Order by what you filter on.** Zonemaps skip a row group only when its
  minimum and maximum miss the filter, so pre-order data by the columns you
  filter on; dates are the best case, and even a rough order helps
  ([Indexing, Zonemaps](https://duckdb.org/docs/1.5/guides/performance/indexing#zonemaps)).
- **Row groups of 100,000 to 1,000,000 rows, files of 100 MB to 10 GB.**
  DuckDB runs one thread per row group, so a file with one giant row group
  scans on one thread
  ([File formats](https://duckdb.org/docs/1.5/guides/performance/file_formats#the-effect-of-row-group-sizes)).
  DuckDB's `COPY` writes 122,880 rows a row group by default, which fits;
  change it only on a measurement
  ([Parquet tips](https://duckdb.org/docs/1.5/data/parquet/tips#selecting-a-row_group_size)).
- **Real types.** A date is `date`, a number is a number. Strings are slower
  to filter, join and aggregate
  ([Schema, Types](https://duckdb.org/docs/1.5/guides/performance/schema#types)).
  The template's surrogate keys are text by the naming standard: measure a
  join on them before proposing integer keys.
- **No constraints for speed.** Primary and unique keys slow loading and
  rarely speed a query; DuckDB's joins and aggregates do not use them
  ([Schema, Constraints](https://duckdb.org/docs/1.5/guides/performance/schema#constraints)).
  Tests guard the keys instead.
- **Parquet has no join statistics.** DuckDB's own tables keep HyperLogLog
  counts that Parquet lacks; when a plan shows a bad join order, DuckDB's
  advice is to load the Parquet into tables
  ([File formats](https://duckdb.org/docs/1.5/guides/performance/file_formats#handling-parquet-files)).
  Metrics Book does: publish writes each run's marts as DuckDB tables and
  anfra reads those, in the order the mart's files have. Parquet answers only
  while a kept run's tables cannot.
- **Read the plan.** `EXPLAIN ANALYZE` shows each step's time; a scan without
  a pushed-down filter for a filter applied later reads more than it needs
  ([Tuning workloads, Profiling](https://duckdb.org/docs/1.5/guides/performance/how_to_tune_workloads#profiling)).
- **Newer DuckDB prunes pages too.** From 2.0 DuckDB writes and reads the
  Parquet page index, so a filter can skip pages inside a row group
  ([2.0 docs, Parquet, Partial reading](https://duckdb.org/docs/2.0/data/parquet/overview#partial-reading)).
  That arrives with an upgrade of the pinned DuckDB and anfra, not by a
  setting.

## Builds: how a run gets fast

Find where a build's time goes before you change it: `mb ops run <id>` lists
the slowest models with their 7-day median, and
`mb ops explain model:<unique id>` shows a model's plan.

What costs the time depends on the data's size. On the sample data a build is
mostly dbt's fixed cost per model: 29.9 CPU seconds at sample scale 0.1 and
21.6 at 0.01, so ten times less data saved 28% (`docs/build/test-cuts.md`).
There, fewer models is the lever, and a run builds only the project's own
models; `dbt_project_evaluator` runs in `mb check`. On a real project with an
85-million-row events mart, DuckDB was the cost: that mart took 258 s of a
338 s build and spilled 26.6 GB to disk. Work through this list in order:

1. **Keep only the columns something reads.** Leave a text or JSON column out
   of a large fact when no metric, dimension, test or row rule reads it. On
   that project, two unread JSON columns taken out of the events mart cut the
   build from 338 s to 111 s and its spill from 26.6 GB to 6.3 GB, every number
   the same. A mart's bytes per column, on the files
   `mb marts build --out /tmp/marts` exported:

   ```sql
   select path_in_schema, sum(total_compressed_size) as bytes
   from parquet_metadata('/tmp/marts/<mart>/*.parquet')
   group by all
   order by bytes desc;
   ```

2. **Filter on the bare column.** `order_created_date >= date '2026-01-01'`
   lets DuckDB skip row groups; `year(order_created_date) = 2026` or a cast of
   the column makes it read every row, and so does arithmetic on the column
   ([Optimizers in DuckDB](https://duckdb.org/2024/11/14/optimizers)). Compare
   the column with a value of its own type.
3. **Join on short keys.** DuckDB stores a string of up to 12 characters
   inline, so a join on a short text id is cheap; a longer string costs more to
   hash and compare, and a join on `bigint` is about 1.8 times faster than on
   text ([Schema, Types](https://duckdb.org/docs/1.5/guides/performance/schema#types)).
   Most of the template's join keys are source ids of up to 12 characters.
   A mart's 32-character `_sk` proves its grain; it is no join key.
4. **Write CTEs plainly.** DuckDB 1.5 inlines a CTE that is read once and
   computes a CTE that is read twice only once; either way, the outer query's
   filters still reach the table scan (checked on 1.5.6 with `EXPLAIN`). Write
   the import and logical CTEs `sql.md` asks for, with no `materialized` hint
   ([WITH, CTE materialization](https://duckdb.org/docs/1.5/sql/query_syntax/with#cte-materialization)).
5. **Size memory for heavy models side by side.** DuckDB wants 1 to 4 GB a
   thread, 3 to 4 GB for large joins
   ([Environment](https://duckdb.org/docs/1.5/guides/performance/environment)).
   A run's DuckDB gets the jobs container's memory, which `mb sizing` sizes
   from the host, less `DUCKDB_HEADROOM_BYTES` (1 GiB), and uses one thread
   per CPU the container has; dbt builds up to
   `warehouse.settings.threads` models at once (4 by default), all sharing that
   memory. The peak comes when two heavy models overlap: on the project above,
   the events mart's date sort and a members model spilled together, at
   10.3 GiB of 16. When a model spills, give jobs more: a larger host, a
   larger `MB_STACK_MEMORY` or `MB_JOBS_MEMORY` (`mb sizing set`). Lower
   `threads` when heavy models overlap. On a postgres warehouse the build runs
   in the stack's Postgres instead: `mb sizing` gives Postgres the build's
   share and sets its `work_mem` and `shared_buffers` from its limit, and
   `MB_POSTGRES_MEMORY` gives it more.
6. **Keep `preserve_insertion_order` on in the build.** DuckDB's guide offers
   turning it off to save memory. In a build it writes a mart's row groups out
   of date order, and `mb marts layout` refuses the mart. A dlt load reads no
   order and may turn it off.
7. **Marts are written as zstd.** DuckLake writes Parquet as snappy unless
   told otherwise, and the core sets `zstd` when it makes the lake, so a model
   sets nothing. The sample's marts went from 85.5 MB to 52.9 MB with the same
   values. On the real project the events mart went from 3.8 GB to 2.2 GB, its
   write took about 3 s longer and its scans were no slower.
8. **Make a model incremental last.** When one model is the measured cost,
   make it `incremental`, by the section below.
9. **Build only what changed.** A chain builds the whole project unless its
   arguments name part of it in dbt's own
   [selector syntax](https://docs.getdbt.com/reference/node-selection/syntax):
   `mbr run chain --args '{"select": "state:modified+"}'` builds the models
   whose code differs from what their data was built from, and everything
   downstream of them; `"fct_orders+"`, `"+fct_orders"`,
   `"stg_orders+,+fct_orders"` (between two models) and `"tag:nightly"` work
   too, and `exclude` leaves a heavy model out. A mart dbt skips is served as
   the served generation has it, so its data is as old as its last build.
   Partial builds work on DuckDB; other warehouses refuse them
   (`partial_build_unsupported`).

## Builds: when a mart should be incremental

A full `table` is the default. It is always right, and a mart small enough to
rebuild inside the run's budget stays one. Make a mart `incremental` only when
all of these hold:

- Writing it or publishing it is a measured cost (`mb ops run <id>`).
- Most of its rows stay the same from one run to the next. A column that holds
  today's value of something, such as a status, a grade or a name, rewrites
  history whenever it changes. Keep it on a dimension. The template's
  `fct_ecommerce_high_level__variant_days` held the ABC grade, which changed on
  89 of the last 90 days of the sample and would have rewritten every year of
  the fact; it is now on `dim_ecommerce_high_level__variant_grades`.
- It has a primary key of one column.

Then pick the strategy by what the model's logic reads:

| The logic reads | Strategy | What it saves |
|---|---|---|
| only the days it writes, plus a bounded window | `delete+insert` on the date, with a look-back in a dbt var that has a default and bounds | computing and writing. A row that arrives later than the look-back is missed until the mart is rebuilt |
| all history: a running window, the last movement, a first order | `changed_rows`: dbt computes the whole model and writes only the rows that differ from the stored table | writing and publishing, not computing. It equals a full rebuild however late a row arrives |

`changed_rows` is a dbt strategy the e-commerce template installs
(`transform/macros/templates/ecommerce/changed_rows_incremental.sql`). The
mart's config is `incremental_strategy: changed_rows`, its `unique_key`, and
`on_schema_change: append_new_columns`.

- **Sort it, and partition only a large one.** Publish copies each file that
  changed and links the rest, and a deleted row changes its whole file, so a
  mart of one file is copied whole by any run that changes it. `sorted_by` the
  date. Partition by month only once a month reaches the target file size
  (Storage, above), and run `mb check` after: a partitioned write can leave row
  groups out of date order, which it refuses.
- **Postgres** gains little from a delete and insert that it must then vacuum.
  The template sets `materialized` to `incremental` on `duckdb` and `table`
  elsewhere.
- **A sync** reads only a `table` mart. Build a small one over the fact.
- **Prove a later run before you merge one.** A first build always looks right
  (`sql.md`, Proving an incremental model).
- **When you change one, rebuild it.** An incremental model keeps the rows
  earlier runs built, so your change reaches only the rows a later run writes.
  Rebuild it from scratch after you change its SQL, a seed or macro whose values
  it stores, or its `sorted_by` or `partitioned_by`; after you turn a `table`
  into `incremental`; and after its source is loaded again. Name the command
  below in the pull request, so it runs with the deploy.
- **Its incremental branch compiles without a warehouse**, since `mb check` and
  `mb build` compile it: read `{{ this }}` in a subquery, not through
  `run_query` or a relation lookup such as `adapter.get_relation`.
  Write the branch as `{% if is_incremental() %}`. It needs no
  `flags.WHICH != "compile"` beside it. `mb check` judges the policy tags of the
  SQL a later run builds, with or without that guard.
- **Rebuilding it** from scratch on a deployment, in the jobs service:
  `mbr run chain --args '{"full_refresh": true}'`. It is dbt's
  [`--full-refresh`](https://docs.getdbt.com/reference/resource-configs/full_refresh):
  every incremental model the run builds is built from nothing, keeping its
  partitioning and sort order. A model with `full_refresh: false` is not.
  `changed_rows` asks for it when a column was removed or changed type. On
  `duckdb`, add `"select": "+<mart>"` to build only that mart and its upstream
  models (Build only what changed). `--json` prints the run and each step. A
  person decides to run it (`sql.md`).
- **A rebuild reads every source row again** and publishes what it gives, so a
  closed period can change. Run `mb verify-baseline` before it, and `mb verify`
  against that baseline after (`mb verify --help`).
- Prove a full rebuild gives the same table, row for row. A closed period
  still changes only with `expected_changes`.
- `microbatch` buys recoverability, not speed: its authors measured 71 s
  against 28 s for a full refresh
  ([MotherDuck, microbatch](https://motherduck.com/blog/microbatch-dbt-duckdb/)).

## Queries: as few as the page needs

- Read every date window of one dataset in one query: each measure filtered
  to its window (`total_net_sales_excl_vat | where(date >= @a, date <= @b)`),
  not one query per window. Check on sample data that the folded answer
  equals one query per window, sums, counts, ratios and a split included.
- Ask for the freshness date in the same query as the numbers when the read
  can assume the usual answer and read again only when it was wrong.
- Through the API a query costs far more than its scan: the semantic layer
  compiles it, and every read is authorized, audited and stored. One query
  fewer beats any scan you can speed up below it.

## Parallel: no waterfalls

- Queries that do not depend on each other start together, as a page's
  blocks do.
- Wait for every one of them to settle before answering, also when one fails,
  so no query runs on after the answer has gone.

## Filters: narrow the scan

- A query split by a breakdown also filters the whole query to the span of
  its windows, so it groups only members with rows in them and stays under
  the 1,000-row page.
- On DuckDB, a query with only filtered measures and no filter of its own
  scans the whole fact: a measure's filter does not reach the scan. Sorting
  (above) cannot help it; a filter on the span of its windows can.

## Caching: last, and from the semantic layer up

Only after the four layers above are done:

1. **A pre-aggregated mart**, such as daily sales by channel and country, that
   the semantic layer routes a question to when its grain is enough. It stays
   a mart, built and tested like any other, and the detailed fact stays the
   source of truth. `modeling.md` (An aggregate mart, only when measured) holds
   the rules. It pays when a measured query's run is the cost, a coarser grain
   answers the question, and the fact is large enough that the scan shows in the
   timing. Today no aggregate is added: the pinned anfra, 0.26.0, does not
   route to a `PreAggregate`, so the aggregate would have no reader.
2. **A cache of answers between page loads.** The API keeps answers in memory,
   keyed by the served run, the compiled query and the reader's mask set
   (`docs/specs/2026-12-02-compile-each-query-once.md`, "Kept answers"). A
   publish or rollback changes the run, so it empties the cache. Every read
   still asks Cerbos and writes its audit row.
3. **anfra's own query cache stays off**: on 0.24.0 a hit downloaded DuckDB
   extensions, which the stack's network refuses. Every pin since keeps it off
   with `ANFRA_QUERY_CACHE_ENABLED=0`, and the probe proves it on each.
