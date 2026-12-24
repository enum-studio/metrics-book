# Page tiles and tables

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a `kpi_tiles` block, a tile's `link`, a table, a row split, an opened row or a figure limited with `where`.

A `kpi_tiles` block with `breakdown: country` unfolds every tile into its
number per country, behind one Show breakdowns button for the section. Nothing
is read until it is pressed, so it costs the page no query: prefer it to a page
of breakdown tables. The name is a breakdown each metric offers in
`semantic/metric_values.yml`, where its field is named once; `mb check` refuses
one the metric does not offer (`pages.breakdown_not_offered`). A metric entry
may name its own: `{metric: number_of_orders, breakdown: category}`, or `none`
to stay as it is. Set the
order and colours of a field's values once, for every page, in the same file:
`value_order: {dim_products.category: [shoes, bags]}`, never over a field with a
policy tag (`policy_tags.value_order_tagged`). It orders a tile's breakdown, a
pivot's rows and columns, a table sorted by that field in its first column, and
the categories of a map, which take their colours in that order too. Where the
values are states, say which are bad: `value_tones: {dim_orders.payment_state:
{overdue: bad, due: watch, paid: fine}}`. A tile, a table, a pivot and a map then
draw the same red, amber or green mark beside the value's name, in colours a
colour-blind reader tells apart, and the tone wins over the colour of the value's
place. It is for states only (late, at risk, none left), never for things such as
markets or plans, so a colour keeps meaning something, and never over a field
with a policy tag (`policy_tags.value_tones_tagged`). A `draw` script uses
`var(--mb-tone-bad)`, `-watch` and `-fine`. A stored code reads as a name
everywhere a person sees it, `gift_card` as Gift Card and true or false as Yes
or No; a query, a filter, an
address and a CSV keep the stored value. Name a value yourself in the same file:
`value_names: {dim_products.category: {gift_card: Gifts & Cards, tv: TV}}`, one
name per value of a text or true/false field without a policy tag. `get_page` shows names and
ends with "Stored values", the codes to filter by.
A value's meaning is written once, where the value is made: on the dbt column,
`meta: {value_descriptions: {shipped: "Every line has left the warehouse."}}`,
one or two sentences of at most 300 characters per stored value (the stored
value, not its name). A semantic dimension that passes the column through, as a
rename or under `lower`, `upper`, `trim`, `cast` or `coalesce`, reads the same
text. One that is worked out declares its own under `value_descriptions` in
`semantic/metric_values.yml`, as `model.field: {value: text}`; `mb check` refuses
both for one field (`value_descriptions.two_sources`), keys that read the same under `lower`, `upper` or
`trim` (`value_descriptions.key_collision`), a hidden or non-text
dimension (`value_descriptions.hidden`, `value_descriptions.not_text`), a key YAML reads
as a boolean such as `yes` (`value_descriptions.unquoted_key`: quote it), text that is empty, too
long or not text (`value_descriptions.text`, `value_descriptions.shape`), and any
over a field with a policy tag (`policy_tags.value_descriptions_tagged`). A reader
sees it beside the value's name on hover and keyboard focus, and on a tap where the value is not itself a link or a filter choice, in pivot headings, table rows,
tile breakdowns and filter lists; `get_page` lists it under "What values mean" and
`get_dataset` gives it for a field named in `fields`. `title` puts a small
heading above the block's tiles: a few words, at most 32 characters, on one
line; what the tiles mean goes in `hint`. The tile picks the form: shares of one bar for
counts and amounts that add up, a meter for rates, dots for the rest.
`get_page` gives each breakdown as a table.
To show one value of a field, limit the figure, never add a metric for it:
`{metric: number_of_orders, where: {channel: web}, label: Web orders}` as a
`kpi_tiles` metric, a `trend` metric or a `table` column. `where` takes one to
three breakdowns the metric offers in `semantic/metric_values.yml` (all must
hold), each with one value or a list of up to 20 (any of them): true or false,
text or a number, as the field is, never a date. `label` is required with it,
1 to 60 characters, and may rename a tile or trend line without it. To shorten
a metric's name everywhere, do not repeat `label` on each page: add one
`**Short name:** Visits` line to the metric's description, above `**Also
called:**`. Tiles, chart labels, table headings and exports then show it, with the
full name on hover; a page's own `label` still wins. The filter
covers the figure's comparison, sparkline, breakdown, Total row, CSV and
exports, shows in words on the page and in `get_page`, and costs no query beside
the whole metric, except for an unfolded breakdown. A table's `sort` names such a column by its label. `mb check`
refuses a name the metric does not offer (`pages.breakdown_not_offered`), a
value that does not fit the field (`pages.where_value`), a tile broken down by
the field it is limited by (`pages.where_is_breakdown`), a missing label or one
that reads as another figure (`pages.figure_label`) and a table column written
twice (`pages.figure_repeated`). A reader who sees the field masked, or whose
dataset has a row rule, gets the page without the figure. A browser tab opened
before the upgrade does not know `where` and can show the whole metric's number
in a limited table column: upgrade first, and add `where` in a later deploy,
once open tabs were reloaded.
A tile's number can open the page that lists what it counts: `link:
retention/at-risk` on a `kpi_tiles` metric entry, beside `where` and `label`. A
press on the number opens that page with the same group as the number, and the
metric's name still opens its definition. A tile with a `breakdown` keeps its
link, folded and unfolded; its parts open nothing. The page gets every filter it lists:
the tile's `where` values (only those the reader's own filter on that field
keeps), this page's value for a filter on a field this page filters too, the
period and comparison, and every other filter cleared, so no default narrows
it. While the reader has set a filter the opened page does not have, the number
is no link, so list the tile's page filters on the opened page too. On an entity
page the key goes to the opened page's filter on the parameter's dimension. `mb check` matches each `where` to the opened page's
filter by field, not by name, and refuses a link that cannot keep to the group:
the tile's own page (`pages.link_self`), with `draw` (`pages.link_draw`), a
dated metric into a page with no period filter (`pages.link_period_missing`), tiles with `period:
false` into a page with no block that has `period: false`
(`pages.link_period_differs`), a `where` field or an
entity parameter the page has no filter on (`pages.link_filter_missing`) or two
filters on (`pages.link_field_repeated`), a list into a filter marked `needed:
one` (`pages.link_needed_one`), and a needed filter nothing gives a value
(`pages.link_needed_open`). The link is a page of the project
(`pages.unknown_page`), not one of the app's own (`pages.reserved_path`), with no
entity parameter (`pages.link_parameter`). A link without `where` is allowed;
only the `where` fields are promised to match. A reader who may not open the
page gets the tile without the link, and print, PDF, preview and Present show
the number alone.
A `table` reads its rows from one main dataset. Set `dataset: sales` when
several datasets hold them. `label: orders.order_number` shows a display dimension
of the rows' model in the first column while the stable key still links the
row. Rows link to an entity page when their dimension is named like its parameter.
When the key has another name, declare it in `semantic/metric_values.yml`:
`entity_keys: {fct_late_orders.customer_id: customer}` lets a table by
`fct_late_orders.customer_id`, or a map with those points, take `link:
customers/[customer]`. Never rename a column for a link, and never give two
dimensions the parameter's name. The dimension shows its dbt column as it is
stored (`entity_keys.worked_out`), the column has a dbt `relationships` test to
the page's column with severity error and no `where`, `limit` or `error_if`
(`entity_keys.untested`), and it carries no policy tag
(`policy_tags.entity_key_tagged`). It gives nobody access: the page decides who
may open it. A row that names something it is not itself, such as a contract and its
customer, opens that from a column: `{dimension: dim_customers.customer_name, link:
customers/[customer], key: dim_customers.customer}`. The column shows the name and
opens the page by `key`; leave `key` out when the column is the key. The key follows
the same rules as a row's, a row's own `link` can stand beside it, a masked or
missing key opens nothing, and a drawn table (`draw`) takes none
(`pages.link_draw`).
A dimension column is headed with the `label:` its model field has in the
semantic model (a column's own `label:` on the page comes first), else with the
field's name in words; the same words head it in `get_page`. The CSV keeps
names. `sort: net_sales` with `direction: asc` or `desc` sets the order the
table opens in; leave `direction` out and a metric sorts highest first, a
dimension A to Z. A text or date metric, such as a status or latest order date,
shows as text. A table or pivot column that reaches 10,000 shows its amounts
and counts short, `9.03M`, with the full one on hover, in View large and in every
file: never add a metric in thousands or millions for it. A rate, a duration, an
average and a metric without `unit:` and `rollup:` tags stand in full. Each table keeps its own search, sort and page in the address,
so two tables with the same rows never share them. Metric columns may come
from several datasets: the main one (`dataset`, else the first in column order
that answers a metric and holds the rows, label, dimension columns and segments)
decides the rows, and each other dataset is one more query joined on the row
key, with an empty cell where nothing matches. `totals: true` adds a Total row:
each metric over every row the page's filters select, by its own query, one
per dataset, never a sum of the rows. `totals: rows` adds a Total of the rows
the table shows instead, headed `Total of N rows`: each dataset's query is
narrowed to those rows' keys, so a rate over the rows stays right. It covers at
most 1,000 rows; past that, or when the row key is masked, empty or a date, the
table says why it has no total. A `percent_of_total` metric reads 100% there. Search changes neither. `mb check` refuses a dataset that lacks
the rows, a filter the page shows or the entity parameter
(`pages.table_dataset`, naming the metric, dataset and field), `totals` with
`segments` (`pages.table_totals`), a label outside the rows' model
(`pages.unknown_dimension`) and a sort naming no column (`pages.table_sort`).
A reader who may not open one of the other datasets gets the table without its
columns and without a word about them, so one table serves both.

A column of a table with `draw` may say what it is to the script with `role`:
`metric` (the row's governed metric name), `own`, `low` and `high` (the range
the row is compared with), `healthy_low` and `healthy_high` (limits its metric
calls healthy), `group` and `count` (who it is compared with, and how many), and `small`
(true where the row rests on too few data points to be compared: the data
decides the limit, never the script), and `small_reason` (why, in a few words,
as the data words it).
One column per role, ends in pairs, and only on a drawn table
(`pages.column_role_repeated`, `pages.column_role_pair`,
`pages.column_role_needs_draw`). The script reads `data.roles[role]`, never a
name it guesses.

A drawn table (with `draw` and `dataset`) may list `metrics: [dataset.metric]`,
at most 30, of any dataset, for rows that are figures: its script is told of
them as a `custom` block is, by name and meaning only, so no join is made
(`pages.table_metrics_need_draw`, `pages.table_metrics_need_dataset`). A reader
who may not open a listed metric's dataset is not told of it: the drawing shows
the plain text.
A drawn table's script text and its `metrics` list go to every reader of the
block, so name no metric there that only some readers may see; write no secret in
either, as for a `custom` block's `settings`.

A drawn table shows no Sort by control and no row count: its rows come in the
order of `sort` and `direction`, and the Total row's headings sort nothing.
`sortable: true` puts one Sort by control above the drawing of a script that
listens, for a long list a reader reorders; `sortable: false` also refuses a sort
the script asks for with `mb.choose`. A search says how many rows match. A metric with no total reads `–` in
that row.

`screen: collapsed` keeps a table out of the way on screen: it sits behind a
View table button, closed until pressed, for numbers a reader may want to check
but a page does not need to show. Print, the PDF, PowerPoint, Present and the
PNG show the table in full, and `get_page` and Markdown list it in full as
before. The table's large view is always open. A table that is not collapsed
(`screen: open`, the default) shows as it always did.

Build one table, not one page per group: `rows` also takes a list of 2 to 6, each
a dimension name or `{dimension: orders.country, button: Country, label:
orders.country_name, link: "countries/[country]"}`. The table opens on the first
and the reader switches with buttons; only the chosen one is read. Its columns
are metrics only, with no `segments` or `actions` (`pages.table_splits`). Pass a
choice as `--filter table.orders.country.by=orders.campaign`, which names the
table by its first split, also on `mb pages plan` and in `get_page`'s `filters`.
Another table opening on the same split is `table.orders.country.2.by`. A split
the table does not offer gets `pages.split_not_offered` with the ones that work.
`change: percent` or `change: number` on a metric column, also with one `rows`,
adds its change on the comparison period, and `sort: net_sales.change` opens on
the biggest one: the largest group always leads on size alone. `change_min: 1000`
with `percent` shows no percent for a group whose comparison is below it. A rate
moves in points. A group with nothing left this period keeps its row.

`filter: market` on a table narrows the whole page from a row: a press on a row's
name sets the page filter `market` to the row's value (the stored value, not its
label), and a second press takes it off. It is the filter bar's own value, so the
chip shows it, every block reads it, a link carries it and Back undoes it. The
page must list the filter (`pages.click_filter_unknown`) and `rows` must be its
dimension (`pages.click_filter_dimension`). With a list of `rows`, write it in
the entry it belongs to. It does not go beside `link`, which opens a page
instead (`pages.click_filter_with_link`). A press only narrows to a row the
reader already sees; a row with no value or a masked one has no button, so a
hash or a withheld value never reaches the address or another page's filter, and
the rows behind its numbers still open. A drawn table (`draw`) does not offer it
yet. One that listens and has `link` opens a row's page with `mb.open(key)`
(`Anfra.block.open(key)` in the SDK) on the reader's own press.

`open: {app: purchasing, name: supplier}` on a table makes a row's name a link
into an app: the entry under `opens` in `apps/purchasing.yml`, with the row's key
in its path. The entry's `entity` must be what `rows` are
(`apps.open_entity`) and its path holds `{key}` (`apps.open_key`). It does not go
beside `link`, `filter`, `draw` or a list of `rows` (`apps.open_conflict`). A
reader without the entry's permission gets plain text, and so does a masked or
empty key, a paused app and a printed, PDF or preview view.

`actions:` may list an action on an app's operation (`target: {app, operation}`) only
where that operation has an `entity` in `apps/<app>.yml` and `rows` are that entity
(`pages.app_action`). A list of `rows`, `draw`, a `custom` block and an HTML report
never offer one. The row says why where its key is masked or the app is paused.
An action on a connection with an `entity` needs a table whose key is the primary key
of the entity's model, since a press sends the row's key: `rows` is one dimension of that
model, and the primary key where a link by another name or a breakdown reads the table by
`rows`, or `rows` is written without its model. A model with no primary key needs `rows`
that are the `entity` (`pages.app_action`). A masked key draws no button. A record action
with an `entity` is held to the same key by a warning (`pages.record_key`).

`fill: {approve_order: {comment: owner}}` starts an action's fields from the pressed
row: by action, then field, a column as `columns` names it, never matched by name. It is
for an action on an app's operation or with a handler, one a row offers. The person may
change each, the panel then says `100 to 120` under the field, and the api takes what is
posted. A masked or empty value leaves the field empty. Only a plain metric or dimension
column fills, never a bool field, and a number field takes a numeric one
(`pages.app_action`). A tagged column needs every tag under the operation's `unmask` in
the app's file, and a handler's action takes none, or `mb check` refuses it: list that
column under the action's `from_row`. A filled value is kept with the send and in backups.

`breakdown: orders.city` lets a reader open a row and see its values of a finer
dimension under it, with the same columns. In a list of `rows` it goes in the
entry it belongs to. The row keeps its own number, and each part is the metric
narrowed to the row and that value. The parts are read when a reader opens
the first row, outside the page's limit of 40. An open row shows 50 parts and how
many more there are. An export and `get_page` show the rows the reader has open
and say how many are closed. Open one by its key with
`--filter table.0.1.open=Footwear`, where 0.1 is the second block of the first
section, or every row with `table.0.1.openall=1`; `table.0.1.closed` then closes
one again. A place with no such table gets `pages.open_not_offered`. A PDF or
PowerPoint with too many filters or open rows gets `pages.filters_too_long`.
`mb check` works out whether each row has one value of it, so the parts of a
`rollup:sum` metric add up, or several through one many-to-one join, so parts
overlap. The table says where parts overlap, where they do not add up, and which
metric it cannot check because it has no `rollup:` tag. `mb check` groups each
metric by the row and the part at once, with the column's own `where`. It refuses
one whose parts it cannot prove (`pages.table_breakdown_dataset`), more than one
such join (`pages.table_breakdown_fan_out`), the rows' own dimension
(`pages.table_breakdown_same`), a column limited by the part's own field
(`pages.where_is_breakdown`), and `segments`, `actions`, a dimension column,
a metric of another dataset than the table's, or no metric column
(`pages.table_breakdown_unsupported`).

A table with several `rows`, or with a `change`, shows each group the number its
metric has when the answer is narrowed to that group. `mb check` proves that
from the definitions and refuses what it cannot prove with
`pages.table_dataset`: the `value` is the function, token or join that stopped
the proof and the `suggestion` a form that passes. It reads these forms:
- a metric whose facts reach the row field through active joins of one column
  equal to one column, many-to-one or one-to-one, with `coalesce`, `round`,
  `abs`, `safe_divide`, `case`, arithmetic and `| where(<row filter>)` around
  its measures;
- a value under `| with_relationships(...)` that stands alone between brackets
  or commas: `coalesce(<measure> | with_relationships(...), 0)` or
  `(<measure> | with_relationships(...))`. A pipe applies to everything before
  it, so `a + b | with_relationships(...)` is refused. Each pin names one join
  of the dataset, and the facts must reach the row field on the joins the pins
  leave. Switch on a role join, never off the join towards the row field. A
  metric whose expression reads one fact on two sets of joins, such as a pinned
  value beside a plain one, is split by another model's field, never by a field
  of that fact's own model;
- a balance on one day of a calendar: `| where(dates.calendar_date ==
  (max(dates | filter(dates.is_past == true), dates.calendar_date) |
  keep_grains(dates)))`. The filter names the calendar's own columns and
  `keep_grains` its model, so every group reads the same day. Split it by a
  field outside the calendar. Its `change` compares the same day of the
  comparison period, so the metric's date in `semantic/metric_values.yml` is a
  date of that calendar (`pages.table_change`);
- a row field that is a column, or `@sql` of its own `{{ #SOURCE.<column> }}`
  columns, literals, comparisons, arithmetic, `coalesce` and
  `case when then else end`. Work anything else out in the dbt model.

The rows follow the page's period through the first metric of the main dataset.
Without one that has a date in `semantic/metric_values.yml`, the table lists rows
of every date and `mb check` warns with `pages.table_period`, naming a metric to
add. Write `period: false` on a table meant to list every date, such as a list of
how things stand now. The whole table is then read without a period, also where
its metrics have a date: rows, columns of other datasets, totals and opened rows,
on the screen, in `get_page` and in every export. Without it, a page that lists no
period still narrows a table with dated metrics to the shell's default period.
`change` compares two periods, so `mb check` refuses it there
(`pages.table_change`). Such a table says `All dates`, unless a script that does not listen draws it. One
whose rows ignore the period a page lists says so too, or `Rows from all dates`
when a column of another dataset still follows it. A page where nothing follows
the period offers no period or comparison filter.

A table's `columns` and a `kpi_tiles` block's `metrics` may end with
`{from: <app>.<part>, column: <name>}`: a value an app's own server answers live
(`provides` in `apps/<app>.yml`, `mb help mixing`). A table's part is answered by
its `rows`. In a tile, a part with `by` stands on the entity page of that
dimension and a part without `by` on any page. The block keeps a metric of its
own. No sort, total, comparison or file holds a live value. A table with a list
of `rows`, drawn tiles, a chart and a header take none yet.
