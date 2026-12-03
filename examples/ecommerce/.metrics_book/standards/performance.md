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

## Find the opportunities

These are DuckDB's own tools and mb's; start with them. Use them from the
cheapest up, and keep each finding with its measurement:

| Question | Tool |
|---|---|
| Which models take the longest to build | `mb ops run <id>`: the slowest models with their 7-day median |
| How a served query or a model is planned | `mb ops explain query:<audit id>` or `mb ops explain model:<unique id>` |
| Whether each mart is laid out for its date filter | `mb marts build --out <folder>`, then `mb marts layout <folder>`: rows, row groups, bytes and the date column each mart is in order of. `mb check --all` refuses a fact mart built out of date order |
| Whether a change kept every number | `mb marts build` before and after the change, then `mb marts compare <before> <after>`: a verdict per mart (`same`, `summation_noise`, `same_apart_from` the columns named with `--regenerated`, or `differs`) and the columns that differ, with counts, never values. It exits 1 only on `differs`. The e-commerce template's `refund_line_id` is dlt's `_dlt_id`, new on every load: `mb marts compare <before> <after> --regenerated refund_line_id` |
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

Every fact mart ends its final select ordered by its date join column:

```sql
select *
from final
order by order_created_date
```

The e-commerce template writes the same with a macro,
`{{ order_by_date("order_created_date") }}`, so its marts stay portable. Its
20 fact marts are sorted this way. `dbt_rules`, which `mb check` runs, refuses
a mart whose name starts with a prefix in `models.date_ordered_prefixes`
(`fct_` by default) and whose final select has no `order by`. A project sets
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
| `duckdb` | the `order by` above | marts are Parquet files. Each row group, 122,880 rows by DuckDB's `COPY` default, keeps the minimum and maximum of every column, and DuckDB skips a row group whose dates miss the window, also when the filter is on the date dimension's column |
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
group spans all dates.

```sql
select row_group_id, stats_min, stats_max
from parquet_metadata('<marts dir>/<run>/fct_orders_base__order_lines.parquet')
where path_in_schema = 'order_created_date'
order by row_group_id;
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

Sort before you split a DuckDB mart into files by date (`partition_by` in
the external config): the row group statistics already skip the rows, and
many small files each cost an open. Split only when a measurement shows it
helps.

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
  Metrics Book serves marts as views over Parquet by design, so that is a
  change to the stack, proposed with a measurement, not a model change.
- **Read the plan.** `EXPLAIN ANALYZE` shows each step's time; a scan without
  a pushed-down filter for a filter applied later reads more than it needs
  ([Tuning workloads, Profiling](https://duckdb.org/docs/1.5/guides/performance/how_to_tune_workloads#profiling)).
- **Newer DuckDB prunes pages too.** From 2.0 DuckDB writes and reads the
  Parquet page index, so a filter can skip pages inside a row group
  ([2.0 docs, Parquet, Partial reading](https://duckdb.org/docs/2.0/data/parquet/overview#partial-reading)).
  That arrives with an upgrade of the pinned DuckDB and anfra, not by a
  setting.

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
   timing. Today no aggregate is added: the pinned anfra, 0.24.0, does not
   route to a `PreAggregate`, so the aggregate would have no reader.
2. **A cache of answers between page loads.** The API keeps answers in memory,
   keyed by the served run, the compiled query and the reader's mask set
   (`docs/specs/2026-12-02-compile-each-query-once.md`, "Kept answers"). A
   publish or rollback changes the run, so it empties the cache. Every read
   still asks Cerbos and writes its audit row.
3. **anfra's own query cache stays off** on 0.24.0: a hit downloads DuckDB
   extensions, which the stack's network refuses.
