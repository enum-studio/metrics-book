# Names

If `.metrics_book/conventions.md` exists, read it first.
It changes only the style rules it lists, counts only when `mb check` passes,
and never overrides the core rules.

A name says what a thing is in the words the business uses, so a newcomer
reads it without a glossary. This file holds the rules for every name in the
stack: files, columns, metrics, dimensions and terms. `mb check` enforces
each rule it can; a project may turn off a named check in `stack.yml`
(`checks: { off: [semantic_rules] }`), and the core turns none off.

The names of dbt models and their columns are in `sql.md`, and the names of
dlt sources and resources in `pipelines.md`. They follow the rules here.

## Names everywhere

- **snake_case, lowercase**, for everything the language allows: SQL,
  Python, YAML keys, file names outside TypeScript, metric, dimension and
  column names, and the JSON of the API and the MCP connector.
- **Docs page files are kebab-case** because their paths become URLs in the docs site.
- **TypeScript and React follow their language**: camelCase values,
  PascalCase types and components, kebab-case file names. TypeScript code
  reads the wire types as they are, in snake_case, with no layer that
  converts the case (`typescript.md`).
- **Agent skills follow the Agent Skills format**: lowercase kebab-case names
  matching their folder names.
- **Business words, not source words.** The column the ad platforms call
  `spend` is `marketing_spend_excl_vat_eur` once staging names it. A newcomer
  reads `current_order_status` where `current_os` would stop them.
- **No abbreviation in a name unless a newcomer reads it as a word.** `vat`,
  `id` and `utm` are words to the reader; `aov`, `cogs` and `roas` are not.
  Abbreviations go into the aliases instead, where search finds them.
- **Plural for collections, singular for one thing.** Models, tables and
  resources hold many rows: `fct_orders_base__order_lines`, resource
  `order_lines`. A term, a type or a resource kind is one thing: the term
  `Cohort`, the type `Principal`, the resource kind `dataset`.
- **One name per thing.** A key to the customers table is `customer_id`
  everywhere, never `user_id` in one model and `buyer_id` in the next.

## Staging names

A contract is `stg_<package>__<entity>`, such as `stg_orders_base__orders`.
A source table is `stg_<package>__<source>_<table>`; a filler uses the contract's
entity as its suffix, `stg_orders_base__invented_shop_orders`.
Fillers supply a contract through `transform/macros/staging_adapters.sql`.
Build source ids and foreign ids with `{{ adapter_id('<source>', '<column>') }}`
to keep sources apart. Ad spend keeps platform campaign ids; see `sql.md` (Keys).

## Aggregate mart names

An aggregate mart is `agg_<package>__<objects>_<grain>`: the package and
objects of the fact it sums, then the grain in business words, such as
`agg_orders_base__order_lines_daily_channel`. It follows the form of a fact,
`fct_<package>__<objects>`, so the package reads the same in both. Its file is
in `models/<package>/aggregates/`. When one may be added is in `modeling.md`
(An aggregate mart, only when measured).

## Metric names

A metric's key says what kind of number it is, then what it counts, then its
qualifiers. Its label is the key in words, sentence case, acronyms upper
case: `total_net_sales_excl_vat` is "Total net sales excl VAT".

| Kind | Form | Example |
|---|---|---|
| count | `number_of_<objects>` | `number_of_orders`, `number_of_active_customers` |
| sum of an amount or quantity | `total_<amount>` | `total_net_sales_excl_vat` |
| mean | `average_<thing>[_per_<unit>]` | `average_number_of_items_per_order` |
| median or percentile | `median_<thing>`, `percentile_<n>_<thing>` | `median_time_to_ship_in_hours` |
| part of a whole | `share_of_<thing>` | `share_of_total_net_sales_excl_vat` |
| how often an event happens | `<event>_rate[_<base>]`, the base named when more than one exists | `return_rate_items`, `return_rate_value`, `conversion_rate` |
| two different quantities | `<a>_to_<b>_ratio`, `<name>_ratio` | `marketing_efficiency_ratio` |
| a snapshot | `latest_<kind>...`, `opening_<kind>...` | `latest_total_stock_value_at_cost_excl_vat` |
| the plan for a metric | `plan_<metric>` | `plan_total_net_sales_excl_vat` |
| how far the actual is from plan, over plan | `plan_variance_of_<metric>` | `plan_variance_of_number_of_orders` |

Keep these two forms for plans. A Page reads them by name: beside the metric a
`plan_<metric>` is for, and wherever a `plan_variance_of_<metric>` stands, its
numbers end on the last complete day (`docs/decisions/pages.md`). Name anything
else another way, such as `number_of_plan_upgrades` and not `plan_upgrades`.

### Qualifiers, in this order

1. **Deduction stage**: `_after_returns`, `_before_discounts`.
2. **Basis**: `_at_cost`.
3. **Unit**: `_per_order`, `_in_hours`.
4. **VAT**: `_excl_vat` or `_incl_vat`, on every money metric, after every
   other qualifier.

`average_order_costs_per_order_excl_vat` follows the order;
`average_order_costs_excl_vat_per_order` does not.

**Currency** is named only when a dataset holds more than one. Otherwise it
is the metric's format and description, so `total_net_sales_excl_vat` in a
dataset that is all EUR carries no `_eur`. When a currency is named, it
comes after VAT: `total_net_sales_excl_vat_eur`. Columns are different: a
column always ends in its currency (`net_sales_excl_vat_eur`), or in
`_local` beside a `currency_code` column when each row has its own
(`net_sales_excl_vat_local`, `sql.md`).

A metric in a currency sums the column dbt converted into it
(`modeling.md`, Money in more than one currency), so
`total_net_sales_excl_vat_eur` sums `net_sales_excl_vat_eur`. A `_local`
metric, such as `total_net_sales_excl_vat_local`, is valid only broken down
by `currency_code`: a total across currencies adds kroner to euros.

### Period comparisons are not metrics

Year over year, month over month and year to date are the same calculation
on a shifted period, and anfra shifts the period at query time. So none of
them is a metric of its own:

- Right: one metric `total_net_sales_excl_vat`, and a report that shows it
  for this year and last year side by side.
- Wrong: `total_net_sales_excl_vat_last_year`, `total_net_sales_ytd`.

A currency is different: it is converted once in dbt, never at query time,
and each currency is its own column in the mart. A metric in another
currency sums that column, so it is a metric of its own, named with the
currency. No metric, query or report converts an amount.

### Breakdowns are not metrics

A metric by a field is the same metric, and anfra splits it at query time. So
a metric never names a value or a field it is cut by. The query names both the
metric and the field:

- Right: one metric `number_of_orders`, and
  `explore { dimensions { fct_orders_base__orders.sales_channel } measures { number_of_orders } }`.
- Wrong: `number_of_orders_by_channel`, `number_of_web_orders`,
  `number_of_orders_on_weekends`, and a mart per breakdown that counts the
  orders again.

This holds for what people see too. A page asks for a metric and a field: a
`table` with the field as rows, a `pivot` for two fields, a `trend`. A column,
tile or chart that shows one slice is no reason for a metric. When the field
does not exist, add it: a column on the fact, or on the dimension it joins.

For one value of a field, limit the tile, trend line or table column, never the
metric. `where` takes a breakdown the metric offers in
`semantic/metric_values.yml`, and `label` says what the number is:
`{metric: number_of_orders, where: {channel: web}, label: Web orders}`.

A slice is a metric of its own only when the business knows it by its own name
and decides by it, or when a calculation needs it, such as a ratio that
filters its numerator alone. `cancellation_rate` is one: cancelled orders over
all orders.

`mb check` warns with `semantic.breakdown_metric` when a metric is another
metric of its dataset with a filter on one field, or its name ends in `_by_`
and a dimension. It does not see a slice built on a measure of its own.

A different calculation is a different metric, with its own name.
`total_net_sales_after_returns_excl_vat` subtracts returns, so it is a new
metric, never a variant of `total_net_sales_excl_vat`.

### Labels and descriptions

A metric's description starts with three non-empty labelled sections, each once,
in this order: `Definition`, `Question`, `Formula`. Optional sections follow
in the table's order, each at most once and never empty. A section runs to the
next label or the end. Text before Definition and unknown labels are refused.
Every fact has one home: say it in the section the table names and nowhere else.
When another metric shares a word of its label, `Use instead` must link at
least one of those metrics. The word comparison is in `docs/decisions/semantic.md`.

| Section | Form |
|---|---|
| `**Definition:**` | What the number is, in one sentence, two at most. Required. |
| `**Question:**` | The question it answers, as a person asks it. Required. |
| `**Formula:**` | The calculation in words: the metrics or columns it combines, what one row is and which day it counts on. Required. |
| `**Decision:**` | Who decides what with it. |
| `**Left out:**` | What is not in the number, as one comma-separated line without links: `shipping, VAT, test orders`. |
| `**Watch out:**` | How it can mislead, as a list. Each item opens with the point as a short sentence, then says why. |
| `**Use instead:**` | The metrics for a nearby question, one line each: `- [words](/catalog/metrics/<dataset>/<metric>): what that one shows`. Each metric stands once. |
| `**When it moves:**` | What to check first, in words, then one line for each metric it moves with: `- [words](/catalog/metrics/<dataset>/<metric>): same way`, `opposite way` or `either way`, then a comma and why, all on that one line. Write each pair once in the project; it counts both ways. |
| `**Short name:**` | One plain name of at most 30 characters that the metric's page, tiles, chart labels and table headings show in place of the label. No other metric has it as a short name, label, key or alias. A metric without one shows its label. |
| `**Also called:**` | A comma-separated list of plain names. Search reads these aliases. Each points at one visible metric in the project: no other metric has it as an alias, label or key. The same holds for a field's `**Aliases:**`. Where a field stands on several models, its aliases stand on one of them, usually the dimension table's. |
| `**Read it by:**` | Comma-separated dimension names from this metric's dataset. A model-qualified name is also allowed. Ask AI splits the metric only by these and its breakdowns. |

A metric with `importance:critical` or `importance:high` is warned about while
Decision, Watch out or When it moves is not written. Left out and Short name are
never asked for: many metrics have nothing to say there.

Two more warnings cover texts that pass every rule and still read badly. Neither
fails `mb check`:

- `semantic.section_wording`: a Question that opens with "Use it to", a Use
  instead line that opens with "Not for" or links its metric twice, and a Watch
  out item that opens with "Not for:". The section already says that.
- `semantic.formula_other_dataset`: a Formula that links a metric of another
  dataset which its AQL does not name.

`Who may see it` and `Where it sits` are generated and must not be written.
Every link is a Markdown link, `[words](address)`, in the words that fit the
sentence:

| To | Address |
|---|---|
| a metric | `/catalog/metrics/<dataset>/<metric>` |
| a term | `/catalog/terms/term:<term_key>` |
| a dimension | `/catalog/terms/dimension:<model>.<dimension>` |

Every target must exist in the project. The same links work in a field's
description, a term's text, and the `prose` and `hint` of a page.
`mb fmt` moves an existing Definition's "Also called ..." sentence into
`**Also called:**` without rewriting the rest of the description.

Sections may span lines and contain paragraphs, `- ` lists, `**bold**`,
inline `code` and links. Headings, raw HTML and images are refused. A link to
another site uses http, https or mailto, and one inside the text a # anchor.
A link to a metric has one spelling: some words without a bracket or a line
break, and the address with no title, escape or percent sign, not in code. The
catalog hides a link to a metric the reader may not see, words and address
together, by that spelling. `mb check` refuses any other, the `[[metric_key]]` of
earlier versions among them, and suggests the link to write
(`semantic.metric_link_spelling`). It refuses an address that names no metric, or
the wrong dataset, with the nearest right one. Metric keys are unique across the
project. Self links are refused. A renamed metric leaves the words of its links as
they were written, so read them again after a rename.
Formula must link every metric referenced by bare name in its AQL;
`model.column` references do not require a metric link. Where the AQL needs no
link, name a metric of another dataset in plain words there: a reader of this
dataset alone may not see it, and would lose Formula and AQL. Write arithmetic
between metrics only in Formula: the catalog withholds a Formula that names a
metric the reader may not see, but other sections keep the per-name
replacement, so "a less b", both linked, in Watch out can let a reader subtract a
hidden value. Use instead and When it moves are stricter: where one names a metric
the reader may not see, only its `- [words](/catalog/metrics/<dataset>/<metric>): ...`
lines that name no such metric stay. So give each metric a line of its own, by its link: a name in plain
words, such as "net sales", counts as ordinary words.

Tags go before the metric. The description is a `'''` string:

```
description: '''
  **Definition:** What customers spend on items in one order, on average, before refunds.
  **Question:** Do customers spend more each time they order?
  **Formula:** [Net sales before refunds](/catalog/metrics/ecommerce_sales/total_net_sales_before_refunds_excl_vat) divided by [Orders](/catalog/metrics/ecommerce_sales/number_of_orders).
  **Decision:** Whether a change to baskets or prices was worth keeping.
  **Left out:** shipping, VAT, gift cards, cancelled orders, test orders
  **Watch out:**
  - Refunds are not taken off. It does not fall when an order is sent back.
  **Use instead:**
  - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): how many items customers buy at a time
  - [Item price](/catalog/metrics/ecommerce_sales/average_sales_price_excl_vat): the price of one item
  **When it moves:**
  - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): same way, more items in the basket lift it
  **Short name:** Average order value
  **Also called:** AOV, basket size
'''
```

A metric carries exactly one of each of these tags, besides `domain:`:

| Tag | Values | Means |
|---|---|---|
| `unit:` | `money`, `count`, `quantity`, `rate`, `ratio`, `duration` | What kind of number it is |
| `tier:` | `north_star`, `driver`, `guardrail`, `diagnostic` | What a page leads with. Drivers move the north stars; guardrails must not break while they move; diagnostics explain |
| `direction:` | `higher_is_better`, `lower_is_better`, `in_band`, `neutral` | How a change is coloured and how an agent reads it |
| `rollup:` | `sum`, `last`, `first`, `average`, `median`, `ratio`, `distinct` | Whether a month is the sum of its days (`sum`) or something to recompute; `last` and `first` are snapshots |

A metric also carries at most one `importance:critical`, `importance:high`,
`importance:medium` or `importance:low`, and at most one `owner:<team>` where
team matches `[a-z][a-z0-9_]*`. Importance is required unless the metric has
`role:building_block` or the project turns off `metrics.importance` in its
conventions. The only role value is `building_block`.

Area cards live in `semantic/areas/<area>.yml`. The file stem matches the
first part of a metric's domain. `label` and `question` are required text;
`line` is optional text on one line, and `order` is an optional integer.
Optional `metrics` lists metric keys in reading order, each carrying this
area's domain. A domain without an area file uses its name as its label.

- A `latest_` metric has `rollup:last` and an `opening_` one `rollup:first`.
- A metric's `domain:` may nest with dots, to any depth: `domain:sales.orders`
  is Orders inside Sales in the catalog's tree. A dataset's own `domain:` tag
  stays one word, because the `<domain>_viewer` role reads it exactly.
- Each part of a nested `domain:` is lowercase letters and digits joined by
  single underscores, where `records/budget.yml` sets `owners_from: [domain]`:
  a dot becomes two underscores in the folder's role,
  `sales__orders_budget_owner`.

```
@tag('domain:sales.orders')
@tag('unit:money')
@tag('tier:driver')
@tag('direction:higher_is_better')
@tag('rollup:ratio')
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
    **Use instead:**
    - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): how many items customers buy at a time
    - [Item price](/catalog/metrics/ecommerce_sales/average_sales_price_excl_vat): the price of one item
    **When it moves:**
    - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): same way, more items in the basket lift it
    **Short name:** Average order value
    **Also called:** AOV, basket size
  '''
  definition: @aql safe_divide(total_net_sales_before_refunds_excl_vat, number_of_orders) ;;
}
```

- **Definition**: what the number is, in words a new colleague understands. What
  it leaves out, how it is computed and what to read instead have their own
  sections.
- **Question**: one question, ending in a question mark: "Are we on plan?".
- **Formula**: the calculation in words. It is required even when the AQL
  `definition:` only points at a dbt column, because then the words are the
  only place the calculation is visible.
- **Decision**: what somebody does differently because of the number, not that
  the number is important.
- **Watch out**: "Recent weeks read high. A refund counts on the day of the
  order, so it can still arrive." The metric's page shows the first sentence in
  bold.
- **Use instead**: what the other metric shows, not how it differs: "what
  customers paid at checkout, with shipping and VAT".
- **When it moves**: name the metrics that explain a change, with why.
- **Short name**: what people say out loud, such as "Visits" for "Total confirmed
  visits". Add it when the label is too long for a tile. The label keeps saying
  exactly what the number is.
- **Also called**: other names people use. Where two metrics could claim a name,
  write one that says which: "orders plan variance", not "plan variance".
  Another word for a stored value, such as Facebook for Meta, goes beside its
  name in `value_names` of `semantic/metric_values.yml`,
  `{name: Meta Ads, also_called: [Facebook]}`, never in a metric's description or
  a page. Give only words that mean the same thing, not a part of it or a
  neighbour: an iPad is one kind of tablet, and in a shop a voucher is often a
  discount code rather than a gift card.

## What a report is for

Each report says what it is for in its page file, under `about:`: one row per
question, at most four.

```yaml
about:
  - question: Which channels bring customers who come back?
    decision: Which channels get more budget.
    action: The marketing lead moves budget at the monthly review.
```

- **Question:** what a reader asks when they open the report, as a question.
- **Decision:** what the answer helps someone choose between.
- **Action:** who does what next.

Write one plain sentence each, of at most 500 characters on one line. A report
that answers none of the three, or a question with no decision behind it, is a
reason to change or drop the report. A guide needs no `about:`, and a sub page
without one takes its parent's. `conventions.yml` may add sections of the
project's own, such as the meeting a report is for (`documentation.page`).

## What a block answers

A block that shows data (`kpi_tiles`, `trend`, `table`, `pivot`, `map`,
`waterfall`, `bridge`, `drivers`, `statement`, `profit_and_loss`, `metric_card`
and `custom`) says which questions it answers, so that search finds the block
itself. The other blocks take neither key.

```yaml
- table:
    title: Returns by reason
    about:
      - question: Why are customers sending things back?
      - question: What is the most common return reason?
    rows: fct_returns.return_reason
    columns: [return_rate_value]
```

A good question line:

- Write what a colleague would type, not the metric's name. Search already knows
  the metric's name, short name and "Also called".
- Write only what the block answers as it opens, or after pressing one of its
  own buttons. Where that is a button of a table's `rows`, name it with `opens:`.
- Ask only for what a reader can see in the block. A share per country answers
  "which country buys the largest share", not "which buys the most". Two costs
  drawn as one line answer for the line, not for one of them.
- Leave out another word for a metric or a value, such as Facebook for Meta. It
  belongs in the definition, where every block gets it.
- State no figure. It will be wrong next month.

Write at most 5 questions, each at most 200 characters on one line, ending with
`?`. `title` is the block's name, at most 32 characters on one line: write one
where a section holds several blocks, and leave it out where the section's title
already names the block. `kpi_tiles` blocks that share one row take none: a
title starts a row of its own. A title is the author's choice: without one, search
still finds the block by its questions and metrics, and a project that wants none
turns `pages.block_title_missing` off in `conventions.yml`. A `decision` and an `action` may be written too; a
block without them leans on the page's. Give a block its own when it leads to a
different action.

An agent may draft a block's questions: what a block answers can be read from
its metrics and fields, and a person reviews the lines in the pull request. It
never makes up a `decision` or an `action`, on a block as on a page: those are a
person's to give. Whoever may see a block whole may read its words, so keep
restricted figures out of them. `documentation.block` in `conventions.yml`
decides what is asked of which blocks.

## Text on pages

A page explains itself through its titles, its labels and the definitions its
metrics already carry. What is left to say goes in a `hint:`, which a reader
opens from a small (?) beside the title and which an agent reads with the page.

- Put it on the thing it explains: the page, a section with a title, or a
  `kpi_tiles`, `trend`, `table`, `pivot`, `map`, `profit_and_loss` or `custom`
  block.
- Write one to three sentences, at most 400 characters without the addresses of
  its links to metrics. `mb check` refuses a longer one with `pages.hint_too_long`.
- Say what the numbers cannot: that a recent month reads low until its orders
  have synced, that a filter does not reach this table, what a category holds.
- Leave out what the page already shows and what a metric's `Definition` says.
  Link the metric instead.
- `prose` belongs on a page of `kind: guide`. `pages: {prose_blocks:
  guides_only}` in `conventions.yml` makes `mb check` hold a project to that.

## Page layouts

- Reach for one of the core's layouts first. Add a file under `layouts/` when
  several pages share a shape that none of them has, never for one page.
- Keep a layout to a few rows and columns, so a reader finds the same thing in
  the same place on every page and a phone can stack it.
- Put a look in the brand first and in `styles.css` last. The stylesheet stays
  small: it adjusts what the brand cannot say, it does not draw the app again.

The limits are in `conventions.yml`: `layouts.max_layouts`, `layouts.max_rows`,
`layouts.max_columns`, `layouts.max_classes` and `styles.max_bytes`.

## Dimension names

A dimension is named like the mart column it reads, so the column rules in
`sql.md` hold for it too.

- **Booleans** start with `is_` or `has_`: `is_cancelled_order`,
  `is_first_order`, `is_dead_stock`, `has_discount_code`. The name says what
  true means, so false needs no guessing.
- **Categories** are singular nouns: `channel`, `return_reason`,
  `shipping_country_code`. Never `channels` or `return_reason_type`.
- **Dates and timestamps** name the object and the event:
  `order_created_date`, `fulfillment_delivered_timestamp`.

### Terms are dimensions tagged `term`

Most business terms are an important dimension. "Cancelled order" is the
boolean `is_cancelled_order`, "Ad order" is `is_ad_order`, "Channel" is
`channel`. Such a term is defined on its dimension:

- The dimension carries `@tag('term')`.
- Its description starts with a definition sentence, then `Aliases` and
  `Not the same as`.
- A categorical one (text, and not a primary key: an id is text but has no
  fixed list of values) adds `Values`: each value and what it means.
- It names the catalog folder it is listed in with one more tag, spelled as a
  metric's: `@tag('domain:sales.orders')` (see "A term's folder" below).

The description of `is_cancelled_order`, for example:

```
True when the order was cancelled before it shipped. False for every order that went ahead, returned or not.

**Aliases:** Cancelled order, Voided order
**Not the same as:** Returned item, which shipped and came back.
```

And of `channel`, a categorical one:

```
The way the customer reached the shop for this order.

**Aliases:** Marketing channel, Traffic source
**Not the same as:** Sales channel (web, app, marketplace, store), which is where the order was placed.
**Values:** paid_search (search ads), paid_social (social ads), email (newsletters), affiliate (affiliate partners), organic_search (unpaid search), referral (links from other sites), direct (no tracked source).
```

The definition then sits next to the logic it describes, and every metric
that filters or breaks down by the dimension links to it. The e-commerce
template's flags move this way: "Placed order", "Cancelled order", "Sold
item", "Returned item", "First order", "Repeat customer", "Recent customer",
"Ad order", "Paid ads", "Tracked visit", "Dead stock", "Out of stock",
"Variant for sale", "On time" and "Early order" become `is_` and `has_`
booleans, and `channel` and `return_reason` stay categorical.

### Term files, only when no field exists

A concept with no field behind it (a cohort, a season, a business rule) is a
term file: `terms/<term_name>.md`, the file name in snake_case, the `name` a
singular noun in sentence case.

```
---
name: Cohort
aliases: [Customer cohort]
related: [ecommerce_customers.cohort_retention_rate, ecommerce_customers.customer_first_order_month]
owner: data@example.com
domain: customers.retention
group: customers
---
The customers whose first order fell in the same calendar month.
```

`mb check` refuses a term file whose name or alias matches a dimension
(define it on the dimension instead), and checks that every `related` entry
exists. The glossary in the catalog and in search is both together: every
dimension tagged `term` and every term file.

A term file may declare `group:`, a lowercase name matching `[a-z][a-z0-9_]*`,
for the group a page's `glossary` block lists it in.

### A term's folder

The catalog's Terms page is built like its Metrics page: a section per domain
and a table per folder in it. A term names its folder with the path a metric's
`domain:` tag has, so a term and a metric about the same thing share a heading:

- a term file: `domain: sales.orders` in its frontmatter;
- a dimension tagged `term`: one `@tag('domain:sales.orders')`.

The first part is a domain `access/domains.yml` declares; `mb check` refuses
another and names the nearest. What follows the dot is free, so copy a folder
the metrics already use where one fits. A term that fits several goes where a
reader would look first. Use a domain and one folder; a deeper path gets a
section of its own.

The key is optional. A term without one is listed last, under Other, and when
no term has one the page is a single table. A term's folder never opens or
closes access: everyone signed in reads every term file, also one filed under
a restricted domain, and a dimension is read by those who may read its dataset.
Never put a restricted fact in a term file.
