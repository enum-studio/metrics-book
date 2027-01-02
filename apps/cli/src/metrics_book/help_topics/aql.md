# Writing AQL for a Metrics Book project

AQL is the query language over the project's governed datasets. A query reads
metrics and fields that already exist; it never defines one. Look first, write
second, run third, and read the warnings before you use a number.

## 1. Find what exists

- `mb search "net sales" --json` finds metrics, datasets and terms you may read.
- `mb dataset ecommerce_sales --json` lists a dataset's models, fields,
  relationships and metrics. Field names are `model.field`, such as
  `fct_orders_base__orders.sales_channel`.
- `mb metric total_net_sales_excl_vat --json` gives one metric's definition.
- A field or metric you cannot see looks like a missing one. Do not guess a name.

## 2. Write the query

An explore names measures (metrics, by name), dimensions, filters and sorts.
A metric or field names its own column. A metric piped through a function, or
a constant, needs a name before it, such as
`last_year: total_net_sales_excl_vat | relative_period(dim_ecommerce_high_level__dates.calendar_date, interval(-1 year))`;
without one anfra refuses the query with "Cannot infer a name for this field".
Write a name you give in lower case with underscores, such as `last_year`: in a
project that declares a policy tag, the api refuses a name with a capital letter
for everyone. `mb check` refuses one too (`policy_tags.query_name_capital`) in
`blocks/`, `pages/` and reports. It cannot see a name a script puts together when
it runs, anything inside `${...}`, or an explore with text before it in its string.
These run in the ecommerce template.

One number for one month. `@2026-09-01` is a date literal, and `| month()`
cuts a date to its month:

```
explore { measures { total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-09-01 } }
```

A breakdown is a dimension in the query, never a second metric: ask for the
metric by the field. For one value of it, filter the query, or limit the
measure: `web: number_of_orders | where(fct_orders_base__orders.sales_channel == 'web')`.
A page's tile, trend line or table column takes the same as `where`. A dimension may carry an alias before its field, and `sorts`
takes an alias or a measure with `asc` or `desc`:

```
explore { dimensions { sales_channel: fct_orders_base__orders.sales_channel } measures { total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-09-01 } sorts { total_net_sales_excl_vat desc } }
```

A date grain on a dimension, and the same metric a year earlier. A period
comparison is never a second metric; shift the first one:

```
explore {
  dimensions { period: dim_ecommerce_high_level__dates.calendar_date | month() }
  measures {
    value: total_net_sales_excl_vat,
    value_year_before: total_net_sales_excl_vat | relative_period(dim_ecommerce_high_level__dates.calendar_date, interval(-1 year)),
  }
  sorts { period asc }
}
```

With `| week()`, go back 52 weeks instead: `interval(-364 day)`. A year moves days
into another week, and can add two weeks together.

A date range, and a plain field filter. Separate clauses with `and` or a comma:

```
explore { dimensions { day: dim_ecommerce_high_level__dates.calendar_date } measures { number_of_active_customers } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-23 and dim_ecommerce_high_level__dates.calendar_date <= @2026-11-01 } sorts { day asc } }
```

```
explore { measures { return_rate_items, return_rate_value, size_return_rate_items } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01, fct_orders_base__returns.return_reason == 'size_too_small' } }
```

Row limits are not AQL. Set them when you run it.

Metric modifiers such as `where(...)` and `of_all(...)` belong in a metric's
definition in git, where `mb check` runs it. In
`semantic/datasets/ecommerce_sales.dataset.aml` a plan metric is
`fct_planning_base__daily_targets.total_target_value | where(fct_planning_base__daily_targets.metric_name == 'total_net_sales_excl_vat')`.
In `ecommerce_returns.dataset.aml` the cancellation rate divides by
`(...) | of_all(fct_orders_base__orders.cancellation_reason)`, so the
denominator ignores the breakdown. Read a metric's definition before you
break it down by a field it modifies.

A metric that calls `unique()` averages over a list of rows. With no
breakdown, `unique(dim_ecommerce_high_level__dates.calendar_date)` lists every
day of the dates model. Broken down by a second dimension that several facts
share, anfra 0.30 lists the (dimension, day) pairs of one model: the one with
the fewest joins, then the first in the dataset's `models:`, whichever fact
the metric sums. A one_to_one join counts both ways, whichever side it is
written from, and the dimensions compete too. A path through a
`many_to_many` join, such as an "in force on" date range, ranks below every
other path, however short or early in `models:`. Where only such paths
reach, anfra reads from the `unique()` model and walks the fewest joins; of
two equally short, the `many_to_many` listed first in the dataset's
`relationships:` wins, whatever the `models:` order. So a metric over one fact
in force can list another's days, and `mb check` warns. A model lists only its rows
that join each model on its way to the breakdown, so a dimension that
reaches it through a fact lists that fact's days. A filter does not switch
it; a breakdown does. `mb check` warns with `semantic.unique_source_other_fact`
unless the model is the metric's own fact, or reaches the breakdown through
no other fact (a `fct_` model, or the project's fact-mart prefix), and is
the `unique()` model, the breakdown, a dimension
joined to the `unique()` model by `-` (or any short form but `>`), or a dimension through which the
metric's own fact reaches both the `unique()` model and the breakdown.
One finding per metric, dataset, `unique()` fields and
listed model, with every breakdown that lists it, and the `own` and
`candidates` of the first. When only some of those breakdowns get a pin, or
their pins together do not clear them all, it is one finding per breakdown
instead, each with its own `own`, `candidates` and suggestion.
Known limit: a `one_to_one` partner with missing rows narrows the list
without a warning.
anfra's maintainers call two equally short paths ambiguous and advise
switching the other fact's join off; naming the metric's own joins does not
choose (https://github.com/holistics/anfra/issues/210).
Fix the definition in git: start from the metric's fact, such as
`fct_marketing_base__ad_spend | group(dim_ecommerce_high_level__dates.calendar_date) | select(x: sum(fct_marketing_base__ad_spend.marketing_spend_excl_vat_eur)) | avg(x)`,
to average over that fact's own days, or switch the other fact's join to the
`unique()` dimension off with
`| with_relationships(relationship(<fact>.<key> > <dimension>.<key>, false))`,
or `relationship('<name>', false)` for a join declared as a `Relationship`
block, as the warning's suggestion writes. A fact in force only cannot start a
`group()` (anfra refuses the fan-out), so its warning offers the pin alone,
such as `relationship('<other_block>', false)`. A pin is printed only where,
applied, the metric's own fact is the first fact the breakdown reads. Where
none is, the suggestion offers the `group()` form alone, or starts
`No single with_relationships pin fixes it:` and says either which models the
fact reaches only through the models a pin would take out, or that no pin
makes it the fact listed. It names no join to add: a join added to the fact
can still leave anfra listing another model's rows. Change the definition or
the dataset's joins and rerun `mb check` until the warning clears.
Write joins with the short forms anfra
documents: `>` for many_to_one and `-` for one_to_one. A `with_relationships`
that names the metric's own joins does not choose the fact.
A metric meant to list a dimension's rows, such as one row per channel per day,
states every join from that dimension to the `unique()` model and the
breakdown as active, and the check reads it as intended:
`| with_relationships(relationship(dim_ecommerce_high_level__channel_days.channel > dim_ecommerce_high_level__channels.channel, true), relationship(dim_ecommerce_high_level__channel_days.calendar_date > dim_ecommerce_high_level__dates.calendar_date, true))`.
anfra compiles the same query with it. When a dimension is listed, the
warning's suggestion ends with this form.

## 3. Run it

```
mb query --dataset ecommerce_sales --file sales.aql --limit 2 --json
```

- Give exactly one of `--aql TEXT` or `--file PATH`. A file avoids shell quoting.
- `--limit` caps the rows (1 to 50,000; the API default is 1,000).
  `--page-size` (up to 1,000) and `--sort column:desc` shape the first page.
- `--json` returns the page, `total_rows`, `has_more`, `warnings`, `result_id`
  and decimal strings, unrounded.
- `--csv result.csv` downloads the whole result to a new private file.
- `mb query-results show ID --cursor CURSOR` reads another page of a stored
  result without asking anfra again. `mb query-results csv ID --output FILE`
  downloads it again. Stored results expire after 24 hours.

## 4. Read the warnings

A warning is not a refusal: the query ran, and the number may not mean what you
asked. Each names a `field` and `metric` and carries a `suggestion`.

- `filter_not_applied`: the field does not reach the metric, so the filter did
  nothing to it. Remove it, or ask a metric the field does reach.
- `breakdown_not_applied` is the same for a dimension: the metric repeats.
- `warnings_incomplete`: relationships were still being read. Run the query
  again.
- `warnings_not_checked`: repeating will not help. A query that uses
  `where`, `of_all`, `of_all_except`, `select` or `with_relationships`, one over
  64 KiB, and multi-field `and` or `or` filters are not checked. Silence says nothing about whether each
  field applied, so check the figure against a simpler query. If it says that
  measures may not stand beside each other, ask for each in a query of its own.

## 5. Refusals you may meet

A refusal carries a `code`, the `field`, the `rule` and a `suggestion`.

- `invalid_query`, or an anfra compile error in `detail`: the AQL is wrong.
  `detail.message` shows anfra's words with paths, hosts and stored values
  removed. Fix what it names, such as a missing field or a stray `}`.
  `The query names a column tenureMonths` means a capital letter: write the
  lower case name it suggests.
- `engine_query_failed`: the AQL compiled but the warehouse failed. Read
  `detail`; if the query is sound, run `mb ops doctor --json`.
- `engine_out_of_memory`: the engine had no memory left for the query. Retry in
  a few seconds; if it fails again, narrow the period or select fewer columns.
- `unrelated_dimensions`: the dimensions share no relationship, such as
  `fct_orders_base__returns.return_reason` with
  `fct_orders_base__order_costs.order_cost_type`. Query each separately.
- `measures_not_together`: one query would answer some of these measures wrong.
  `rule` says which of two causes it is. Send the queries `suggestion` lists, with
  the same filters and breakdowns, and join their rows yourself.
  - They count the same thing, such as days or shops, by different joins. Two
    conditions written differently, such as `a | where(shops.shop == 'A')` beside
    `b | where(shops.shop == 'B')`, are refused too.
  - The breakdown does not split one of them, as ad spend by order, and two or
    more others have rows of their own. Its total would be missing in the rows
    only a later one has, and anything worked out from it would be wrong there.
- `measure_counts_two_ways`: one measure is built from two such parts. Ask for
  the metrics it is built from, each in a query of its own, and combine them.
- `masked_field_filter`: a policy tag hides this field from you, so you cannot
  filter on it. Remove the filter.
- `masked_field_use`: select a masked field as a plain column, or use an
  aggregate its tag allows, as `suggestion` says. A query that names a measure
  its own tag hides from you may do no arithmetic of its own either.
- `masked_field_denied`: leave the field out; its tag blocks it.
- `masked_field_passthrough`: while a field is masked for you, no `sql_*`,
  `agg_*` or `ai_*` call is allowed. Use AQL functions.
- `passthrough_not_allowed`: a passthrough must name a function that reads only
  its arguments, as a plain quoted first argument: `sql_text('lower', field)`.
  Never pipe a value into one. `ai_*` is always refused. A definition in git
  that calls a function reading files, relations, SQL text, settings, the
  catalog or a sequence is refused too: read that in a dbt model.
- `row_scoped_passthrough`: row rules limit your rows on this dataset, so no
  passthrough at all. Use typed AQL functions.
- `row_scoped_expression`: under row rules, arithmetic, casts, comments,
  `matches`, and functions other than aggregates, date grains, metric
  modifiers, `case` and `coalesce` are refused. `like` and `ilike` take only a
  quoted pattern with no backslash, and a number at most six decimal places
  and 19 digits. Under a row rule no AQL that computes
  runs, whether you typed it or it came from a page or report in git. Filter
  with plain comparisons, and put the computation in a governed metric or a
  dbt model.

Never work around a masked or row-scoped refusal. It is access working.

## 6. Where definitions live

Metrics, fields and datasets are written in AML under the project's
`semantic/` folder and change in git, through review. No query, MCP tool or
screen writes one. To add a metric, edit the files there and run `mb check`.
Reports ask the same questions: see `mb help reports`.

## Read more

- The [AQL reference](https://amql.org/docs/reference/aql) and the
  [AML reference](https://amql.org/docs/reference/aml) hold the full syntax.
- `mb skills sync` installs anfra's own AQL skills (`aql`, `write-aql`,
  `validate-aql`, `run-aql`, `lookup-values`) into the project's `semantic/`
  area, from holistics/anfra-skills at the SHA in `skills.lock.yml`.
