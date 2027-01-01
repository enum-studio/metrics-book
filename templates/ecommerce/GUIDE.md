# How the e-commerce template defines things

This is how the e-commerce template builds its metrics, terms and pages.
Read it before you write similar ones for your own organisation, then copy
what fits. Every example below is a real file of the template, and every
number is from the dev build (sample data, seed 42, scale 0.1, last day
24 October 2026), so you can run the query and get the same answer.

## What the template holds

The template is a working shop to start from. It holds a source that
generates two years of sample orders, returns, marketing, stock and service
(`pipelines/sample_ecommerce/`); the dbt models that turn it into marts, copied
into your own dbt project under `templates/ecommerce/` in `transform/models/`,
`transform/tests/` and `transform/macros/`, each tagged `template:ecommerce`,
so you edit them as you would a model you wrote; the semantic layer over those
marts, with ten model folders, eight datasets and 115 metrics (`semantic/`);
the metric tree; grouped pages; and the terms (`terms/templates/ecommerce/`).

`mb templates install ecommerce` copies all of it into your project and
records every file with its hash in `templates.lock.yml`. Installing again
changes nothing, and mb never overwrites a file it did not install or one you
changed since.

The id helper installs at `transform/macros/adapter_id.sql`, beside
`staging_adapters.sql`. While the template is installed, the helper is written
and hash-tracked like a template file. Sample removal keeps both files. Full
removal keeps both when the fills file holds the project's own fills or text,
and deletes both otherwise.

`mb templates remove ecommerce` deletes the files the lock lists and takes out
the `packages.yml` entries install added. It lists any file you changed and
refuses to delete those unless you add `--force`. Afterwards `mb check --all`
passes. Items you copied with `mb templates copy ecommerce <item>` are your
own and stay. The warehouse schemas stay until the runner drops them.

## The metric tree

The tree has two roots: expected contribution profit (`total_expected_contribution_profit_excl_vat`,
what the shop keeps) and net sales (`total_net_sales_excl_vat`, how fast it
grows). Every other driver hangs under one of them. The file is
`semantic/metric_tree/templates/ecommerce/metric_tree.yml` in a project.

An edge has a parent, an operator and children:

```yaml
- parent: total_marketing_spend_excl_vat
  operator: product
  children:
    [{ metric: customer_acquisition_cost_excl_vat }, { metric: number_of_new_customers }]
```

- `sum` adds the children, each with `sign: 1` or `sign: -1`.
- `product` multiplies them. `ratio` divides the first by the second.
- `influences` has no formula. It says a driver moves its parent: sessions,
  conversion rate, new customers and returning customer rate move
  `number_of_orders`.

`mb check --all` proves the tree on the dev build:

- every node is a metric of the template, and the graph has no cycle;
- every `tier:north_star` metric is a root, and every `tier:driver` metric
  is reachable from one;
- every `sum`, `product` and `ratio` edge rebuilds its parent for every month
  of the build, to the cent for money and to 1e-6 for rates. A month where a
  divisor is zero is skipped and counted.

The check proves the arithmetic. It does not prove that a driver is the right
one to watch. That is a choice you make when you add the edge.

### Answering a question with the tree

Start at the root the question is about, then walk down to the child that
moved. Take "why did net sales fall in September 2026?":

1. Net sales were 24,984.96 EUR against 30,762.61 last year, down 18.8%.
2. Net sales before refunds is orders times average order value. Orders were
   195 against 212 (down 8.0%). Average order value was 137.73 against 151.29
   (down 9.0%). Both fell, by about as much each.
3. `number_of_orders` has `influences` children. New customers were 58 against
   77 (down 24.7%), more than the 17 orders the month lost.
4. New customers times CAC is marketing spend, so the next question is what
   acquisition cost and spend did.

```
explore { measures { total_net_sales_excl_vat, number_of_orders, average_order_value_excl_vat }
  filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-09-01 } }
```

An `influences` edge tells you where to look, not how much it explains. Only
the arithmetic edges add up.

## How a metric is written

Reusable sums and counts of a model's own columns are hidden measures on
that model. Calculations combining models belong in the dataset, where the
relationships live. Each metric has one owning dataset and uses its measures
and other metrics. One owner keeps domain access, catalog keys and links
unambiguous. The template reuses model measures across domains rather than
sharing a metric between datasets.

Use explicit `one_way` joins by default for star and galaxy schemas, following
[AMQL's filter direction guidance](https://amql.org/docs/aml/joins/filter-direction).
It keeps return, complaint and cost fields from narrowing a rate's sales or
order population.

One-way joins also leave filters behind. Return fields cannot filter order or
line measures, and complaint fields cannot filter delivery measures. Gross
profit filtered to `size_too_small` still reads all selected orders. On-time
delivery filtered to a `late_delivery` complaint still reads all selected
orders. The API returns `filter_not_applied` when a filter cannot reach a metric. Contribution
composites exclude every order-cost and return field from their cost parts;
those rows repeat the total at the other selected dimensions. A cost-type
filter repeats the unfiltered contribution total; these fields do not allocate
contribution. Use Dates for a day's result. Do not add repeated rows.
Child copies of parent keys, dates and population flags are hidden in returns,
order costs and complaints; read them from the parent instead. Hand-written
AQL can still name hidden fields, so hiding does not correct such queries.
Return and order-cost dimensions together are
refused with `400 unrelated_dimensions`; query those facts separately.

All sample amounts are EUR. Money metrics use `[$€]#,##0.00`; the catalog API
preserves that format. Query answers remain unrounded decimal strings.
Page blocks use the metric format for display.

The measure, in `fct_orders_base__order_lines.model.aml` (see the [AML reference](https://amql.org/docs/reference/aml) and [AQL reference](https://amql.org/docs/reference/aql) for syntax):

```
measure total_net_sales_before_refunds_excl_vat {
  hidden: true
  label: 'Total net sales before refunds excl VAT'
  type: 'number'
  definition: @aql sum(fct_orders_base__order_lines.net_sales_excl_vat_eur) | where(fct_orders_base__order_lines.is_sold_item == true) ;;
}
```

The filter that defines a sold item sits inside the measure, so every dataset
that uses the measure gets the same number.

The metric, in `ecommerce_sales.dataset.aml`:

```
@tag('domain:sales.orders')
@tag('unit:money')
@tag('tier:driver')
@tag('direction:higher_is_better')
@tag('rollup:ratio')
@tag('template:ecommerce@1')
@tag('importance:critical')
@tag('owner:commercial')
metric average_order_value_excl_vat {
  label: 'Average order value excl VAT'
  type: 'number'
  format: '[$€]#,##0.00'
  description: '''
  **Definition:** What customers spend on items in one order, on average, before refunds.
  **Question:** Do customers spend more each time they order?
  **Formula:** [Net sales before refunds](/catalog/metrics/ecommerce_sales/total_net_sales_before_refunds_excl_vat) divided by [Orders](/catalog/metrics/ecommerce_sales/number_of_orders).
  **Decision:** Whether a change to baskets or prices was worth keeping.
  **Left out:** shipping, VAT, gift cards, cancelled orders, test orders
  **Watch out:**
  - Refunds are not taken off. It does not fall when an order is sent back.
  - Gift card orders still count. Their money is left out, so they pull the average down.
  **Use instead:**
  - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): how many items customers buy at a time
  - [Item price](/catalog/metrics/ecommerce_sales/average_sales_price_excl_vat): the price of one item
  - [Net sales](/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat): sales with refunds taken off
  **When it moves:**
  - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): same way, more items in the basket lift it
  - [Item price](/catalog/metrics/ecommerce_sales/average_sales_price_excl_vat): same way, dearer items lift it
  **Short name:** Average order value
  **Also called:** AOV, basket size, average basket value
  **Read it by:** dim_ecommerce_high_level__dates.calendar_date, sales_channel, shipping_country_code, customer_type
  '''
  definition: @aql safe_divide(total_net_sales_before_refunds_excl_vat, number_of_orders) ;;
}
```

Ratios use `safe_divide`, because a plain `/` by zero is infinite or fails
the whole query, depending on the warehouse.

The description starts with three required labelled sections, in this order:
`Definition`, `Question`, `Formula`. Each starts at its label and runs to the
next label, so it can span lines. Each fact has one home:

| Section | What the template writes there |
| --- | --- |
| `Definition` | What the number is, in one sentence, two at most |
| `Question` | The question it answers, as a person asks it |
| `Formula` | The calculation in words, following the AQL and the SQL behind any column it reads: what it combines, what one row is and which day it counts on. It links every metric the AQL references by bare name |
| `Decision` | Who decides what with it |
| `Left out` | What is not in the number, as one comma-separated line without links |
| `Watch out` | How it can mislead, as a list. Each item opens with the point as a short sentence |
| `Use instead` | One `- [words](/catalog/metrics/<dataset>/<metric>): what that one shows` line for each metric that answers a nearby question. Keep outside-tool comparisons in `Watch out`, in plain words |
| `When it moves` | What to check first, then one `- [words](/catalog/metrics/<dataset>/<metric>): same way, why` line for each metric it moves with (`same way`, `opposite way` or `either way`). Each pair is written once; the reader sees it both ways |
| `Short name` | What people say aloud, which titles the metric's page |
| `Also called` | Abbreviations and common names, separated by commas |
| `Read it by` | Dimensions available to the metric's dataset |

A link names the metric's dataset and key, and both must exist. A
metric whose label shares a word with another metric's must link at least one
such look-alike in `Use instead`. The word comparison in
`docs/decisions/semantic.md` uses lowercase, drops a final `s` and leaves
out naming words such as "total" and "number".

Sections can use paragraphs, `- ` lists, **bold**, inline `code` and metric
links. They cannot use headings, HTML or images. Keep one idea per sentence
and each line under about 300 characters. Omit an optional section when there
is nothing useful to say. A critical or high metric is warned about a missing
`Decision`, `Watch out` or `When it moves`. Access words and the metric's place
in the tree are generated, never written by hand. Dimensions, datasets and
terms keep their own description shapes.

The `domain:` tag is the metric's domain and its group inside it,
`domain:sales.orders`, and the catalog's tree shows each part as a level. The
dataset keeps the one word, `domain:sales`, which the `sales_viewer` role reads.

The tags, besides `domain:`, `unit:` and the template's:

| Tag          | Values                                                                 | Means                                                      |
| ------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| `tier:`      | `north_star`, `driver`, `guardrail`, `diagnostic`                      | What an area leads with; drivers move its headline metrics |
| `direction:` | `higher_is_better`, `lower_is_better`, `in_band`, `neutral`            | How a change is coloured and how an agent reads it         |
| `rollup:`    | `sum`, `last`, `first`, `average`, `median`, `ratio`, `distinct`       | Whether a month is the sum of its days or must be recomputed |
| `importance:` | `critical`, `high`, `medium`, `low` | Reading order within the area |
| `owner:` | A team, such as `commercial` or `finance` | Who makes decisions with the metric |
| `role:` | `building_block` when applicable | Hidden from area summaries, retained in the full metric list |

`average_order_value_excl_vat` is a driver, higher is better, and a ratio: the
average of a month is not the average of its daily averages, so a page
asks for the month and never adds the days.

## Where the market disagrees

Tools define the same words differently. The template picks one answer per
word, states it in the metric's description, and names the other answer in
`Watch out` or links the other metric in `Use instead`. Here are the choices, with September 2026.

**Net sales** is items sold at their selling price, excl VAT and shipping,
after markdowns, promotional discounts and refunds. Gift cards, cancelled
orders and test orders are out. The chain: gross sales of 27,628.46, less
markdowns of 324.70 and promotional discounts of 446.03, is net sales before
refunds of 26,857.73. Less refunds of 1,872.77 is net sales of 24,984.96.
Gross sales starts at list price, so markdowns show. Shopify starts after the
sale price.

**Refunds** are dated to the order's day, so a month's net sales is what its
orders turned out to be. Shopify dates a refund to the day it was paid.
`total_refunds_processed_excl_vat` gives that view for the ledger: 2,257.73
paid in September against 1,872.77 on September's orders.

**Average order value** is before refunds, as Shopify counts it: 137.73. After
refunds it would read 128.13.

**MER** is net sales over marketing spend: 4.75. Triple Whale's MER, COS and
PNO are spend over revenue, the inverse. If your number is 0.21, it is the
same fact turned upside down.

**CAC** is all marketing spend over new customers: 5,263.14 over 58 is
90.74. Divide by all 167 customers who ordered and it reads 31.52, which says
nothing about winning customers.

**ROAS** counts last click by landing UTM. The platforms' own ROAS is a
separate metric, because each platform counts in its own window and together
they claim more orders than happened. The term file `attribution` has the
three views.

**Conversion rate** is sessions with a purchase over sessions: 2.48% on 6,050
sessions. Orders over sessions would read 3.22% because it counts store and
marketplace orders that had no session.

**The contribution ladder** puts marketing in CM3.

## New and returning customers

A new customer is an identified customer's first order that went ahead, ever.
Some tools use a 30 day window for "new". The template has no window, so a
customer is new once.

Every order carries `customer_type`, with three values:

- `new`: an identified customer's first order.
- `returning`: an identified customer's later orders.
- `unidentified`: no known customer. Every marketplace order is one, because
  the marketplace owns the buyer. So are store orders paid with no receipt
  email or loyalty card.

September 2026 had 195 orders: 58 new (7,309.01 EUR), 110 returning (14,266.31)
and 27 unidentified (3,409.64). The new and returning rates count identified
customers only, so read them beside
`share_of_orders_with_identified_customer`, which was 86.2%.

In that month 167 customers ordered and 109 of them were returning, a
`returning_customer_rate` of 65.3%. Over the whole history every customer is
new once, so returning customers read 0 there. Rates that need a period say
so in `Formula`.

## The contribution ladder and expected returns

The ladder runs from net sales to what the shop keeps. Each step is the one
above it plus or minus named amounts, and each is a node in the tree. The
term file `contribution_margin_ladder` walks September 2026: net sales
24,984.96, gross profit (CM1) 15,461.83, contribution before marketing (CM2)
12,522.98, contribution profit (CM3) 7,259.84.

Returns that have not happened yet are in CM2 and CM3 as expected returns,
only while an order's return window is open. The window is 60 days. After it
closes, an order expects nothing, so a closed month stops moving and shows
what happened. June 2026 expects 0.00, while September 2026 still expects
2,069.24 back. That is why the metrics are named `total_expected_...`. The
term file `expected_returns` has the rest.

## Lifetime value and payback

Lifetime value is measured on a fixed window from the first order, 90 or 365
days, in net sales or in gross profit. A window the shop picks per question is
not one metric. Only cohorts that have finished the window count, so the
newest months read blank.

- `average_90_day_net_sales_per_new_customer_excl_vat`: 209.45 over the whole
  history.
- `average_365_day_gross_profit_per_new_customer_excl_vat`: 210.84 over the
  whole history. Its aliases are LTV and CLV.

Lifetime value to acquisition cost does not divide the first by a period's
CAC. That would set one cohort's year against another month's spend. The
template matches each cohort with the spend of its own month:
`customer_lifetime_value_to_acquisition_cost_ratio` is a cohort's 365 day
gross profit over the marketing spend of its acquisition month. The September
2025 cohort earned 174.03 EUR a customer in its first year, 2.53 times its
cost, and paid back in month 0 (`acquisition_cost_payback_period_in_months`,
where month 0 is the month of the first order). Across all cohorts that have
finished their year, the ratio is 2.26 and the payback 2.28 months. September
2026 reads blank, because no cohort has finished its year yet. The term file
`cohort` explains the grid.

## Terms

A term that is an important field lives on its dimension. `customer_type` is
tagged `term`, carries the template's tag, and has a dimension description:

```
@tag('term')
@tag('template:ecommerce@1')
dimension customer_type {
  ...
  description: '''
    Whether the order came from a new customer, a returning one, or a buyer the shop does not know.

    **Aliases:** Customer type, New vs returning, New and repeat customers
    **Not the same as:** Repeat customer, who ordered a second time within 90 days of the first. ...
    **Values:** new (...), returning (...), unidentified (...).
  '''
}
```

A categorical term lists each value in `Values`. The dimensions the template
tags as terms include `channel`, `is_full_price_item`, `is_active_customer`,
`lifecycle_stage`, `rfm_segment`, `abc_grade` and `return_resolution`.

A concept with no field is a term file in `terms/`. The template has five:
`cohort`, `contribution_margin_ladder`, `expected_returns`, `attribution` and
`metric_naming_pattern`. The frontmatter includes `name`, `aliases`, `related`,
`owner`, `domain` and `group`. `domain: customers.retention` lists Cohort on the
Terms page under the folder of the retention metrics; a term dimension says the
same with `@tag('domain:customers.retention')`. The guide pages group terms by
`group`. The file name
is the name in snake_case, the body starts with a sentence that ends in a full
stop, and every `related` entry is `dataset.field` and must exist. `mb check`
refuses a term file whose name or alias matches a dimension: define it on the
dimension instead.

## Reading a model in the catalog

Start with what one row represents. For example, the campaign results
mart has one row per day, platform and campaign in the spend data. It
shows both the platform's conversion count and orders the shop attributes
from its own records. Read the caveats before adding those counts across
platforms. The order line mart, by comparison, holds individual item lines
and is the place to start for a product sales breakdown.

Model descriptions and field definitions come from the dbt YAML beside
each model's SQL. Use the [dbt documentation templates](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/sql.md#documentation)
when you add a model to your own project. Publish the catalog after a
documentation change so readers see the new descriptions.

## The incremental mart

On DuckDB, `fct_ecommerce_high_level__variant_days` is the one incremental
mart: it is the largest, with a row per variant, warehouse and day. Each run
computes the whole grid, because dead stock and lost sales look back across
history, and writes only the rows that differ from the last run
(`transform/macros/templates/ecommerce/changed_rows_incremental.sql`). So it
equals a full rebuild however late an order, return or receipt arrives, and
has no look-back to set. At the sample's size the mart is one file, so a run
that changes it still publishes it whole; publish links unchanged files only
once the mart has several.

For the same reason the fact holds only what was true on the day. The ABC
grade is on `dim_ecommerce_high_level__variant_grades` and whether a variant is
for sale on `dim_products_base__variants`. A sync cannot read an incremental
mart: send a `table` mart, such as the grades, or build a small one over it.

## Pages

The shell groups shared pages under Overview, Operational and Metrics Book.
The Finance view adds Profit. The Marketing view adds Acquisition, Customer
retention and the site and store funnel. All teams shows both sets of pages.
These views organise navigation. Page and dataset access still follow the
project's policies. The Metrics Book holds two guides: how the shop makes
money (the one sum, where a euro goes, what moves sales, the eight areas and
three cautions) and reading a metric name.

Pages use built-in blocks. Retention draws its cohorts as a heat table with
the pivot block. The profit and overview pages draw the walk between sales
figures with `net_sales_walk`, and four pages draw plan against actual with
`bullet`. The inventory page draws the stock value at each month's end with
`step_chart`: stock is a level that holds, and the built-in trend draws a slope
between months. The data stays in the built-in blocks, the walk's in `kpi_tiles`
so its totals are the ones the tiles show, and the scripts run in the report
frame.
Orders have fulfillment segments, search, CSV,
row actions and notes with history. Products have an entity page and notes.
The order page includes a printable statement. Period and comparison filters
come from the project's shell. Management pages omit the channel filter because
marketing spend cannot be divided by the channel of an order.

Pages, actions, records and alerts carry the template label and leave together
when the template is removed. The shell contribution is a labelled structured
edit. See `docs/decisions/templates.md` in the core for the per-metric coverage
from the former eight reports. Those report definitions are now test fixtures
only; project-owned reports remain supported through `mb help reports`.

## Metric Values controls

`semantic/metric_values.yml` sets the ranges, comparison, grain and breakdowns
on each metric's Values page. Resolve each key from `defaults`, then the
dataset, then the metric's `dataset.metric` entry. A dataset names its date
field and maps breakdown names to AML fields. A metric's `breakdowns` selects
those names; `[]` means date only. `breakdown: none` opens without a split.
The default period and breakdown must be offered. `grain` also sets the finest
step a page's trend offers for the metric: `month` takes day and week off it.

Only exceptions need metric entries. Acquisition cost, marketing efficiency,
plans and other metrics without a channel path use date only. The file keeps
its `template: ecommerce@1` comment when installed, and the template lock tracks
it for removal. Edit it in git. `mb check` compiles each offered metric and
field through anfra and refuses missing fields or paths that repeat a total.

## Period comparisons

Year over year is the same metric on a shifted period. It is never a metric of
its own, so there is no `total_net_sales_excl_vat_last_year`
(`.metrics_book/standards/naming.md`). A second definition would drift from the first.

A monthly net-sales comparison asks for the same metric twice.
This AQL example shows the calculation behind a comparison:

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

`relative_period` shifts the date range by a year for the second measure, so
both come from one definition and one dataset. The page's period and comparison
controls choose the dates. With `| week()`, go back 52 weeks instead,
`interval(-364 day)`: a year moves days into another week, and can add two
weeks together. For example, the two series by month contain these values:

| Month          | Net sales | Last year |
| -------------- | --------: | --------: |
| July 2026      | 15,267.83 | 15,247.13 |
| August 2026    | 22,629.75 | 23,648.79 |
| September 2026 | 24,984.96 | 30,762.61 |

The tiles use the same shape for the change: `safe_divide(m, m |
relative_period(...)) - 1`. Contribution profit can be negative, so its change
is the difference over the size of last year's, and a deeper loss reads as a
fall.

Because it is the same metric, a fix to its definition changes both columns
at once, and the tree's arithmetic holds on the shifted period too.

## Golden queries and targets

A golden query is a question in a business user's words, the dataset, the AQL
and the answer on the dev build:

```yaml
- question: "How many orders did we get in September 2026?"
  dataset: ecommerce_sales
  aql: "explore { measures { number_of_orders } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-09-01 } }"
  expected: [["200"]]
```

They live in `semantic/golden_queries/<dataset>.yml` of a template. The
template has at least one for every north star and driver and for every
definition above.
`mb check --all` runs each one and compares the answer, within `tolerance` when
you give one. The check covers templates today. A later phase's skill evals ask an
agent the same questions.

Budgets entered as records join the same plan contract as the sample and any
project filler. The contract keeps `month_start_date` for existing monthly
fillers and accepts `period_start_date` and `period_end_date`, both inclusive.
A record carries `dimension_name` and `dimension_value`, or null for a total.
The source record ID follows its daily shares so a dbt test can reconcile them.
Each share is cut to four decimals using integer ten-thousandths; the last day
receives the exact remainder. A record replaces every other source for its
metric and day, including a sample total when records are split by country.

Country and channel are conformed dimensions in the high-level package:
`dim_ecommerce_high_level__countries` and `dim_ecommerce_high_level__channels`.
They contain distinct non-null values from the facts and plans, including a
budgeted member with no actuals yet. Sales facts and daily targets join toward
both dimensions with active, nullable, many-to-one `one_way` relationships.
Marketing spend joins toward channels. The Values `country` and `channel`
keys point to these shared columns, so actual and plan group in one query.

A total has null keys. A channel split has a null country key, and vice versa.
anfra's nullable joins are expected to retain those budgets in a single null
member when read at another level. That member means "No budget at this level"; it must never
be spread over actual members. Members with actuals but no budget have a null
plan value, which the consumer presents as "No budget". The split members,
including the null member, sum to the unsplit plan. New customers and
contribution profit keep total-only budgets.

The design uses anfra's [galaxy schema](https://amql.org/docs/aml/modeling-patterns/galaxy-schema)
and [one-way filter direction](https://amql.org/docs/aml/joins/filter-direction).
No query-time allocation or second metric calculation is needed.

A plan is data, not metadata. The sample source carries a monthly `budget`
for five metrics, covering whole calendar years. The marts serve it twice:

- `fct_planning_base__targets`: one row per source, planned metric, period and optional member
  (`metric_name`, `series`, `period_start_date`, `period_end_date`, `dimension_name`,
  `dimension_value`, `target_value`). `metric_name`
  is the metric's key in the semantic layer.
- `fct_planning_base__daily_targets`: one row per planned metric, day and optional member
  (`target_date`, `dimension_name`, `dimension_value`, `target_value`). Each day
  gets its period's value over its days, cut to 4 decimals. The last day takes
  the remainder, so the days add up to the period's value exactly.

The daily rows let a plan be set against any run of days, including a period
that starts or ends inside a month. Amounts and counts share the
`target_value` column, so a measure filters to one `metric_name` before it
sums.

Each plan metric sits in the dataset of the metric it plans, with a variance
beside it. The variance is actual minus plan over plan, so a positive number
is ahead of plan (for marketing spend it is only above budget, which is
neither good nor bad):

| Plan                                               | Variance                                                   |
| -------------------------------------------------- | ---------------------------------------------------------- |
| `plan_total_net_sales_excl_vat`                    | `plan_variance_of_total_net_sales_excl_vat`                    |
| `plan_number_of_orders`                            | `plan_variance_of_number_of_orders`                            |
| `plan_total_expected_contribution_profit_excl_vat` | `plan_variance_of_total_expected_contribution_profit_excl_vat` |
| `plan_total_marketing_spend_excl_vat`              | `plan_variance_of_total_marketing_spend_excl_vat`              |
| `plan_number_of_new_customers`                     | `plan_variance_of_number_of_new_customers`                     |

The profit variance divides by the size of the plan, so a planned loss does
not flip the sign.

The shared calendar covers every order and target period, including future
budget days. `is_within_order_history` marks the original order bounds;
customer maturity, cohort completion, return windows, stock history and ABC
grades filter to those days, so a future budget cannot change actual-history calculations.
An actual stops at the last order day: the active customer count and every
variance answer no day, week or month that lies wholly after it, while the plan
keeps its future days. A query over a period that holds the last order day
compares its actuals so far with its whole plan, so end the query on that day. A Page
does it by itself: beside a plan it reads complete days only.
With no dates chosen, the plan includes its whole published
period. A day with no plan reads blank. Shared country and channel columns
align actuals and plans; unrelated fact columns do not allocate the plan.

The sample's unfiltered net-sales plan is 775335.1900: the calendar includes
every published budget day. The full 2026 plan is 405052.7000. Date-filtered closed periods and the
actual-history calculations retain their existing values.

September 2026 shows both numbers: net sales of 24,984.96 against a plan of
35,059.14, a variance of -28.7%.

The executive flash puts the plan on the five tiles that have one. When the plan covers every day
the dates hold, the tile shows the plan and the variance. When it covers
fewer, the tile says "Plan covers N of M days" and shows no variance, since a
period reaching before the plan starts would read high against it.

To use your own plan, fill `stg_planning_base__budget` with a target key,
metric, series, period bounds, optional dimension and member, and value.
Existing monthly fillers may keep `month_start_date` instead of the period
bounds. To phase a plan by season or weekday, supply one-day periods with
each day's value. The even phasing is a simplification.

## Source adapters

A source adapter is a dlt pipeline and staging models that map one system into
staging contracts: the columns, types and meanings the template consumes.
The 18 contract models are named `stg_<package>__<entity>` in each base
package's `staging/` folder. Each contract's columns are in
`transform/models/templates/ecommerce/<package>/staging/staging.yml`.
Intermediate models read these contracts only.

Write text columns in staging and mart contracts and source declarations as
`data_type: string`. dbt maps `string` to each warehouse's text type when it
builds a contract. The runner uses the same dbt adapter translation for empty
unpublished mart views: `TEXT` on DuckDB, which reports it as `VARCHAR`. dlt's
source hints use its own `text` type and load `VARCHAR` on DuckDB, independently
of source yml.
anfra reads those physical types. The catalog records physical types when a
relation exists and declared types otherwise.

The staging column `vat_rate` in `orders_base` stays `double precision`,
because `float` means a different type on each warehouse.

These rules are checked by `apps/cli/tests/templates/test_staging_contract_types.py`
and `apps/cli/tests/templates/test_mart_source_contract_types.py`.

A filler casts its text columns with `{{ dbt.type_string() }}`. `mb check`
treats `string`, `text`, `varchar` and `character varying` as one type, with or
without a length such as `varchar(10)`, so a filler that still declares
`varchar` passes against a `string` contract. A number against a string, a
date against a timestamp, or a different decimal precision still fails with
`staging_contract.type_differs`.

A contract column can be optional (`meta: {optional: true}`; `customer_email` is
the one today). A filler that leaves it out passes `mb check` with no
`staging_contract.column_missing`, and the contract fills it with a typed null.

The
[marts table and contract list](https://github.com/enum-studio/metrics-book/blob/main/docs/design/ecommerce_marts.md)
are in the public repository.

The template ships one adapter, `sample_ecommerce`. Metrics Book ships no
loader, dbt mapping or package list for Shopify, Google Ads or Meta.
Your agent adds a source, usually starting with dltHub's
[dlt verified sources](https://dlthub.com/docs/dlt-ecosystem/verified-sources/).
The [verified-sources code](https://github.com/dlt-hub/verified-sources) is
Apache-2.0, maintained by dltHub and the community.

### Add a source

1. Check the name with `dlt init --list-sources` first: an unknown name falls
   back to a generic template.
2. In a temporary folder outside the project, run `dlt init <source> duckdb`.
   It writes `.dlt/secrets.toml`, a pipeline script and `requirements.txt`.
   Read the code before copying it: it runs in `jobs` with the source's
   credentials. Copy only the package, never `.dlt/secrets.toml` or the script.
   Read `requirements.txt` and check the resources supply the contract's grain.
3. Put the package in `pipelines/<source>/`, outside any `templates/` folder.
   A verified source's function has its own name. Rename it `source`, give
   every argument a default from `dlt.secrets.value`, `dlt.config.value` or a
   constant, and name the folder after the system, because it sets `raw_<source>`.
   Keep `@dlt.source` on the function in `__init__.py`; the runner calls it with
   no arguments. Nothing names a destination. Set `max_table_nesting=0` on it,
   so lists and objects load as JSON columns that staging unnests, never as
   dlt child tables (`pipelines.md`, Nested data).
   Add the README and tests from the pipelines standard, and record the
   verified-sources commit copied in the README. For extra libraries, edit
   `pipelines/requirements.in`, then run `mb python-packages-lock --json` from
   the project root or any subfolder. A person reviews the whole lock change.
   A conflict refuses with a fixed message and a `uv pip compile` command to
   run for uv's explanation; the existing lock stays unchanged.
4. Name credentials in `secrets.yml`; read them with `dlt.secrets.value`.
   A person sets each secret with `mb secrets set`. No agent reads a value.
   Non-secret settings are constant defaults in `source()`, or jobs environment
   variables named `SOURCES__<SOURCE>__<ARG>` read with `dlt.config.value`.
   `secrets.yml` declares credentials, not those public settings.
5. Declare raw tables in `transform/models/sources/<source>/sources.yml`.
   Every column staging reads has a type and description. Copy freshness's
   `loaded_at_query` shape from the sample. Tag personal columns
   `meta: {policy_tags: [pii]}`, as the sample does for `customers.email`. The
   template declares `pii` in `access/policy_tags.yml` with the `sha256` mask and
   `count_only` aggregates, so a viewer sees `h_` and 16 hex characters, can
   count distinct values and cannot filter or sum them, and the `pii_reader`
   role sees the address. Only declared tags are masked: run
   `mb tags apply pii <source>.<table>.<column> --downstream` so every column
   built from a tagged one carries the tag too, and `mb check` refuses one that
   does not (`mb tags show pii`).
6. Write a filler per contract in `transform/models/<package>/staging/`:
   `stg_<package>__<source>_<entity>`, materialized as a view, with no template
   tag. Enforce its own contract with the same columns and exact types as the
   contract model, including descriptions and `unique` and `not_null` on the
   primary key. Keep the name within 51 characters, in whole words, and set
   no `alias:` (`.metrics_book/standards/sql.md`, File names).
   Read one raw table directly; for several, read base staging models that
   each read one raw table. A model that joins sources is refused.
   Each base staging model needs business column names and its own `unique`
   and `not_null` key tests. For example, `stg_orders_base__invented_shop_raw_orders`
   reads `source('invented_shop', 'orders')`, names its key `order_id` and tests it.
   The filler `stg_orders_base__invented_shop_orders` reads that model with `ref()`.
   Use `raw_<table>` for the base model's suffix when the table and entity share
   a name, keeping the entity suffix for the filler.
   An unavailable column is a typed constant with `meta: {unfilled: "<why>"}`.
   Money is zero. A flag a model filters on is false, such as `is_cancelled_order`
   and `is_test_order`: a null makes `where not is_test_order` drop every row,
   and no check reports the dropped rows. Contract `not_null` tests reject null
   in these flags and in order lines' `is_gift_card` when built on real rows.
   A column a mart tests as `not_null` needs a value: on `ad_spend`, `channel`
   and `platform_conversions`. Every other column is null.
7. Add each filler to its contract's list in
   `transform/macros/staging_adapters.sql`. This file is project-owned;
   template install and remove edit only the lines the lock records.
8. Remove the sample: `mb templates remove ecommerce --sample-only --dry-run --json`,
   then `mb templates remove ecommerce --sample-only --json`.
   Review `warehouse_drops.yml` in the pull request. Do this before `mb check`.
   While the sample's filler and yours share a contract, `mb check` exits 1
   with `staging_contract.sample_mixed`. Their union includes sample data in totals.
9. Run `mb check`, then `mb check --all`. `staging_contract.unfilled` names
   the marts and metrics of each contract without a filler, with exit 0.
   `staging_contract.column_unfilled` names unavailable columns.
   `mb check --all` builds on empty tables. It cannot see a missing table,
   a null in a tested column or a dropped row.
10. Prove real rows before shipping. Start the local development stack with
    `mb dev up --json`, then request one load with `mb dev run chain --wait --json`.
    `chain` loads all pipelines, builds dbt and publishes the marts. A request
    made while another is pending waits its turn. The JSON reports the run ID,
    outcome, rows, duration and failed step. Read failure details with
    `mb dev logs jobs --json`. Check the build's error and skip counts.
    With a person's authenticated CLI session, find the run with `mb ops top --json`
    and inspect `mb ops run <id> --json`. Read `mb dataset ecommerce_sales --json`,
    then `mb query --dataset ecommerce_sales --aql 'explore { measures { number_of_orders } }' --json`.
    Reconcile counts and money with the source's known rows, including rows
    excluded by flags. The invented shop fixture gives 2 orders and a header
    total of 35.8023 EUR; it supplies no order lines, so it supplies no line sales.
    Stop this development stack with `mb dev down --json`. A person's login is needed
    for the authenticated reads; green static checks do not replace them.

Copy the working shape from the public
[invented shop fixture](https://github.com/enum-studio/metrics-book/tree/main/stack/e2e/fixtures/invented_shop):

```text
pipelines/invented_shop/{__init__.py,README.md,tests/test_orders.py}
transform/models/sources/invented_shop/sources.yml
transform/models/orders_base/staging/stg_orders_base__invented_shop_orders.sql
transform/models/orders_base/staging/staging.yml
```

A filler maps the source's id, and a child entity, such as an order's
discount codes, links to its parent by that same id:

```sql
cast({{ adapter_id('invented_shop', 'id') }} as {{ dbt.type_string() }}) as order_id,
cast(total as decimal(18, 4)) as order_total_incl_vat_eur
```

The invented shop fixture keeps `as varchar` in its filler, which still passes.

The yml marks each unavailable constant with `meta: {unfilled: "<why>"}`.
The fixture's tests load twice to prove types and merge behavior.
`transform/macros/adapter_id.sql` sits beside the fills file. Template install
writes and tracks it; both files stay when full removal leaves project-owned fills.

Two sources can fill one entity. Put both on one line, for example:

```jinja
"stg_marketing_base__ad_spend": ["stg_marketing_base__platform_a_ad_spend", "stg_marketing_base__platform_b_ad_spend"],
```

Build ids and foreign ids with `{{ adapter_id('<source>', '<column>') }}`.
It prefixes the source and keeps null as null, so ids stay apart.
The sample keeps its raw ids. Contract `unique` tests catch collisions.
For ad spend, `campaign_id` stays the platform's id. Build `ad_spend_sk` with
`{{ dbt_utils.generate_surrogate_key(['ad_spend_date', 'platform', 'campaign_id']) }}`. A campaign id must not appear twice on one day across platforms:
attribution joins on campaign and day without platform, doubling orders on a
collision, and the build fails. If platforms share ids, prefix `campaign_id`
in the filler and the orders' `landing_utm_campaign` with matching prefixes.

### Check the source's limits

- Read the source's `requirements.txt`. `shopify_dlt` needs only dlt;
  `facebook_ads` needs `facebook-business`; `google_ads` needs `google-ads` and
  `google-api-python-client`. Add needed packages through the reviewed lock
  route above. A package imports only what the jobs image holds, including
  reviewed packages installed from `pipelines/requirements.lock`.
  dlt's REST API tools are also in the image, as the pipelines standard shows.
- Verified-source tables rarely match contracts one to one; the filler maps
  them. Check daily spend per campaign for `ad_spend` before copying a source.
  The `google_ads` source was not seen to carry daily spend; check the version
  you copy and add the resource if it is missing.
- Money columns are EUR, with VAT treatment in their names. Convert other
  currencies in the filler. Cast money to the contract's exact type,
  `decimal(18, 4)`: `decimal(18, 2)` loses digits, and `mb check --all` refuses
  it.
- A filler over a table dlt never created fails with
  `Catalog Error: Table with name <table> does not exist!`. It skips everything
  downstream and exits 1, while `mb check` and `mb check --all`
  pass, because they build on empty tables they create. Until dlt has loaded
  a row for a table, leave that table out of `sources.yml` and leave its filler
  and fills line out too: the contract builds empty. On dlt 1.31.0
  `dlt.mark.materialize_table_schema()` fails the load on DuckDB with `Binder Error: Table "<table>" does not have a column with name "json"`,
  and later loads of that package fail the same way.
- With no stock counts no line has a cost, so gross profit equals net sales
  and `gross_margin_rate` reads 100%. That overstates profit.
  `share_of_net_sales_with_cost_recorded` shows the gap; with no recorded costs
  it reads blank.
  `int_ecommerce_high_level__find_line_unit_costs` reads stock counts only;
  `staging_contract.unfilled` names the affected metrics.
- A category and country with no sold lines has no return rate, so its lines
  expect no returns. A project adds its own fallback to its copy of the model.
- If you have your own source, first take its lines out of `staging_adapters.sql`
  and delete its fillers and `sources.yml`. Then run `mb templates remove ecommerce`
  and `mb templates install ecommerce`.
