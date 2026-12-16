# Rows behind a number

A reader clicks a number and sees the rows that make it up: the same filters,
the same period, a count and a CSV. Agents get the same answer through MCP and
`mb`. The rows add up to the number, or the answer says why they do not.

Status: proposed. Nothing is built yet.

## What was measured first

Run on the ecommerce sample data (August 2026) against anfra 0.26.0. Each list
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
| Ratio | one list per part, such as sales and orders | each part adds up, and the formula shows how the parts give the number |
| Sums over several models | one list per part | the same |
| Average or median of rows | the rows and their values | the number is their average or median, and the answer says so instead of showing a sum |
| Smallest or largest | the rows, largest or smallest first | the number is the first row |
| Latest day or month | the rows of that day or month | the rows add up, and the period line names the day |
| Share of total, running total, change on a period, average of daily totals | no list | the answer says why, and links the metric it is built on |

A part that is itself a governed metric carries that metric's name. A metric
that the reader may not see is not named, as in the metric tree.

### R2. Every list is checked against the number

The same request asks for the number under the same filters and compares the
two. This catches every case the table above does not foresee.

- They match: the panel shows the count and the number, and no more.
- They do not match: the panel shows both totals and the reason, above the
  rows. A list that fails the check is never shown as if it added up.
- A join repeats rows: the check also counts the key with and without
  repeats. When the counts differ the answer says how many rows are counted
  more than once.
- Decimals are compared exactly. Floating-point numbers may differ by one
  part in a billion.

### R3. Columns

In this order: the row's key, the date the period filters on, what the row adds
to the number, then the model's visible dimensions in the order the project
wrote them. A hidden foreign key gives way to the visible key of the model it
points at.

- A column comes only from the row's own model, or from a model it points at
  where each row finds at most one match. A column from any other model could
  repeat rows, so it is never added.
- The screen shows the first eight columns and the CSV holds them all.
- Largest contribution first.

A model without a `primary_key: true` dimension has no row to show. The answer
says so. Every model of the template has one.

### R4. The cap is the query's own: 50,000 rows

The panel reads 100 rows at a time. The CSV holds up to 50,000, largest first.
Past the cap the answer gives the true count and how much of the number the
rows cover: "50,000 of 182,340 rows, 81% of the number".

### R5. A reader may see the rows they could already query

Cerbos decides `query` on the metric's dataset, row rules narrow the rows, tags
mask the columns, and anfra is reached through the query service only. There is
no new action: anyone who may query a dataset can list these rows today with a
query of their own, so a second permission would protect nothing. A reader who
may not query the dataset does not see the number either.

Rows can tell more than a total, so three rules are stricter than a query:

1. **A value that reads a tag masked for this reader has no list.** A tag with
   `aggregates: allowed` lets everyone see average salary. One row of that
   average is one person's salary. The same holds for a metric that counts by
   a condition on such a column: being in the list gives the condition away.
   A plain distinct count of the column is fine, since each row adds 1.
2. **A masked column shows its stand-in or is left out.** A hash is shown as
   everywhere else. A rounded, shortened or emptied value cannot name a row,
   so the column is left out and named as hidden.
3. **A masked key that cannot name a row means no list.**

In each case the answer says "Not for your role" and names the tag and who can
open it, with the words the rest of the product uses for a masked field.

What remains: a list of one or two rows can point to a person through columns
nobody tagged, such as city and date. Masking the name does not prevent that. A
query has the same exposure today. The remedy is a tag on those columns, and
the docs say so.

### R6. The audit names the metric and its filters

Each query writes its usual rows to `audit_event`, with the metric in
`metrics`. The row also keeps `{rows_behind: {metric, filters}}` in `after`,
because the hash of a query does not tell an admin which customers were listed.
The values of a filter on a tagged field are left out; its name is kept.

### R7. One service, four doors

`apps/api/src/services/metric-rows.ts` reads the published definition, plans
the parts and runs them through `queryDataset`. It takes a metric, a period and
field filters, never AQL.

| Door | Call |
|---|---|
| REST | `POST /api/v1/metrics/:name/rows` |
| MCP | `get_metric_rows` |
| CLI | `mb metric rows NAME --from --to --filter --part --csv --json` |
| Web | the panel, through `packages/client` |

The answer holds the number, the row count, the sum, `adds_up`, a `reason` with
a stable code and plain words, the parts, the columns, the first page, the CSV
link and the AQL it ran. The next pages and the CSV use the stored result that
every query has.

A click costs two queries, the rows and the check, and counts once against the
rate limit. Nothing is read, planned or fetched before the click.

### R8. On screen

- The number is the click target: the value of a tile, a point or bar of a
  trend, a cell or total of a table or pivot, the value on a metric page. The
  rest of a tile still opens the metric page. The tooltip says "See the rows".
- It opens the side panel the product already has, wider than usual. From the
  top: the metric and its value, the period and filters, the count and the CSV
  button, then the rows. A ratio has a switch between its parts.
- A sentence appears only when the rows do not add up, or when they are an
  average. Everything else is in a tooltip.
- Below 1024 pixels each row is a card and the panel fills the screen. Nothing
  scrolls sideways.
- In a chart a tap shows the value first, and a second tap on the same point
  opens the rows. With a keyboard, the trend's table view has the same numbers.
- A target, a forecast and a printed page have no rows to open.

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

- The request is `{filters, part}` on a named metric, with `dataset` when two
  datasets share the name. A filter is `{field, operator, values}`. The period,
  the page's filters, a report's filters and the clicked point are all filters,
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

## Not in this change

- The plugin for HTML reports and custom blocks (R9). Until then a report can
  copy the AQL in the answer into a query of its own.
- Choosing, sorting or filtering the panel's columns.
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
