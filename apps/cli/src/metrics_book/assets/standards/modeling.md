# Modeling: what the agent asks, and what it decides

If `.metrics_book/conventions.md` exists, read it first.
It changes only the style rules it lists, counts only when `mb check` passes,
and never overrides the core rules.

The person directing the agent is often a technical business user. They know
the outcome they want and where the data comes from. How to structure dbt
models, choose a grain or write a metric is not their job, and they should
not need to learn it. So the agent asks business questions and takes the
technical decisions itself, by the tables in this file.

Each decision has an example from the e-commerce template.
`docs/design/ecommerce_marts.md` is the authority on the template's models;
the examples show how the rule applies. How to write a model once it is
chosen is in `sql.md`; how to name it is in `naming.md`.

For AML and AQL syntax, use the [AML reference](https://amql.org/docs/reference/aml) and [AQL reference](https://amql.org/docs/reference/aql).

## What the agent asks, and what it decides

| The agent asks, in business words | The agent decides, by the standards |
|---|---|
| What counts (is a cancelled order an order? a test order? a return?) | which layer each piece of logic belongs in (as far upstream as it can go) |
| Which date a number belongs to (ordered, shipped, paid) | the grain of each model, fact or dimension, new mart or an existing one |
| Which currency, and with or without VAT | names of models, columns and metrics |
| Who should see it | keys, joins, materialisation, incremental strategy |
| How fresh it must be | tests, documentation, the dataset a metric belongs to |

A question goes to the person only when the terms, the template and the
existing metrics do not answer it. Each question offers the likely answer
with an example, and never uses a technical term the person would have to
look up.

- Right: "Cancelled orders are usually left out, so 1,204 orders last week,
  not 1,260. Leave them out?"
- Wrong: "Should the fact model filter on `is_cancelled_order`, or should
  the metric apply it as a dimension filter?"

## From outcome to working numbers

The `build_from_outcome` skill is the entry point for any request phrased
as an outcome ("I want to see which channels bring customers who come
back"):

1. Restate the outcome in business words: the question, the numbers, the
   breakdowns, the period.
2. Search what exists: metrics, terms, datasets, marts, sources and
   template items (`mb search`, the catalog). Reuse before building.
3. Work out what is missing in each layer, from source up to report, and
   the business questions that decide it (the table above).
4. Confirm the plan with the person in plain words: what a row means, which
   numbers will appear, with an example.
5. Build from the bottom, each layer with its own skill (`add_source`,
   `model`, `define_metric`, `build_report`, `manage_access`) and its
   standard.
6. Prove the numbers (the last section of this file).
7. Report back in business words: what can be seen now, where, by whom, and
   anything decided along the way.

## Which layer logic goes in

Logic goes as far upstream as it can, so every model and metric downstream
gets it for free and it is written once.

| The logic | Goes in | Example |
|---|---|---|
| renaming, types, ids as text, UTC, VAT and currency in the names, a flag worked out from one row's own columns | staging | `is_cancelled_order` from the cancellation time, in `stg_orders_base__sample_ecommerce_orders` |
| a business rule, a calculation over rows of one topic, a step two marts share | intermediate, in the topic's base package | net sales excl VAT per line, in `int_orders_base__calculate_order_line_amounts` |
| the final grain, with the attributes people break numbers down by | a mart in the base package | `fct_orders_base__order_lines` |
| logic that needs two base packages | a mart in the high-level package | daily campaign results, joining spend (`marketing_base`) with the orders each campaign brought (`orders_base`), in `ecommerce_high_level` |
| a sum, an average, a rate or a ratio over many rows | a metric in the semantic layer, never a mart column | `average_order_value_excl_vat` is `total_net_sales_excl_vat / number_of_orders`, in AML |
| an average or a ratio of groups | the total of the top over the total of the bottom, `safe_divide(sum(a), sum(b))`; never `avg` or `sum` of an average, a median or a ratio. A mart keeps the top and the bottom as columns, never only the result of a ratio over many rows. A rate one row is valued at, such as a VAT rate, an exchange rate or an expected return rate, is a column like any other | the price per unit of a country is all its money over all its units, not the average of each order's price |
| a period comparison | the query, never a model and never a metric (`naming.md`) | net sales against last year: one metric, run on two periods |
| a breakdown, or one value of it | a dimension, and the query that names it with the metric; never a metric (`naming.md`) and never a mart per breakdown | orders by channel: `number_of_orders` by `sales_channel` |
| a currency conversion | an intermediate model per money entity, `int_<package>__<entity>_convert_to_<currency>`, through the conversion rate base package's macros; never the semantic layer, a metric or a report (Money in more than one currency, below) | `int_orders_base__orders_convert_to_eur` gives each order's `_local` amounts their `_eur` twins at the rate of the order's day |

### Leave rows out, or flag them

| When | Do | Example |
|---|---|---|
| no metric, report or person should ever count the rows | leave them out in an import CTE (staging keeps every row), and say so under the mart's Key business rules | test orders, about 0.5% of the sample orders |
| some metric counts them, or a person may want to | keep them and flag them with an `is_` or `has_` column | cancelled orders: `cancellation_rate` counts them and `total_net_sales_excl_vat` leaves them out, both through `is_cancelled_order` |
| the terms and existing metrics do not settle it | ask (What counts), with the likely answer and the number both ways | |

### Lists, JSON and structs

The semantic layer has five dimension types: `text`, `number`, `date`,
`datetime` and `truefalse`. A list, a JSON value or a struct cannot be a
dimension, a filter or a measure, so it becomes rows and typed columns before
the mart. Do this in dbt, never with a function in AML or AQL.

dlt only loads; dbt does every transformation. A pipeline loads nested data
as JSON (`max_table_nesting=0`, `pipelines.md`, Nested data), so each list or
object lands as one JSON column on its row. Staging unpacks it with two macros
`mb init` writes into every project, in `transform/macros/json_values.sql`:
`unnest_json_array` gives one row per element of a JSON list, with the element
and its `element_position` from 1, and `json_value_text` gives the value at a
path of keys as text, which the model casts. A model
calls these and never a database's own JSON function.

| When | Do | Example |
|---|---|---|
| each source row holds a list of records | a staging model per list unnests it with `unnest_json_array`, named for the column (`sql.md`, File names), and pulls each key into a typed column with `json_value_text`. The source then feeds two staging models, so a row of the evaluator exceptions seed excuses it from `fct_source_fanout` (`sql.md`) | the sample's orders hold their discount codes as JSON; `stg_orders_base__sample_ecommerce_discount_codes` gives one row per order and code, with `discount_code`, `discount_code_type` and `discount_code_amount_incl_vat_eur` |
| a child row needs a key | the parent key plus the element's position, through `dbt_utils.generate_surrogate_key`, or the element's own id when it has one. The parent key, such as `order_id`, links the row to its parent | a refund line has no id of its own: `refund_line_id` is made from `refund_id` and `element_position` |
| each source row holds an object with known keys | pull each needed key into a typed column in its row's staging model with `json_value_text`, a dotted path for a nested key | a `shipping_address` column holding `{"country_code": "DK"}` gives `{{ json_value_text("shipping_address", "country_code") }} as shipping_country_code` |
| a list of plain values that people filter or break numbers down by | a model with one row per parent and value, from `unnest_json_array` and `json_value_text("element")`, related to the parent in AML. A filter on that value then finds its parents | product tags: one row per product and tag, so "products tagged `sale`" is a filter on `tag` and a count of products per tag is a breakdown |
| a JSON value or list nobody asks about | keep it out of the marts, or leave it in a mart undeclared in AML | a webhook's raw payload |

A list or JSON column that stays in a mart is served like any other, but no
AML field may point at it. When the person asks for a number that needs one
of these values, model it as above. Ask only which values count when the
source does not settle it.

## Money in more than one currency

Money is converted once, in dbt, at the rate of the day it belongs to. Marts
carry each amount twice: as it was charged, and in the currency the business
reports in. The semantic layer and reports only add up what the marts hold;
they never convert.

| Part | Where | Example |
|---|---|---|
| the rates | the conversion rate base package, `conversion_rates_base`: the staged rates; `int_conversion_rates_base__fill_every_date`, which gives every day the last rate published on or before it; and `dim_conversion_rates_base__exchange_rates`, one rate per day and currency | a Saturday's DKK rate is Friday's, never Monday's |
| the conversion | one intermediate model per money entity, in the entity's own base package, named `int_<package>__<entity>_convert_to_<currency>`, which calls one of the four macros below | `int_orders_base__orders_convert_to_eur` |
| the marts | `<amount>_local` beside a `currency_code` column, and `<amount>_<currency>` beside it | `net_sales_excl_vat_local`, `currency_code`, `net_sales_excl_vat_eur` |
| the metrics | a sum of the converted column. A `_local` metric is valid only broken down by currency, because a total across currencies adds kroner to euros | `total_net_sales_excl_vat_eur` sums `net_sales_excl_vat_eur` |

The conversion model reads the entity's staged or intermediate model and
passes it to the macro that fits:

| The amounts are in | Into | Macro |
|---|---|---|
| the currency a column names | one currency | `convert_currency_from_currency_column_to_same_currency` |
| one currency | the currency a column names | `convert_currency_from_same_currency_to_currency_column` |
| the currency a column names | the currency another column names | `convert_currency_with_to_and_from_currency_columns` |
| one currency | another currency | `convert_currency_with_no_currency_column` |

```sql
with

    orders as (select * from {{ ref("stg_orders_base__shop_orders") }}),

    final as (
        {{
            convert_currency_from_currency_column_to_same_currency(
                relation="orders",
                date_column="order_created_date",
                currency_column="currency_code",
                convert_to_currency="EUR",
                columns_that_should_be_converted=["net_sales_excl_vat_local"],
                pattern_to_remove_from_converted_column_names="_local",
            )
        }}
    )

select *
from final
```

The macro returns every column of the relation and each converted column,
named without the pattern and ending in the currency:
`net_sales_excl_vat_local` gives `net_sales_excl_vat_eur`, a
`decimal(18, 4)`. Every converted column gets a `not_null` test limited to
rows that have the local amount, so a missing rate fails the build instead
of dropping money from a total:

```yaml
- name: net_sales_excl_vat_eur
  data_tests:
    - not_null:
        config:
          where: "net_sales_excl_vat_local is not null"
```

- **Which date**: the day the amount belongs to, the same answer as "Which
  date a number belongs to" above. An order converts at the order's day, a
  refund at the refund's day. Ask when the terms do not settle it.
- **Which currencies**: the dbt var `accepted_currencies` in
  `dbt_project.yml`, which must hold the rate source's base currency. A
  macro refuses a currency outside it when the model compiles, and the
  rates dimension keeps only those currencies.
- **The currency code first**: a wrong code converts at the wrong rate with
  no error, so codes are checked and fixed in staging, before conversion.
- **A corrected rate** moves the converted numbers of its days on the next
  build. When those days are in a closed period, the pull request lists the
  metrics that move in `expected_changes`.
- **One currency only**: a project whose money is all in one currency names
  it in its columns (`_eur`) and has no conversion models. The conversion
  rate base package and its macros stay ready for the day a second currency
  arrives. The e-commerce template sells in EUR only, so it converts
  nothing.

## When a source gets its own base package

Packages are topics, not systems. There is no `shopify_base`.

| When | Do | Example |
|---|---|---|
| the new source holds a topic a base package already covers | add a staging filler to that package and register it in `transform/macros/staging_adapters.sql` | wholesale and retail fillers both fill `stg_orders_base__orders`; the contract unions them, and intermediate models read only the contract |
| the source brings a topic no package covers | a new base package named for the topic | product reviews from a review platform: `reviews_base` |
| one source spans several topics | stage each table in the package of its topic | `sample_ecommerce` feeds nine base packages: `orders` and `order_lines` go to `orders_base`, `ad_spend` to `marketing_base`, `web_sessions` to `web_analytics_base`, `complaints` to `service_base` |

## When logic is intermediate

| When | Do | Example |
|---|---|---|
| a mart would mix several steps | split it into `int_` models, one step each, named by their verb | |
| two marts need the same step | one `int_` model that both read | `int_orders_base__find_first_orders`, read by the orders mart and the order lines mart for `is_first_order` |
| a CTE is about to be copied into a second model | move it into an `int_` model | |
| a calculation deserves a unit test of its own | give it its own `int_` model, so the test's input rows stay small | VAT removal, in `int_orders_base__calculate_order_line_amounts` |
| the model only selects and renames | no `int_` model; staging renames, and a pass-through mart is tagged `no_logic` | |

## A new mart, or extend one

| When | Do | Example |
|---|---|---|
| the new columns describe the same thing at the same grain, in the same package | add them to the existing mart | `has_discount_code` is a column of the orders mart, not a mart of its own |
| the grain differs | a new mart | refunds are per refund line, not per order line, so they get their own mart |
| it needs data from two base packages | a new mart in the high-level package | daily campaign results in `ecommerce_high_level` |
| the join would repeat rows of the mart (one order, many refunds) | a new mart at the finer grain; never fan out an existing one | |
| the same numbers by another breakdown | no new mart: the dataset relates the marts, and the breakdown is a dimension | net sales by brand: brand comes from the products mart through the dataset's relationship |

Adding a column to a mart is safe. Changing what an existing column means
moves the numbers of closed periods, so its pull request lists the metrics
that move in `expected_changes`.

## An aggregate mart, only when measured

An aggregate mart is a pre-aggregated copy of one fact at a coarser grain, so
the semantic layer can answer a question from fewer rows. When it pays is in
`performance.md` (Caching); this section decides what one is. The rules:

1. **Added only when measured.** A query's run, not its compile, is the cost.
   Show it with anfra's own timings or `mb ops explain query:<audit id>` on the
   deployment's data size, and record the numbers in the pull request. Fewer
   queries, storage layout and filters come first, in the order of
   `performance.md`.
2. **Where it lives.** In `aggregates/` inside its mart's package, named
   `agg_<package>__<objects>_<grain>` (`naming.md`), such as
   `agg_orders_base__order_lines_daily_channel`. It reads its own mart only,
   never staging or another mart.
3. **What it holds.** Additive measures only: sum, count, min and max. A ratio
   or average is stored as its numerator and denominator. A distinct count is
   never pre-aggregated, because its parts cannot be added back together.
4. **Proved against its mart.** A dbt test proves that each measure's total
   over the aggregate equals the mart's, grouped by the aggregate's grain. Write
   it as a singular test that selects the grain columns where the two sums
   differ, one test per aggregate, and name the measures it compares. The
   project has no generic test for it yet; add one when a second aggregate
   needs the same comparison.
5. **Built and published with its fact.** It is built in the same run and
   published in the same generation as its mart, so it is never ahead of or
   behind the fact.
6. **Laid out like a fact.** Sorted by its date, then by the dimension filtered
   most, as `performance.md` (Storage) says for facts.
7. **Declared in AML.** It is a `PreAggregate` on its dataset, with
   `time_granularity` on its dimensions, `aggregation_type` on its measures and
   `persistence: ExternalPersistence { table_name }`. Routing is anfra's: the
   project writes no routing of its own, and no metric or dataset reads an
   aggregate directly.
8. **Kept few.** An aggregate that no planned query would use, or that a
   coarser aggregate already covers, is removed. More than three on one dataset
   needs a decision note under `docs/decisions/`.

Intended checks for rule 8, planned, built when anfra routes pre-aggregates:
`mb check` refuses an aggregate that no planned query uses, one a coarser
aggregate of the same mart already covers, and a dataset with more than three
aggregates and no decision note. None exists today.

### What holds today

Add no aggregate mart. anfra 0.30.0 does not route queries to a `PreAggregate`;
the maintainers asked for it in
[holistics/anfra#185](https://github.com/holistics/anfra/issues/185). An
aggregate nothing routes to is cost with no reader, and pointing a dataset at
it would split a metric's definition in two. The rules above are ready for the
day anfra routes.

This stops being right when the pinned anfra routes a query to a
`PreAggregate` and a test proves the routed answer equals the fact's. Then
the first aggregate comes with a measured query (rule 1), and the planned
checks and the `aggregates/` layer in `sql.md` come with it.

## How to pick a grain

One grain per model, said first in its description (`sql.md`, The model
description template), and the primary key is
the grain. A model names its primary key one of three ways: `primary_key: true` on the
column in its AML, a dbt primary key constraint, or one column tested `unique`
and `not_null`.

| When | Grain | Example |
|---|---|---|
| the source records events one by one | one row per event, the finest the source gives | one row per order line; one row per refund line |
| a header has lines | amounts that live on lines go on the line model; amounts only the header has stay on the header model | net sales per order line; the transaction fee and the shipping price per order |
| the source sends a summary | the source's grain; never invent a finer one | ad spend per day and campaign; web sessions per day, channel and device |
| a state is measured at points in time | one row per thing per point | stock per variant, warehouse and Monday, from `inventory_snapshots` |
| an entity | one row per entity, with its current attributes | one row per customer in `dim_customers_base__customers` |

An amount that exists only on the header is never spread over the lines
unless a business rule says how. That rule is a question for the person.

Compare each dataset metric alone by a child fact's copied parent key or date
and by the parent's field, with the same filters. Hide that copy when values
or members differ. Another requested metric can change join context and hide
a difference. A key or date on a model at the same grain may stay visible when
those comparisons match; this includes attributes of that
same event, such as the customer and cancellation status on order line profits.
An orders fact's own customer key is a direct relationship to the customer,
not a header key copied onto a child fact, and stays visible. Ordinary child
attributes, such as its sales channel, are outside this key/date rule and may
differ from the parent's breakdown. A child's own event or observation date
is independent of the parent's event date and stays visible. Its copied parent
timestamp follows the copy rule. Keep the comparisons in the semantic oracle.

Read query warnings before interpreting a filter or adding breakdown rows.
The service decides from each named metric's definition and the dataset's
relationships whether each field reaches it. An ignored field gets `filter_not_applied` only when each filter
clause names one distinct field. Comma-separated clauses and same-field `and`
are checked. Multi-field `and` and `or` clauses are not checked: the engine can
semi-join through the other field instead of filtering the metric's rows.
On August 2026 sample gross profit, `web and reason == 'no_such_reason'` reads
0.0000 and `web and reason == 'size_too_small'` reads 6,549.2300; comma clauses
read 6,549.2300 either way. `size_too_small OR web` reads 13,810.7864 and
`no_such_reason OR web` reads 6,549.2300. Both combined forms get
`warnings_not_checked`.
`filter_applied_through_relationship` names an AML relationship crossed toward
its one side: whole keys with a match are kept. Direct to-one joins do not warn.
`breakdown_not_applied` identifies a repeated metric under one breakdown field.
Breakdowns with more than one field are not checked.
`warnings_incomplete` asks for a retry while relationships are still read.
`warnings_not_checked` says the query or grouping is outside the check; repeating
will not help. Query-level overrides, ad hoc expressions and uncertain dependency
definitions carry this warning. These warnings never change the numbers.

## Incremental or full

| When | Do | Example |
|---|---|---|
| by default | a full rebuild every run: views for staging, tables for intermediate and marts | every template model but variant days on `duckdb` |
| a model takes more than its share of the transform budget (`perf/budgets.yml`), and its input only grows or has a reliable updated time | `incremental`, `unique_key` the primary key, strategy `delete+insert`, with a look-back window for late records | an order lines intermediate model at a large scale |
| a mart on `duckdb` | marts are DuckLake tables and may be `incremental` when writing or publishing one is a measured cost and most of its rows stay the same between runs (`performance.md`, Builds: when a mart should be incremental). `sorted_by` its date, and `partitioned_by` its month only when a month reaches the target file size (`performance.md`, Storage). Changing one: rebuild it (`performance.md`, same section). A full mart stays `table` | the template's variant days |
| a large mart built in the cloud | `incremental`, with `partition_by` on the row's own date or time column. Each run then copies only the partitions that changed to the server, and any other mart whole (`performance.md`, Storage) | an order fact by its order date |
| a model outside `marts/` | never `partitioned_by`: only marts reach the lake, and partitioning a build-file table does nothing (`dbt_rules.partition_outside_marts`) | |
| the logic looks across all history | never filter its inputs to the new rows: an incremental run then gets it wrong. Keep it full, or on a large mart compute all of it and write only what differs (`changed_rows`, `performance.md`) | `is_first_order`, customer lifetime value, dead stock |

Lay out every fact mart for the date filter the semantic layer applies:
`performance.md` (Storage) says how.

Measure before choosing incremental: `mb ops run <id>` names the slowest
models with their 7-day median, and `mb ops explain model:<unique id>` shows the plan.
The schema follows the layer folder through the project's
`generate_schema_name` macro, which `mb init` writes. Materialization comes from
the layer yml's `anchors:` block, merged into each model with `config: *layer`.
A model that overrides the layer materialization says why in a comment.

## Slowly changing attributes

| When | Do | Example |
|---|---|---|
| the value at the time of the event is part of the event | keep it on the event's row, from the source | an order line keeps the list price it was sold at, so footwear sold before the 8% price rise (day -425 in the sample data) keeps its old price |
| the source keeps the history in a dated table | join to the version in force at the event | cost of goods: the unit cost from the latest `inventory_snapshots` row on or before the order date, not today's cost in `variants` |
| only today's value matters | the current value on the dimension, overwritten each load | whether a customer accepts marketing, for today's mailing list |
| history matters and the source does not keep it | a dbt snapshot, from now on. Tell the person it cannot recover the past | a customer's country over time |

A snapshot's history lives only in the warehouse. Losing the build volume
loses it, and `mb dev reset` does exactly that in development.

## Which dataset a metric belongs to

| When | Do | Example |
|---|---|---|
| it answers one domain's questions | that domain's dataset | `total_net_sales_excl_vat` in `ecommerce_sales` |
| it divides numbers from two domains | the dataset whose models hold both | `return_on_ad_spend` in `ecommerce_marketing` |
| only some roles may see it | a dataset that a policy limits to them; sensitive data never shares a dataset with open data | margins for finance only: the margin metrics stay in `ecommerce_profit`, and a policy grants that dataset to the finance role alone |

Owners are declared once, in `access/domains.yml`. A dataset's owner is the
owner of the domain in its `@tag('domain:<domain>')`; a model's owner is the
owner of its dbt group, which `mb domains sync` writes from the same file. Set
a model's group with `+group: <domain>` in `dbt_project.yml`; never edit
`_groups.yml`.

Cerbos decides who may query each dataset. To restrict rows within it, bind
a dimension to an assigned attribute with an AML `permission` block using
`matches_user_attribute`. Declare the same rule wherever that source is
exposed. The API verifies the filter before serving rows.

## Prove the numbers

- `mb check --area` passes for the areas the change touched.
- A new metric gets a reconciliation test: its total over a known period
  equals the same total computed from raw data, minus the exclusions its
  description names. For `total_net_sales_excl_vat` in one month: the raw
  order lines of that month, with test and cancelled orders left out, sale
  prices and discounts subtracted, VAT removed at each line's own rate, and
  refunds subtracted.
- A change that moves a closed period's number lists the metric in its pull
  request's `expected_changes`. After deploy, `mb verify` fails on any
  number that moved without being listed.
