# Rows behind a number

A reader clicks a number and sees the rows that make it up: the same filters,
the same period, a count and a CSV. Agents get the same answer through MCP and
`mb`. The rows add up to the number, or the answer says why they do not.

Status: approved with changes on 16 December 2026, and built for the built-in
page blocks, the metric page, MCP and `mb`.

## What was measured first

Run on the ecommerce sample data (August 2026) against anfra 0.26.0, before the
sample was anchored to the calendar, so today's sample gives other figures. Each list
is the metric grouped by its model's key, under the number's own filters.

| Metric | Rows | Sum of the rows | The number |
|---|---|---|---|
| Net sales, a sum | 586 order lines | 34,680.0363 | 34,680.0363 |
| Gross profit, over two models | 586 order lines | 21,320.8563 | 21,320.8563 |
| Orders, a count | 250 orders | 250 | 250 |
| Orders in one product category | 61 orders | 61 | 61 |
| The same list with the product's brand added | 72 rows | 72 | 61 |
| Ordering customers, listed by customer | 205 customers | 205 | 205 |
| Ordering customers, listed by order | 250 orders | 208 | 205 |
| Average order value, listed by order | 249 orders | 37,203.31 | 148.81 |
| Units on hand, latest day | over 10,000 rows | 16,201 (first 10,000) | 3,606 |
| The same list, held to the latest day | 2,182 variants | 3,606 | 3,606 |

So sums and counts work as they are, a distinct count needs the counted thing
as its row, a ratio needs its parts, a "latest" metric needs its day pinned,
and one column from the wrong side of a join breaks the list.

## Decisions

### R1. What the list shows depends on how the metric is built

| Metric | The list | How it relates to the number |
|---|---|---|
| Sum, or sums added and subtracted over one model | one row per row of that model, with what it adds | the rows add up to the number |
| Count | one row per counted thing, leaving out rows that add 0 | as many rows as the number |
| Distinct count | one row per counted value, such as one per customer | as many rows as the number |
| Ratio | one list per part, such as sales and orders, shown one at a time | each part's rows add up to that part |
| Sums over several models | one list per part | the same |
| Average or median of rows | the rows and their values | the number is their average or median, and the answer says so instead of showing a sum |
| Smallest or largest amount | the rows, largest or smallest first | the number is the first row |
| Latest day or month | the rows of that day or month | the rows add up, and the period line names the day |
| Share of total, running total, change on a period, average of daily totals | no list | the answer says why, and links the metric it is built on |

A first or last date and a text are not amounts, so they have no list. Nor has a
number read at its latest moment, since no filter can name a moment exactly, or
one with a condition on a total. A count or a lowest value that is turned round,
such as `-count(id)`, lists the rows of the count itself as its one part.

A part that is itself a governed metric carries that metric's name. More than
eight parts is no list. A total divided by the same total without its filters
is a share, so it has no list either.

### R2. Every list is checked against the number

The same request asks for the number under the same filters and compares the
two. This catches every case the table above does not foresee.

- They match: the panel shows the count and the number, and no more.
- They do not match: the panel shows the reason above the rows, with both
  totals where they differ. A list that fails the check is never shown as if it added up.
- A join repeats rows: the check counts the rows and the different keys among
  them. When the two differ, the answer says so with both counts.
- An average, a median, a smallest and a largest value are checked the same way.
- Numbers may differ only by what adding floating points loses, measured on the
  rows' values without their signs.
- Past the cap nothing can be checked, so a number that leaves out a filter that
  was sent, or one of its own, says that instead of being shown as capped.
- A number worked out from one other, such as `1 - avg(discount)`, has that as
  its one part. The rows are compared with the part, which is shown by its own
  name and value beside the number.

The check is computed in Postgres over the stored result, so it covers every
row up to the cap and not only the page shown.

### R3. Columns

In this order: the row's key, the date the period filters on, what the row adds
to the number, the model's foreign keys, then its visible dimensions in the
order the project wrote them. A foreign key is listed even when it is hidden,
because it says which order a line is on.

- A column comes only from the row's own model, so no join can repeat a row.
  There are two exceptions. A model with no date of its own shows the date the
  period filters on, where each row finds one such date. A distinct count lists the
  things counted, so its columns are those of the model the counted field
  points at, where each value finds one row.
- The screen shows the first eight columns and the CSV holds them all.
- Largest contribution first. Rows that add nothing are left out (R17).

A model without a `primary_key: true` dimension has no row to show. The answer
says so. Every model of the template has one.

### R4. The cap is the query's own: 50,000 rows

The panel reads 100 rows at a time. The CSV holds up to 50,000, largest first.
Past the cap a sum says how much of the number the rows cover: "These are the
50,000 largest rows, 95.3% of the number". The share is given for a sum only,
and only between 0 and 100%: with rows below 0 the largest can come to more than
the whole. The total count of rows is given only where it is known, which is for
a count. Rows without a value come last.

### R5. A reader may see the rows they could already query

Cerbos decides `query` on the metric's dataset, row rules narrow the rows, tags
mask the columns, and anfra is reached through the query service only. There is
no new action: anyone who may query a dataset can list these rows today with a
query of their own, so a second permission would protect nothing. A reader who
may not query the dataset does not see the number either.

That reasoning holds only if the reader could really get the same rows with a
query of their own. So the list **is** such a query: the same principal, sent
through `queryDataset`, with nothing widened. Where that query is refused there
is no list, and the panel says why. The anonymous demo visitor and a service
account go through the same call.

Two things follow for hidden definitions:

- A metric whose definition is withheld from the reader has no list. Its
  definition names something they may not see, and the parts would tell it. The
  same holds where the definition withheld is that of a metric it is built on.
- `hidden` on a measure or field is a display flag and not an access rule
  (`docs/decisions/semantic.md`). It keeps a field out of the catalog, and a
  query that names it still runs. So a metric over a hidden measure has a list:
  the reader could query that value per row themselves. A field that must not
  be read needs a policy tag, and then the rules below apply.

Rows can tell more than a total, so four rules are stricter than a query:

1. **A value that reads a tag masked for this reader has no list.** A tag with
   `aggregates: allowed` lets everyone see average salary. One row of that
   average is one person's salary. The same holds for a metric that counts by
   a condition on such a column: being in the list gives the condition away.
   A plain distinct count of the column is fine, since each row adds 1. Under a
   hash its list has no order, because sorting would tell the real values, and
   one row stands for no value and adds 0. It lists the hashes alone: columns of
   the thing counted need a join on the hidden value, which no query may make.
2. **A masked column shows its stand-in or is left out.** A hash is shown as
   everywhere else. A rounded, shortened or emptied value cannot name a row,
   so the column is left out and named as hidden. So is a masked column with a
   definition of its own: it may hold a total, which a query shows in the clear
   under `aggregates: allowed`. A column that comes back unmasked all the same
   closes the list.
3. **A masked key that cannot name a row means no list.**
4. **Rows picked by a filter on a masked column have no list.** Being in the
   list would give the filtered value away. A filter on a measure has no list for
   anyone, since a query may filter on a total over a masked column. Nor has one
   on a field the catalog does not show the reader.

Where a mask closes the list the answer says "Not for your role" and names the
tag that would open it. A masked column elsewhere on the model does not close a list. Which
tags a number reads is taken from the columns its compiled query works it out
from, and from the fields its definition names in the value and the conditions.
Where either does not say, any masked tag the query touches closes the list.

**Row rules.** A list under a row rule is proved like any query under one. Two
limits of that proof show here. A number dated by a shared calendar has no list
and no value, since no rule reaches the calendar; date the metric by the row's
own day. Columns with a time of day are left out and named, because the proof
does not read how the semantic layer writes them.

What remains: a list of one or two rows can point to a person through columns
nobody tagged, such as city and date. Masking the name does not prevent that. A
query has the same exposure today. The remedy is a tag on those columns, and
the guide to policy tags says so.

### R6. The audit names the metric and its filters

Each query writes its usual rows to `audit_event`, with the metric in
`metrics`. The row also keeps `{rows_behind: {metric, filters}}` in `after`,
because the hash of a query does not tell an admin which customers were listed.
The values of a filter on a tagged field are left out; its name is kept. One row
keeps at most 100 values, each cut at 200 characters, and how many there were.

### R7. One service, four doors

`apps/api/src/services/metric-rows.ts` reads the published definition, plans
the parts and runs them through `queryDataset`. It takes a metric, a part and
field filters, never AQL. The period is a filter like any other.

| Door | Call |
|---|---|
| REST | `POST /api/v1/metrics/:name/rows` |
| MCP | `get_metric_rows` |
| CLI | `mb metric rows NAME --from --to --filter --part --csv --json` |
| Web | the panel, through `packages/client` |

The answer holds the number, the row count, the sum, a `status`, a `reason`
with a stable code and plain words, the parts, the columns, the first page, the
CSV link and the AQL it ran. The next pages and the CSV use the stored result that
every query has.

The filters may make a query of at most 100,000 characters, as
`POST /api/v1/query` takes.

The demo's visitor reaches the REST route as they reach `POST /api/v1/query`,
since these are the same queries. An admin viewing as another person does not:
the record of such a read has no place for the metric's filters, so it could not
say whose rows were listed. The numbers open nothing while they view.

A click costs two queries, the rows and the check (four at worst, R15), and counts once against the
rate limit. Nothing is read, planned or fetched before the click.

### R8. On screen

- A click on a tile opens the metric page, as before. A small "See the rows"
  button on the tile opens the rows. It works with a mouse, a keyboard and a
  finger. Two meanings inside one tile would be easy to miss.
- In a table, a pivot, a trend and on the metric page, the number or the point
  itself opens the rows. A number that already links somewhere keeps its link.
- A point of a trend lists the rows of the step shown: a week's rows on a weekly
  chart. Adding a note to a chart works as before.
- It opens the side panel the product already has, wider than usual. From the
  top: the metric and its value, the period and filters, the count and the CSV
  button, then the rows. A ratio has a switch between its parts.
- A sentence appears only when the rows do not add up, or when they are an
  average. Everything else is in a tooltip.
- Below 1024 pixels each row is a card and the panel fills the screen. Nothing
  scrolls sideways.
- In a chart a tap shows the value first, and a second tap on the same point
  opens the rows. With a keyboard, the trend's table view has the same numbers.
- A target, a forecast and a printed page have no rows to open. Nor has a table's
  number whose row cannot be said exactly as filters, such as one in a segment
  that holds both no value and a blank one.

### R9. HTML reports and custom blocks come second, through the same route

The first version covers the built-in page blocks and the metric page. Reports
and custom blocks follow in a change of their own, with a small plugin of ours
beside the three the web app already runs (`apps/web/src/reports/numbers.ts`,
`settled.ts` and `blockPlugin`). anfra's own `view-underlying-data` plugin stays
out: it would send a query of its own instead of asking this route.

They come second because a report writes its own query. Its click has to be
turned into a metric and filters first, and the frame is untrusted code, so
that step needs its own security review.

The route is shaped for both from the start:

- The request is `{filters, from, to, part, page_size}` on a metric named
  `dataset.metric`. A filter is `{field, operator, values}`. The period can be given
  as `from` and `to` or as a filter. The page's filters, a report's filters and
  the clicked point are all filters,
  and an empty group is `is_null`. Nothing in it names a page or a block.
- It takes no AQL. A number a report computed itself is not a governed metric,
  and a condition that is not a field filter cannot be sent. Both are refused
  with a reason the plugin can show.
- The answer carries its own words and reason codes, so a caller needs no
  knowledge of the metric's definition.

What the second step must keep: the frame sends only the metric and filters,
after a click. The web app calls the route with the reader's own sign-in and
opens the same panel outside the frame. The access decision, the masks and the
audit are then those of a page. A custom block reaches only the datasets its
page declares.

## Choosing the columns

Status: approved with two changes on 18 December 2026, and built: a column whose
join loses a row is left out instead (R11), and at most seven are chosen (R10).

R3's list opens with ids. A reader of net sales sees `ol_000123`, an order id and
a product id, where they need the order's number and the product's title. A
project names the columns instead, and may take one from a linked model.

### R10. A project names the columns of a model's rows

```yaml
# semantic/metric_values.yml
rows:
  # One sold line: the order, what was bought and by whom.
  fct_orders_base__order_lines:
    - fct_orders_base__orders.order_number
    - dim_products_base__products.product_title
    - fct_orders_base__order_lines.customer_type
    - fct_orders_base__order_lines.sales_channel
    - fct_orders_base__order_lines.quantity
  # One order: when, where to and how far it is.
  fct_orders_base__orders:
    - fct_orders_base__orders.order_number
    - fct_orders_base__orders.order_created_date
    - dim_orders_base__shipping_cities.shipping_city
    - fct_orders_base__orders.fulfillment_status
```

- **The file** is `semantic/metric_values.yml`, because it already holds what a
  metric offers a reader: its date, its breakdowns, and the order and names of
  its values. Like `value_order` and `value_names`, the choice is by model, with
  each column written as `model.field`.
- **The key is the model a row stands for.** For a distinct count that is the
  model of the things counted, so ordering customers use the customers' list.
- **One choice per model**, for every metric and dataset that lists its rows.
- **A metric can have its own**, in the same shape, beside its other settings. It
  goes before the model's choice, for that metric alone. Refunds and sales are
  both sums over the order lines, and a reader asks other things of each:

  ```yaml
  metrics:
    ecommerce_sales.total_refunds_excl_vat:
      rows:
        fct_orders_base__order_lines:
          - fct_orders_base__orders.order_number
          - fct_orders_base__order_lines.refunded_quantity
  ```

  It names the model too, because the parts of a ratio can stand for different
  rows. A model it does not name keeps the choice under `rows`. The metric is the
  one the reader asked for, also when the list shows one of its parts. The checks
  and codes of R11 hold for it, read over the metric's own dataset, and name it as
  `metrics.<dataset>.<metric>.rows.<model>`.
- A hidden dimension can be chosen. `hidden` is about display, not access.
- The screen shows one to seven chosen columns in the order written, then what
  the row adds, so eight at most. It shows no key and no id that was not chosen.
  Where none of them is this reader's, it shows the key. A count shows no value
  column, since each of its rows adds 1.
- The CSV opens with the same columns. After them come the key, the date, the
  foreign keys and the model's visible dimensions, so no id is lost.
- **A column that a dataset cannot reach is left out there.** The sales dataset
  above has no shipping cities, so its orders list shows three columns. A column
  that no dataset can reach is refused.
- A model without a choice keeps R3's columns, with R12's names.

`mb metric columns [MODEL] --json` reads the project's files and needs no
deployment. It lists every column the model could take by the model it is of,
with its label, its place in the choice and its tags. `chosen_by_metric` lists the
metrics with a choice of their own. For each dataset it gives
the joins that lead there, whether every row keeps its place, and whether the
dataset's row rules leave those columns out. It says what a reader who may not
see a column's tags gets, the value's hash or nothing, and names the models whose
columns no list can take, with the reason. So an agent can pick from what works.

### R11. A joined column may not repeat a row

A column may come from another model when every active join on the way from the
row's model is many-to-one, or one-to-one in either direction. The joins are
read from the dataset's own relationships, never from the choice.

`mb check` refuses the rest. Each refusal carries the field, the value, the rule
and a suggestion that passes:

| Code | Refused |
|---|---|
| `metric_values.rows_unknown_model` | a key under `rows` that is no model of a dataset, or of the metric's own |
| `metric_values.rows_no_key` | a model without one `primary_key: true` dimension, which has no rows to list |
| `metric_values.unknown_field` | a column that is no dimension of a model |
| `metric_values.rows_repeat` | a column whose join finds several rows, such as an order's lines |
| `metric_values.rows_unreachable` | a column that no dataset with the model can join |
| `metric_values.unreachable_field` | a column whose model is reached more than one way in a dataset, or a list anfra does not compile |
| `metric_values.schema` | no column, more than seven, or one named twice |

**One way alone may lead to a column's model.** With two, such as an order's own
country and its customer's, nothing says which one the list would show. `mb check`
refuses the column, and names the joins. The API leaves it out for a deployment
that was not checked. Where only one dataset has two ways, the other datasets'
metrics can keep it under `metrics.<dataset>.<metric>.rows`.

**Every join anfra may take counts as a way.** A wrong name beside a number is worse
than none, so what is not known counts against a column:

- A join written with `<`, `=`, `==`, `>=`, `<=` or `!=`. anfra takes it as a
  one-to-one join, and the catalog names only its two models. It counts from both
  sides, also where it is inactive. Write it with `-` to have it read as it is.
- An interval join, a `many_to_many` Relationship such as a membership in force on
  a day, only where it joins the same two models as a join on the way. There anfra
  takes the one written first, and the catalog does not hold that order, so the way
  is never sure. Everywhere else anfra ranks a way over an interval join below every
  way without one. So orders keep their customer's name where memberships join the
  customers too, and the orders' dates through an interval. An inactive interval
  join does not count. No column is taken over an interval join itself, as it finds
  several rows.
- A join that a metric sets for itself with `with_relationships`, on or off. An
  order's amount may be joined to its recipient where the dataset joins orders to
  their buyer, and its list then takes the recipient too. So a list of that metric
  takes no column, name or link over a way such a join could be part of. A
  relationship given by its name does not say its models, and then no column of
  another model is taken. `mb check` notes the metrics as `rows_unused`, and
  `mb metric columns` names them in `left_out_of_metrics`.
- A join the reader's catalog does not show. Where the catalog cuts a dataset's
  models or joins short, or was written before it named such joins, no column of
  another model is taken. The date the period filters on is the exception: the
  list's own filter takes the same way to it, so the date shown is always the one
  the period picked the row by. It goes where the metric sets a join that may lead
  to it, and where an interval join stands beside a join on the way: the filter may
  take that one, which finds a row many days.

**A column worked out from another model is taken where exactly one sure way, over
active joins, leads from the model of its definition to each model that definition
reads.** A dimension of the customers may be the country they live in. The way from
the rows does not count for that part, so an order's list shows the country of its
customer also where the orders lead to the country they ship to. anfra takes the same
way, refuses the column where there is none, and takes the one written first of two
joins between the same two models
(`apps/cli/tests/semantic_rules/test_rows_ways_against_anfra.py`). So with an interval
join or one with another operator beside the plain one, the column is left out.

A definition is followed through the fields it names and the measures of their own
model, each from its own model on. It may also add up the rows of a model that leads
to its own. A join the metric sets does not count here, as anfra works a dimension
out over the dataset's own joins. Masks, row rules and joins that lose a row decide it
as they decide a column of that model. The period's date follows the same rule where
it is worked out itself.

**A definition that holds anything not known for certain leaves the column out.**
That is a metric, another model's measure, a model named whole (`count(orders)`), a
name nothing has, a function outside the known ones, `with_relationships`, a dot with
spaces around it, or a backslash before a quote. In `@sql`, names are read inside
`{{ }}` only. What else the SQL reads is its author's, so SQL that reads other rows
itself is shown as it is. A catalog that is cut short leaves out every column that is
worked out from others.

One reader decides what a definition names: `names_read` in `row_columns.py`. `mb
check` uses it, and the catalog sync keeps its answer on the field as `reads` and on
the model as `measure_reads`, which the API plans by. A catalog synced by an older
runner has neither, so its worked-out columns are left out until the next sync.

`mb check` notes such a column as `metric_values.rows_unused` with the dataset, the
reason and what would show it, and fails nothing, since 0.5.24 took it. `mb metric
columns` lists it under `not_possible`, or names the datasets that leave it out in
`left_out_in`.

**A distinct count's columns are those of the thing counted.** Its list is read
from the rows that name the thing: a count of ordering customers joins from the
orders. So a column is taken only where the one way from those rows passes the
counted field. The order's country is then never shown as the customer's. Where
both have one, the column is left out of that list, unnamed, as it is where a
dataset cannot reach it. `mb check` compiles such a list by the counted field too,
and notes what it leaves out as `metric_values.rows_unused`, which fails nothing.
The same note says that a metric's own choice names a model none of its lists has
rows of, such as one the metric only filters by.

The check reads declared cardinality, which data can break. So R2 stays as it
is: the answer counts the rows and the different keys among them, and a list
whose join repeats a row says `rows_repeat` and is never shown as adding up.

A join can also lose a row. anfra 0.26.0 writes a `one_way` relationship as a
`LEFT JOIN` and a two-way one, the default, as an `INNER JOIN`. A row whose id
finds nothing then drops out when a column is taken through a two-way join. A
column only describes a row, so it must never remove one:

- **The rows are counted without the joined columns.** The check query asks for
  one more measure, how many keys the list has under the number's own conditions.
  It is compared with the keys in the list. So a lost row is seen for an average, a
  median, a lowest and a highest value too. A count needs no measure of its own:
  its value is how many rows it has.
- **Where the list has fewer, it is made again** without the columns that came
  over a two-way join, and the answer names them in `dropped_columns`. The rows
  and the number are then those of a project that chose no such column. The
  second list is used only where it really has more rows, as a number that counts
  a row twice is larger too.
- **Where the rows cannot be counted, the column stays** and the answer names it in
  `unchecked_columns`. That is past the 50,000 rows, where the key or the field
  the number skips empty values of is masked, and where a tag with
  `aggregates: deny` sits elsewhere on the model. The proof refuses a count there,
  and the number is then asked for again without it.
- **A list that then does not come to its number is made again as well**, without
  the columns over a two-way join. Where that list has more rows it is the one
  shown, and the columns are in `dropped_columns`. Where it has as many, no row was
  lost and the columns stay.
- **Under a row rule no count is asked.** The proof accepts no second measure with
  conditions of its own. None is needed where the only way from a row to the
  rule's model passes the joined model: the rule asks for those rows
  already, so the column can lose no more. Any other column is named as unchecked.

`mb check` points at a chosen column over a two-way join with
`metric_values.rows_two_way`. It is a note and fails nothing. It says what to
check first: where dbt's `not_null` and `relationships` tests pass on the id, no
row is lost and nothing has to change, as in the template. Only where rows do
find nothing does it suggest `one_way`, once no metric counts on the join to
leave those rows out.

### R12. Without a choice, an id shows its name where the project declares one

An entity page already says what names its entities: the `label` of the block
that lists them (`entity_label` in `mb page list --json`). Where a row's foreign
key points at a model with exactly one such label, the screen shows the label in
the id's place, and the CSV holds both. In the template an order line then
shows its product's title with no choice made.

This holds for a `one_way` join only, since a default must not be able to lose a
row (R11). An order line joins its order two ways, so it keeps the order's id
until the project chooses the number.

**A name with a policy tag is never filled in**, not even for a reader who may see
it. Nor is one where the id or the page's key has a tag. A tag can mean that the
value points to a person, and a person is named only where the project chose the
name. The id then stays.

Nothing is guessed from a field's name. A model without an entity page, or with
two labels, keeps its id, as today. So does a reader for whom the name cannot be
proved under a row rule.

### R13. A name links to its entity page

A shown column that is an entity page's label links to that page. The row
carries the page's key as a column of its own, which the screen hides and the
CSV keeps. The link is there only when Cerbos lets the reader view the page and
neither the name nor the key is masked for them. The answer gives the page's
path and the key's column; the web app builds the address as a table block does.

### R14. A joined column gives away nothing a query would not

The choice is a list of names and no permission. The list is still one query of
the reader's own through `queryDataset` (R5), and each name is looked up in what
the catalog shows this reader of this dataset.

| For this reader | The joined column |
|---|---|
| its field is hashed | shows the hash, as everywhere |
| its mask cannot name a row, it is locked, or it is masked and worked out | is left out and named in `hidden_columns` |
| a field its join reads is masked or locked, at either end and on any step | is left out and named: no query may join on a masked field |
| the dataset or the model is not theirs to see | is left out and not named |
| row rules hold, and its model or a step to it does not reach every ruled model by many-to-one joins | is left out and named |
| row rules hold, and it has a time of day | is left out and named, as R5 says |

- **Row rules.** The proof accepts a table only when declared many-to-one,
  single-column joins lead from it to the ruled table. Under a rule on the
  order's country, a line's order number is proved. Its product title is not, as
  no join leads from a product to a country. Asking for it would lose the whole
  list, so it is left out before the query is made. The proof itself is
  unchanged: a plan this reading gets wrong is refused, never let through.
- The rows are sorted by what they add and then by the key, never by a joined
  column. No filter is added on one. The CSV's name holds no column.
- An error names no value. The audit is R6's, unchanged.
- `hidden_columns` gives a label that the catalog already shows this reader. A
  field marked `hidden` in its model is left out without its label.
- **The second list of R11 is the same query with fewer columns**: the same reader,
  filters, pins and sort, decided, proved and audited again. It can hold no row
  that the reader's list without a choice would not. `dropped_columns` gives a
  label and no row, value or count.
- A join that the proof refuses all the same, or that anfra does not compile, is no
  reason to keep the rows from the reader. They are asked for once more without any joined column, and those
  columns are named in `hidden_columns`. A list whose own columns are refused is
  refused again.

No boundary moves: same door, same query, same decision. The threat model's
entry for the route gains the joined columns and the two join rules.

### R15. What it costs

A click normally costs two queries, the check and the rows. A joined column adds a
join to the rows, and one over a two-way join a measure to the check. A link adds
one Cerbos decision per entity page shown.

**Four queries are the most.** The check is asked again where the count in it is
refused. The rows are asked again at most once: without any joined column where a
join is refused, or without those over a two-way join where one lost a row or the
list does not come to its number. A click pays one token of the query allowance
whatever it takes, so a reader can cause up to four queries for a token. Charging
one for a repeated list can come later.

Measured on the sample data in Postgres, 12 runs of each list through
`queryDataset` with the cache missed, on a server other work shared. "Joined" adds
the product's title, its key and the order's number to today's columns.

| List of net sales | Rows | Today, median | Joined, median |
|---|---|---|---|
| August 2026 | 586 | 114 ms | 108 ms |
| All of it | 20,127 | 816 ms | 830 ms |

Both differences are smaller than the spread between runs. The rest of a list's
time is the store and the first page, which grow with rows and not with joins.
The build measures the whole click again, on a server with nothing else on it.

### R16. Custom blocks and reports

The design fits R9. The choice is made on the server by the row's model, so a
frame sends nothing more than its metric and filters, and gets the same columns.

### R17. Rows that add nothing are left out

A sum is often read from rows most of which add 0: on most order lines nothing
was refunded. Those rows say nothing about the number, and they stand between
the reader and the ones that do.

| The number | Left out |
|---|---|
| a sum, a count, a distinct count | a row whose value is 0 or empty |
| an average, a median, a lowest, a highest | a row whose value is empty; a 0 counts |

An average of one field never reads the rows without that field: the query itself
skips them, as the number does. They are not in the list and not in its counts.
`left_out` counts those rows only where the value is worked out from several
fields.

- **The answer says how many.** `rows.listed` is how many rows the list holds and
  `rows.left_out` how many it left out. `rows.total` is both. The panel says
  "812 of 2,340 rows · 1,528 add nothing and are left out".
- **Each row is judged by itself.** Two rows of 5 and -5 cancel out and both stay.
- **The check of R2 is as strict as before.** A row of 0 changes no sum, and an
  empty one no average. A join that repeats a row is looked for among all the
  rows, and so is a row that a join lost (R11).
- **The CSV and the pages hold the same rows as the panel.** A row is left out as
  it arrives from anfra and before it is stored, so there is one list.
- **The count gives away nothing.** It is taken from the reader's own rows, after
  the row rules and the masks, and from the same query. A list that is refused, as
  for a masked value, gives no count.
- **A number is written as its field says.** `rows.columns[].format` is the format of
  the AML field. The panel and the text of `mb metric rows` use it, so a quantity
  reads 40 and a price €12.50. Without one a number keeps its digits and loses only
  trailing zeros, as it may be a year or an id. The records and the CSV hold the
  stored value, and in a terminal so does what each row adds. There a format with
  words or conditions is shown as one without: only the web draws those.
- The query in `rows.aql` is unchanged, so running it returns the rows of 0 too.
- Past the cap, the 50,000 rows read still hold the rows of 0 among them. They are
  left out, and `rows.total` is then not known for a sum.

A filter in the query itself would spare the transfer and spend the cap on rows
that count. It was not chosen. How many rows it left out would take a query more on
every click, with a condition that the proof refuses under a row rule.

### Upgrade

`rows` is optional, so no project has to change. Two things change without a
choice. Where R12 finds a name, an answer and a CSV gain a column, and no column
goes away. Rows that add nothing leave every list and its CSV (R17). Both go in
the changelog, and no `mb upgrade` migration is needed.

### How the choice is proved

The probe behind R14's table ran on real Postgres, Cerbos and anfra 0.26.0. It
found a hashed title shown as its hash, a title under `null` and a masked key at
either end refused by the query, a rule on the order's country that proves the
order's number and refuses the product's title, and a rule on the product's
brand that does the reverse. Each becomes a security test that the list leaves
the refused column out and still adds up. So do a locked column, a model the
reader may not see, a page they may not open, and a join that repeats a row.

Two more run on an anfra that serves orders with a second city. A sum and a distinct
count that join that city never show its name beside the one an order ships to, and
a product's title goes where an `==` join also leads to the product. A list whose
column the proof refuses under a row rule leaves two audit rows, one `forbidden` and
one `ok`, and only the reader's rows.

A list names the city an order ships to past memberships that reach the cities over
an interval, and takes no country where an interval join stands beside the order's
own. `test_rows_ways_against_anfra.py` compiles each way to write the two, so an
anfra that ranks them otherwise fails it. `mb check` and the API decide by one table
of cases, `apps/cli/tests/metric_values/ways.json`.

## Not in this change

- The plugin for HTML reports and custom blocks (R9). Until then a report can
  copy the AQL in the answer into a query of its own.
- A reader choosing, sorting or filtering the panel's columns themselves.
- A label of its own for a column, and a way to say which of two joins a column
  comes over (R10). A model reached two ways is refused as `unreachable_field`.
- An order of the rows other than largest first, such as a balance that runs out.
- A list for a number worked out from totals, such as a fee spread over days.
- A switch that turns the rows off for one metric. The same rows stay one query
  away, so it would look like protection without giving any.

## How it is proved

- The planner, per row of R1's table, on definitions from the template.
- On real Postgres and anfra: the totals of the table at the top, a multiplying
  join, the cap, and each refusal.
- A security test for each rule of R5: no access, a row rule, each kind of
  mask, a tagged measure, a tagged condition, a tagged filter in the audit.
- Screens at 1920, 1280, 768 and 375 in a running app.

## When this stops being right

- anfra answers the rows behind a metric itself, with the caller's filters and
  row rules. Then R1 and R3 are its job and R2, R5 and R6 stay ours.
- A project needs to allow a total and refuse its rows for the same reader.
  That needs a rule on every query, not on this panel.
