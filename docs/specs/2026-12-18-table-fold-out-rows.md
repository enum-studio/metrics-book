# Rows that fold out in a table

A reader opens a row of a table, such as a product category, and sees that
row's values of a finer dimension, such as its sub categories, with the same
columns. The row keeps the metric's own governed number. The parts are read
only when a row is opened.

Status: 18 December 2026, approved. Slice 1 builds the key, its proof and the
part query. Slice 2 builds the screen. Slice 3 builds the exports.

Pictures of the block on the sample shop's data:

| | Light | Dark |
|---|---|---|
| 1280, product categories open by sub category | [light](../assets/specs/2026-12-18-table-fold-out-rows/parts-1280-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/parts-1280-dark.png) |
| 375, the same | [light](../assets/specs/2026-12-18-table-fold-out-rows/parts-375-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/parts-375-dark.png) |
| 1280, a channel open by product category, where parts overlap | [light](../assets/specs/2026-12-18-table-fold-out-rows/overlap-1280-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/overlap-1280-dark.png) |
| 375, the same | [light](../assets/specs/2026-12-18-table-fold-out-rows/overlap-375-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/overlap-375-dark.png) |

The other states are described in "The screen" below.

## What exists, and what this adds

The `table` block takes `rows` as one dimension, or as a list of 2 to 6 that the
reader switches between: one grouping at a time, never nested. `kpi_tiles` has a
`breakdown` that reads nothing until its button is pressed, and Goals says in a
footer whether a goal's parts add up. Nothing folds a table row into a second
dimension. This adds that, on the existing block, with one key.

## The page file

```yaml
- table:
    rows: products.category
    breakdown: products.sub_category
    columns: [net_sales, {metric: net_sales, change: percent}, orders]
```

### F1. The key is `breakdown`

`kpi_tiles` already uses the word for "this unfolds into", so a second word
would give agents two for one idea. A tile's `breakdown` is a short name, since a
tile holds one metric. A table's `rows` already takes `model.field`, so its
`breakdown` does too.

### F2. One extra level

A part cannot be opened again. Each level multiplies the rows read and the
indentation on a phone. A project that needs a third level uses two tables, or a
`link` to an entity page.

### F3. Two kinds of finer dimension, proved and never declared

`mb check` works out the kind from the relationships, and `mb build` writes it
into the built page as `breakdown: {by, kind}`.

| Kind | What it means | Example | Parts |
|---|---|---|---|
| `one` | Every fact row has one value of each dimension. | A product has one sub category. | Share no fact row. A sum adds up to the row. |
| `several` | A row's model can have many values, over one one-to-many join. | A product has many tags. | Overlap. Never totalled. |

The proof is the one a table's `rows` already gets
(`TableBreakdowns.refusal`), taken over the pair of rows and part
(`TableBreakdowns.part_kind`).

- **`one`:** the metric splits by both dimensions at once. Each alone is not
  enough: which model a `unique()` lists depends on every field of the grouping.
  No hierarchy is asked for, so "channel, then product category" passes too.
- **`several`:** the metric splits by the rows. Exactly one active join of one
  column leads from a bridge model many-to-one to the rows' model, and the finer
  dimension is on the bridge or on a model it reaches. Each part is then the
  metric narrowed to that value.

Six things break `several`. Each is refused:

| Refused | What a reader would have seen |
|---|---|
| The bridge's join is `'one_way'`. | The row's own number in every part. |
| The metric is read on one day: a latest date or a calendar's last day. | Each part reads every day. |
| The metric changes the bridge's join with `with_relationships`, or leaves the finer dimension out with `of_all`. | A part that is not the metric narrowed to it. |
| The facts' join to the rows is two-way. anfra then mixes a filter on the bridge with the others: a filter on a tag loses the page's period, and a metric on its own date takes the date of the column before it. | 4 sales under "Leather" where 3 were in the period. |
| The metric lists rows with `unique()`, and a third model has both its values and the part. anfra then lists that model's rows. | Parts worked out over the wrong rows. |
| A filter reaches the metric and the bridge apart, such as the page's period on a date both have. The metric's own joins count too. | Parts dated outside the period go missing. |

Every metric column must be of one kind, or the table has no one true sentence
about its parts.

No uniqueness test is asked for, and the dbt manifest is not read. anfra groups
the bridge by key and value before it joins it, so a product written twice
under one tag counts once. This was measured.

### F4. With `rows` as a list

`breakdown` belongs to one dimension, as `label` and `link` do, so it goes in
the entry it opens:

```yaml
rows:
  - {dimension: products.category, breakdown: products.sub_category}
  - {dimension: orders.channel}
```

At the table's own level beside a list it is refused with `pages.table_splits`.
Switching split closes every open row.

### F5. With the rest of the table

| Key or column | With `breakdown` |
|---|---|
| `label` | Names the row only. A part shows its own value. |
| `link` | Opens the row's page. A part has no link. A linked table, or one of a page's record type, groups by that model's key and not by `rows`, so its parts are read by that same key. |
| `sort`, the sort buttons | Order the rows. Each row's parts follow in the same column and direction. |
| `totals` | Unchanged. A part is never counted in the Total row. |
| `change` columns | Parts show their change. A part with numbers only in the comparison period keeps a row, as a table's rows do. |
| `where` columns | Limit the part's number the same way. The filter is part of the proof: every fact the metric reads must reach its field through active many-to-one joins, so a filter on a second bridge is refused as it is inside a metric. One on the `breakdown`'s own field is refused, since every other part would be empty. |
| A `percent_of_total` column | A part shows its share of the same whole as its row does, never 100%. In the Total row it reads 100%, as today. |
| Search, paging | Count and filter rows. A row's parts stay with it. |
| A dimension column, a metric of another dataset, `segments`, `actions`, `draw` | Refused. |

### Refusals of `mb check`

| Code | When |
|---|---|
| `pages.table_breakdown_dataset` | A metric column cannot be proved to split by both dimensions, or the columns are of two kinds. `value` names the join, function or token that stopped the proof. |
| `pages.table_breakdown_fan_out` | More than one join leads from the finer dimension to the rows' model, or that join is not one column equal to one column. |
| `pages.table_breakdown_same` | `breakdown` is the table's own `rows`. |
| `pages.table_breakdown_unsupported` | It stands beside something F5 refuses, or there is no metric column. |
| `pages.where_is_breakdown` (existing) | A column's `where` names the field the rows fold out into. |
| `pages.table_splits` (existing) | It stands at the table's level beside a list of `rows`. |
| `pages.unknown_dimension` (existing) | It names no dimension. |

## The read

### F6. Parts are read when a row opens

A closed table costs the page what it costs today. No part query is in the page
read or in its cap of 40. The first opened row sends one query through
`POST /api/v1/query`, so Cerbos decides it and `audit_event` records it:

```
explore { dimensions { category: products.category, sub_category: products.sub_category }
          measures { net_sales: net_sales, ... } filters { <the table's period> } }
```

It carries the page's filters, the entity and the `where` columns as the table's
own query does. A `change` column adds the same query over the comparison period.

### F7. One read for every row

The read holds the parts of every row, not of the opened one.

| | One read for every row | One read for each opened row |
|---|---|---|
| Queries a reader can cause | 1, or 2 with a change | one for each row opened |
| The next row opened | already there | waits again |
| Sent to the server | no row value | the row's value, which a mask would refuse |

It asks for no order, because a sort by a masked field is refused. The browser
orders the parts by what it shows.

A read that reaches its limit (50,000 rows, or 2,000 on the public demo) shows no
part and says so: "There are too many parts by sub category to read at once.
Narrow the period or a filter." A table with `period: false` says "Narrow a
filter." Which rows a cut read holds whole cannot be told.

One read serves the table, so a refusal or a failure covers the table too. No row
is refused alone.

An opened row shows its first 50 parts in the table's order, then "and 12 more".
The sum in F10 is over all of them.

### F8. The plan names it, the address keeps it

`mb pages plan --json` lists what an opened row will ask:

```json
{"opens": [{"block": "0.1", "part": "table_breakdown", "dataset": "sales", "aql": "explore { ... }"}]}
```

A change adds `table_breakdown_comparison`. `opens` is empty for a page without a
`breakdown`.

The address keeps the open rows under the table's own place: `open` once for each
open row, or `openall=1` with `closed` for the rows closed again. The API refuses
an address over 2,048 characters, so past 1,800 the row opened first closes. A row
without a value opens and is not kept. Nor does a row show parts where two rows
have one key, which a `label` with several values per key makes: every part would
land under both.

## Adding up

### F9. What the table says about its parts

The kind (F3) says whether parts share rows. The metric's `rollup:` tag says
whether its numbers add.

| Kind | Metric | The table says |
|---|---|---|
| `one` | `rollup:sum` | Nothing while the parts add up, else F10. |
| `one` | `rollup:distinct` | "Parts by product category overlap in Orders: they can add up to more than Email." |
| `one` | A rate, an average or a balance | Nothing. No one expects it to add. |
| `one` | No `rollup:` tag, such as a metric over several facts | "Not checked: whether the parts of Margin add up." |
| `several` | Every metric | "Parts by tag overlap: they can add up to more than Footwear." |

### F10. When parts do not add up

For a `one` level and a `rollup:sum` column, the table adds all parts of a row and
compares them with the row's number, under the same tolerance as a metric's own
rows (`sameNumber`): what floating-point numbers lose to rounding, one part in
100 billion.

- **A difference is one sentence** under the parts with both numbers: "Does not
  add up: the parts make 8,558 in Orders, not 9,870."
- **Both sides must come from one publish.** An answer does not say which publish
  it read. So before the table claims a difference, it reads its own query once
  more. If the row's number moved, it claims nothing and asks whether the page's
  answers still hold. A new version reads the table and its parts again. The
  public demo is told no version, so its rows follow at their next read.
- **A row with a number and no parts** is a difference too. A row without a number
  and without parts says "No parts by sub category in this period.", or "across
  all dates" in a table with `period: false`.
- **A part without a value** is one part named "No value", and adds up like any.

## Access

The part read is an ordinary query through the same service as the table's own.
It adds no route, no action and no way around a mask or a row rule.

| Case | What an opened row shows |
|---|---|
| The part is masked with a hash | The parts, each named by its hash. |
| The part is masked another way, or its tag does not allow the grouping | The service's refusal in place of the parts. No part and no count. |
| The row is masked with a hash | Its parts. A hash still tells rows apart. |
| The row is masked another way | A refusal. Several rows share one shown value under such a mask, so parts would land under the wrong row. The service refuses the grouping, and `refuseSharedKeyMask` refuses the join in the browser. |
| The reader has a row rule | Only parts of rows they may see. The row-plan checker accepts many-to-one joins only, so a `several` level is refused to every reader with a row rule. |
| A metric is withheld | An empty column, as in the rows. The metric is in no part query and in no sentence. |
| The public demo | The same, under its cap of 2,000 rows. A refusal says only "Parts by sub category cannot be shown.", on the screen and in a file. |
| An admin views as another person | What that person would see. |

Each part read writes one `audit_event` row. It names no row value, because none
is sent.

The address holds the keys of open rows, as it holds a filter's values. They are
the keys the reader was given, so a masked key is there as masked. A link sent on
shows them to whoever gets it.

## The screen

- **The caret** is a button before the row's label, 28 pixels on a screen and 44
  on a phone, with `aria-expanded` and `aria-controls`. Its label is "Show
  Footwear by sub category". A row with `link` keeps its click. "Open all" stands
  above the table.
- **The parts** sit on a sunken ground, indented, in a lighter weight, with the
  same columns and formats. They are a `rowgroup` of their own. The Total row
  stays last.
- **Below 1024** a row is a card, and its parts are smaller cards under it along a
  rule. Nothing scrolls sideways.
- **Loading, a refusal and a failed read** are one line under the opened row,
  announced once for the table. A failed read has "Try again". With every row open
  the line stands once. While newer parts are read, the last ones stay.
- **Keyboard:** Tab reaches the caret, Enter or Space toggles it, and focus stays.

## Every other client

- **`get_page` and Markdown:** one table. An opened row is followed by its parts,
  with a second column for the part's value. A sentence about the parts follows as
  a quoted line. With every row closed the table itself is today's. A sentence
  after it says which rows have parts that are not shown, and the filter that
  opens them.
- **CSV:** the same rows, with a `level` column only when a row is open: `parent`,
  `closed`, `part`, `overlapping_part` or `total`. It holds every part, not 50.
- **PDF and PowerPoint:** as the screen shows the rows, with a last line that
  says which parts are not shown. A stored picture of a page shows them closed.
  `mb page export --filter table.0.1.open=Footwear` opens one, in the second block
  of the first section.
- **A key for a table that does not open** is refused with
  `pages.open_not_offered`. A key for a row the table does not show is no
  refusal, since rows change with the period: the export says how many are
  missing.
- **A refused part read** (a mask, a locked column or a row rule) stands in the
  place of the parts, and the export goes on. A limit or an outage fails it.
- **A publish between the rows and the parts** is said in the file, which cannot
  read itself again.

## What was measured

`apps/cli/tests/semantic_rules/test_table_breakdown_kinds_against_anfra.py` runs on
the pinned anfra with a few products in DuckDB, with and without a period. For each
metric and join it lists, every part equals the metric narrowed to the row and that
value, and no part with a number is missing.

- **Right:** counts, distinct counts, averages, medians, the lowest and highest
  value, `round`, `abs`, `case`, ratios, a filter on past days, a role join, `group`
  and `unique` pipelines, `of_all` of another field, tags behind a bridge, a pair
  written twice, and a product in no collection. Each was also read as a column
  with a `where` on a product's own field and on past days.
- **Right as a share:** `percent_of_total`. Each part is its number over the number
  of everything the query reads.
- **Wrong, and refused:** the six cases in F3, and a `unique()` that each field
  alone lists from orders and both together from order lines.

- **Time:** on the sample shop, net sales by country and customer over one month
  took 484 ms and the table's own query by country 328 ms, compiling included. Each
  was measured once on a test server.

## Upgrade note

No existing page reads differently. A table without `breakdown` has no caret, no
extra query and no extra address key.

## Delivery

1. **The proof and the query.** The pinned-anfra test for pairs, `part_kind`, the
   key and its refusals, the part query, `opens` in the plan, and security tests
   for a masked row, a masked part, a row rule, a withheld metric, the audit row
   and a cut read.
2. **The screen,** with its address keys, states and sentences.
3. **The exports:** Markdown, `get_page`, CSV, PDF and PowerPoint.

Each slice gets a security review. The screen ends with shots through the real api
at 1280 and 375 in both themes.
