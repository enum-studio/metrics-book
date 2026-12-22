# Page maps, pivots, waterfalls and statements

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a `map`, `pivot`, `waterfall` or `profit_and_loss` block.

A `map` block places one point per value of `points` (a dimension such as
`stores.location_id`) at its `latitude` and `longitude`, two dimensions of the
same model, with an optional `label` and `category` from that model too. Its
`metrics` (1 to 6) are a picker; the chosen one sizes and colours the points
under the page filters, and `category` adds a choice that colours them by that
dimension. `views: [points, heatmap, clusters]` adds a view picker,
`compare: true` draws the comparison period beside the current one, and `link`
opens an entity page as on a table. Set `dataset` when several datasets hold
the points; `mb check` refuses a map no one dataset answers
(`pages.map_dataset`). The query leaves out points without a latitude or longitude, and the public
demo shows at most 2,000 points. Without `places` the basemap is Natural Earth's countries at 1:50m,
with no street-level detail. `places` gives streets: 1 to 30 entries such as
`{name: Lisbon, bounds: {west: -9.25, south: 38.68, east: -9.08, north: 38.80}}`, each side 0.01 to 5
degrees (`pages.map_places`). The map opens on the first, or on every point
with `opens: everywhere`. `layout: fill` on a page whose one block is a map with
`places` gives it the whole window; its list has the search, filters and CSV, so no table is needed. The `map_tiles` job fetches the tiles from
OpenStreetMap data after the deploy and the stack serves them, so a page loads nothing from another site.
Every signed-in reader can read the bounds and district names of all listed places, so list no secret location.
`image` names a dimension of the map's dataset holding a small photo of each point as text, such as
`data:image/webp;base64,...`, for the list beside a map with `places`; keep it in a model of its own. Markdown and
`get_page` give the map's top 50 points by its first metric as a table, with a link to the CSV of
every point read when the page allows CSV.

A map with `places` can show what each point is made of. `mix: {by: products.category, label: Buys more of}`
adds a choice beside the metrics: the first metric split by that dimension of the map's dataset. Each point takes
the colour and icon of the value whose share there is furthest above its share of all points together, and an open
point shows every value's difference in points, so a small city and a large one compare alike. A shop sees which
city buys more shoes than the others, whatever its size. The first metric adds up (`rollup:sum`), or `mb check`
refuses with `pages.map_mix`. A point where no value stands `at_least: 5` points above (3 by default) reads Close
to average. It is one more query, read after the map has opened, up to 10,000 rows, 2,000 in the public demo. The
map without stored streets leaves it out, and so do the page's PDF, PowerPoint, Markdown and `get_page`; a block's
own Download image and CSV show it as the reader has it. Without a `category`, two to four choices are buttons on
the map, a menu on a phone, and a larger amount has a larger dot.

Add `count: {metric: number_of_orders, label: orders, at_least: 30}` beside a mix, a rate or an average on a map with
`places`, so a point with few orders does not look like a finding. The metric is one of the map's own
(`pages.map_count`). Its count shows beside every point, so it is a
filter and no choice, unless it is the first metric; one below `at_least` is grey, last in the list and reads
Too few to compare. Amounts always show.

A `map` may lay a heat of other places under its points: customers as heat and
stores as points, say. `heat:` names its own `points`, `latitude`, `longitude`,
an optional `label` and one `metric`, all from one dataset, which may differ from
the points'. Set `dataset` when several hold them; `metric` is a name of that
dataset or `dataset.metric`:

```yaml
- map:
    points: stores.location_id
    latitude: stores.latitude
    longitude: stores.longitude
    metrics: [number_of_store_visits]
    heat:
      points: customers.customer_id
      latitude: customers.home_latitude
      longitude: customers.home_longitude
      metric: number_of_customers
```

The heat follows the page's filters and its period where the metric has a date,
never the comparison; it weighs each place by the metric against the heaviest,
with no floor on small groups, and a place without a value adds no heat. Points stay on top and clickable, with their own
metric picker, `category`, `label` and `link`, and a legend under the map, or
in the street map's bar, names the heat's metric and turns it off. Without
`views` there is no view picker; with `views` it switches the points alone,
between points and clusters, over the same heat. It caps like the points, by itself (5,000 places, 2,000 in the public
demo), keeping the heaviest, and is one more query in `mb pages plan`. A reader
who may not open its dataset gets the map without it; one who sees its
latitude, longitude or metric masked gets the points and a note. `mb check`
refuses fields no one dataset holds or a metric it cannot answer
(`pages.map_heat_dataset`), and `heat` with `views: [heatmap]` or `draw`
(`pages.map_heat_views`). Markdown and `get_page` add its top places as a
second table.

A `pivot` block shows one metric by two dimensions: `rows: dim_ecommerce_high_level__countries.shipping_country_code`,
`columns: dim_products_base__products.product_category` (both `model.field`, never the same) and
`metrics:` (1 to 6; the first shows, the rest are a picker). One dataset must
hold both dimensions and every metric; set `dataset:` when several do, or
`mb check` refuses with `pages.pivot_dataset` and names them. `heat` (default
true) colours numbers, `totals: true` adds row, column and grand totals, each
its own query. It shows 30 columns and 200 rows, sorted by label when every row was read; past 200 rows the browser reads the first 200 in the warehouse's row order, says so, and counts columns in full only with `totals: true`. The CSV has every cell up to the first 50,000. A pivot sorts by its dimensions, so one whose rows or columns carry a tag masked for the reader never renders for them: the browser shows the refusal and the export leaves the block out.
A `waterfall` block follows a balance through a period. For example:

```yaml
- waterfall:
    count: closing_stock
    label: Units in stock
    steps:
      - units_received
      - {metric: units_sold, sign: -1, label: Sold}
      - label: Other shipments
        sign: -1
        sum: [{metric: units_shipped, where: {channel: wholesale}}, units_donated]
    rest: Other
```

The opening is the count on the preceding day. Set `start` to use a balance
on the first day instead. Both balances need dated metrics without `rollup:sum`.
List one to eight signed steps. Each uses a dated metric or a sum of two to four
terms. A sum or filtered step needs a label. `better` takes `up`, `down` or
`neither`. Set `compare: false` to omit comparison, or `completed_days: true`
to exclude unfinished days from both periods. `empty_start: zero` treats an
observed empty opening as zero. The chart opens zoomed. Set `scale: zero`
to show the full balances. The table and chart use the page's filters.

A `profit_and_loss` block is a statement: `lines:` lists metrics top to bottom, each a name or
`{metric, label, sign, total, base, lines}`. `sign: -1` takes a line off, such as a cost, and it
shows as a negative amount so every column adds down. `total: true` marks a subtotal of the lines
above it since the last total; the last top-level total is the bottom line. `lines:` nests lines under
a group, three deep and 40 lines in all; a group with only a `label` shows its lines' sum. `base: true`
on one line, such as net sales, adds a share column. It shows a column per month (`grain: week` for
weeks), the period's total and, unless `compare: false`, each line's change on the comparison period,
coloured by whether it helps the bottom line. Where `metric_tree.yml` defines a total or a group as a
sum, `mb check` proves the lines add up to it and refuses with `pages.statement_does_not_add_up`,
naming the tree's terms. Totals show bold over a rule, the bottom line alone on a light tint; colour means only better or worse. `{metric, label, ratio: true}`
at the top level shows a governed rate, such as `gross_margin_rate`, in its own format with its
change in points; it adds to nothing and is never a total or the base. `{section: Marketing}` at the
top level opens a part with a bold heading (`section: ""` for a plain gap). Totals merge with
the page's other numbers of their dataset; the columns are one query per dataset. `get_page` gives
the statement as one table. `amounts: short` writes the amounts in millions with two decimals and in
thousands with one (`AED 13.58M`, `AED 56.7K`; English K, M and B, another language its own short form
or whole units), and anything below a thousand whole; the exact amount stays the cell's title. The CSV
and `get_page` keep exact amounts.
