# Page tiles

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a `kpi_tiles` block, a tile's `link`, a figure limited with `where`, a live value of an app, or a value's name, order, tone or meaning.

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
name per value of a text or true/false field without a policy tag. Where people call a value
something else, give the words with the name, `meta_ads: {name: Meta Ads, also_called: [Facebook]}`:
search finds it by them, and no screen draws them. Give words that mean the
same, not a part of it, and as the name the one a screen already writes. `get_page` shows names and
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
`get_dataset` gives it for a field named in `fields`. `title` names the
block in a small heading above its tiles: a few words, at most 32 characters, on
one line; what the tiles mean goes in `hint`. The tile picks the form: shares of one bar for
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

A table's `columns` and a `kpi_tiles` block's `metrics` may end with
`{from: <app>.<part>, column: <name>}`: a value an app's own server answers live
(`provides` in `apps/<app>.yml`, `mb help mixing`). A table's part is answered by
its `rows`. In a tile, a part with `by` stands on the entity page of that
dimension and a part without `by` on any page. The block keeps a metric of its
own. No sort, total, comparison or file holds a live value. A table with a list
of `rows`, drawn tiles, a chart and a header take none yet.
