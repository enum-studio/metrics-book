# Page scripts and custom blocks

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you write a `draw` script or a `custom` block, add a page `header`, or link to an entity page.

Add `draw: step_chart` to a block (`mb blocks list --json` names which) to draw its shared data with
`blocks/step_chart.js`. A drawn `table` keeps its download, its (?) and the large view. Where its
script listens with `mb.onData(draw)`, the table also keeps its switches, search, notes
and Total row around the drawing, and a sort control with `sortable: true`; the script draws only
the rows: it reads the reader's choices in `Anfra.block.chosen`, makes one from a click with
`mb.choose(name, value)`, and draws each new answer in place (`mb help reports`). Its rows
arrive in the order the table shows them. A script that never calls `mb.onData` stands alone, as
before: it sorts, counts and totals its own rows, gets them in no set order, and
`mb.choose` refuses it. Write new scripts to listen, and give a table with several `rows`,
`segments`, `search` or a `breakdown` one that does, or nobody can use them.
`mb.fit()` gives the drawing the height of what it drew; without it (or `height`, on a
`custom` block) the frame is 320 px and a short drawing leaves empty space below it. It fits from 24 to
2,000 px, so give the drawing no `min-height: 100vh`, which would only measure the frame. Each column says what it is:
`heading`, `full_name`, and for a metric `format`, `unit`, `rollup`,
`direction` and `adds_up` (true for a count or amount whose groups add up,
false for a rate, share or average, so a script never guesses from a name).
`mb.format(value, name)` writes a number in full and
`mb.meaning(name)` gives a name's governed sentence. In every drawn block, whatever
its kind, `await mb.metric(name)` answers what the semantic layer already says of a metric,
in the words a table column reads (`name`, `short_name`, `text`, `format`, `unit`,
`rollup`, `direction`, `adds_up`), for the metrics the block names: its own metrics in a
tile, trend, pivot, map, notice, table, equation or metric card, and in a `custom` block
the ones its `metrics: [sales.net_sales, ...]` list (at most 30). A block that names none
is told of none, and `mb.metric` answers `undefined`. Each name must be a metric of a dataset the block lists in `datasets` (`mb check` refuses another). It asks for nothing: the page
read described them, for the reader looking. Ask by `dataset.metric`, or by `metric` alone when
only one of the block's metrics has that name; a name two datasets share is an error that
says to use `dataset.metric`. A metric of the block that the reader
may not see answers `undefined`, as does a name the block does not hold. `name`, `short_name` and `text` are text: write them with
`textContent`. `await mb.change(name, value, base)` writes a change as the table does
(`{change, text, arrow, tone, flat}`: a share of the comparison, points for a rate,
`"better"`, `"worse"` or `"neither"` by the metric's direction). Never write a metric's
format, unit or direction into a page or a script: name the metric. `mb.change` is one message to the page per call, for a handful of figures: never call it for each row of a table or each point of a series: a drawn table gives each row's change ready, as `data.changes[row][metric column]` with the same fields, and `data.roles` names the column that plays each role (`own`, `low`, `high`, `healthy_low`, `healthy_high`, `group`, `count`, `small`, `small_reason`, `metric`), so a drawing reads a row by role and never judges a cell itself; `data.masked` names the columns whose values came masked, and a masked column of a query answer says `masked: true`.
`mb.metricName(element, name)` makes an element the metric's name. Pointing at it, or the
keyboard's focus, shows its governed name and first sentence, and nothing else. A press, a
tap or Enter opens the page's card: the same words, "Open the metric page" where the project
serves it, and the focus moved into it; Escape or a press outside closes it and gives the
focus back to the name. The card opens only on the reader's own press in that drawing, one
press for one thing: a script's own events open nothing. Call it for every name the
drawing shows, once per element, on an element with no role of its own (a `span` inside a
`th`, `td` or `li`, not the cell): on a `th`, `td` or any element with a role it throws a `TypeError`, so wrap a call you are unsure of in `try`/`catch` or the whole drawing stops. It answers true for a metric of the block and false for any other name or one that is not clear. `await
mb.rows(name, groups, days)` opens the rows behind a number on the reader's press
(`groups`: up to three `{field, value}`, a field up to 256 and a value up to 300
characters; `days`: `{from, to}` as dates, for a number that is not the page's period, such
as one point of a series or a comparison). The host opens rows only for a number it can
name exactly, and answers false for any other: a figure the block limits with its own
`where`, a drawing with `period: false` that gives no `days`, and a page that cannot (an
export, a preview).

A `draw` script never reads the clock: `filters.range` holds the number's days,
`filters.whole` the complete ones where those are fewer, `filters.comparison` the days
before, and `filters.days.today` the project's date. `filters.soFar` is true where no
day is complete yet, so the script can say that. `filters.steppedBack` is there where a
period to date covers the one before it, and holds the sentence that says so: "January
has no complete day yet, so this is December." Then `filters.period` is still
`month_to_date`, so a script that writes "This month" goes by `filters.range`.

`mb.tip(content, at)` shows a hover box over the whole page, so a drawing lower than the box
does not cut it (from contract 1.9). `content` is `{title, rows: [{name, value, color}]}` and
`at` is `{x, y, touch}`, the spot in the drawing's own pixels, as `event.clientX` and
`clientY` give it; `mb.tip(null)` closes it:

```js
mark.addEventListener("pointermove", (event) => {
  mb.tip(
    { title: "Monday", rows: [{ name: "Orders", value: mb.format(12, "number_of_orders"), color: "--mb-accent" }] },
    { x: event.clientX, y: event.clientY, touch: event.pointerType === "touch" },
  );
});
mark.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") mb.tip(null); });
```

The page draws the box in its own look and places it, whole in the window. Everything is
plain text on one line: a title of at most 120 characters, at most 10 rows, a name of at
most 120 and a value of at most 60. Every row needs a name a reader can see. A tag, an
invisible character and an address that starts with `www.` or a scheme such as `https://` are
refused; an address without one, such as `example.com`, is not caught, so leave it out
yourself. A `color` is a token of the look (`--mb-...`), `#rrggbb` or `rgb(r, g, b)`. Write
values with `mb.format`, and shorten a long name yourself. It shows only while the reader's
pointer or focus is in the drawing, and closes when they leave, scroll or press Escape. Once
the mouse moves on the page outside the drawing, or the page is pressed, none shows until the
pointer is back over the drawing, or the reader presses in it or presses Tab. After Escape
none shows for a second. A tap on the box closes it. The answer is a promise: true when it
shows, false where it may not (nobody is in the drawing, an export, a print, Present, a
preview), and an error that says what to change in `content`. Nothing
needs to wait for it. Call it as often as the pointer moves: one message a frame is sent. For the
keyboard, call it when a mark takes the focus. A screen reader does not hear the box, so give
each mark an `aria-label` with the same words. Take your own box out when you use it, or both
show; a box a script draws in its own frame works as before.

In a drawn `table`, mark the element that draws a row with its key, `line.dataset.mbKey = String(row[data.key])`, and
the table's own row menu opens there (from contract 1.10; `page-tables.md`), on a `tr`, a `div` or an SVG `g`. Give it
`tabIndex = 0` when nothing in it takes the focus. Draw no menu of your own: the page writes every item. A key must
name one row: one that is none of the table's, or that two rows share, opens nothing. `mb.contract` is a version:
split it at the dot and compare the parts as numbers, as 1.10 comes after 1.9. Or ask for the call itself:
`typeof mb.tip === "function"`.

`mb blocks list --json` states the contract under `drawing`. Use `custom: {script: step_chart, datasets: [sales]}`
for SDK queries on named datasets. Scripts run in the report frame without
credentials. `Anfra.block` carries data, filters, the parameter and width;
`Anfra.theme` carries the scheme and CSS tokens.
From contract 1.8, a drawn table with `{from: <app>.<part>, column: <name>}` columns gets them in its
data beside the metrics, for the first 200 rows it was given. Such a column has
`name` `<app>.<part>.<column>`, `kind` `"live"`, `live` (the app's label),
`heading`, `full_name`, `type` and, where declared, `unit`; a row holds its value
under that `name`, null where the app has none, where it left the row or the column out
and where the row has no key: the data does not tell these apart. Draw the numbers first and listen
with `mb.onData(draw)`: the values arrive with a later answer, and a row holds no
such key until then, nor while the app isn't answering. Say on the drawing that
they are live and from that app. Under the drawing the page itself writes the app's
name, when it answered and Refresh, or that it isn't answering; the data holds no such
state. A value is the app's data: write it with
`textContent`. The script asks the app for nothing and gets no token, and a file
or a picture holds the drawing without these values.
`mb.action(name, body)`
crosses the host bridge for actions declared on that page, and `mb.actions`
names the ones the person may run. `mb.records(type, keys)` reads the current
records of a type on an entity that the block lists under `records:`, for up to
200 keys, as the person looking. `mb.recordList(type, {where, metric, from, to,
key, pageSize, cursor})` lists a listed type's records by filter, a page at a
time, most recently updated first; read on with `next_cursor` until it is null. `mb.valueName(value, "orders.channel")` gives
the name pages show for a stored value; query and filter by the stored one.
`mb.valueOrder("orders.channel")` is the field's `value_order`, and
`mb.valueTone(value, "orders.channel")` says `bad`, `watch` or `fine` where
`value_tones` does: read both there, and never write the values in the script. Every
block with numbers or rows shows a Download icon, drawn or not. Its menu
offers Download CSV, and Download image where `exports` holds `png`, and a page
or project that sets `exports` itself lists `png` too. `csv: false` on the block
or its page takes out Download CSV alone, as does a block without numbers such
as a drawing that never calls `mb.csv`: the icon goes only where there is no
picture either. Text, a block that drew nothing and every block in Present have
no icon. Tiles that several blocks share in one dashboard row have no picture.
In a `custom` block, and in a drawn pivot with several metrics,
`mb.csv(rows)` gives the block that icon: an array of rows, the first the
headings, up to a million cells and 50 million characters. For a `trend`,
`Anfra.block.data[i].annotations` holds that trend's notes: id, date (the first
day), to (the last, or null for one day), text and narrow, and not who wrote it.
Its `comparison` says what the trend compared with, `start`, `end` and `name`,
or null. Name the comparison from it, not from `filters.compare`: a trend by
month compares with a year earlier whatever the page compares. To draw the
period's totals, draw `kpi_tiles`: their `value` and `comparison` follow the page.
Work a change out from `whole ?? value`: `whole` is there while `value` holds today,
which is not over, and covers the days `comparison` is of. A statement's data has
`whole` beside `current`, and a map's a third answer after the comparison. A
trend's last point can hold today while its comparison stops a day earlier: show
no change for a step with a day after `filters.through`. Beside a plan all lines of a
trend end on the last complete day: `Anfra.block.data[i].range` holds the days, so name
the last step by them ("December to 26 Dec").
A record from `mb.records` or `mb.recordList` names its writer in `author_name`,
which is null where there is no name to give and is never an address; draw it
with `textContent`.
Keep only used, regular JavaScript files under `blocks/`, each at most 256 KiB.
External scripts need SRI. External module imports are refused; use pinned
script elements instead. Run `mb blocks list --json` for the exact inputs.
A block's `title` and `about:` belong to the page, not to the drawing. The frame
draws the title as a heading above the block, so a script draws none. A script
may read `Anfra.block.inputs.title` and is never handed `about`.
A `custom` block is 320 px high unless it sets `height` (160 to 2000). On a
screen 1024 px wide or more, a drawing beside a taller block in the same row
grows to the row's height, with `height` as its least; a PDF and a print keep
`height`. For a report that prints on one A4 page, draw it as one `custom`
block with `height: 1008` and set `exports: [pdf]` on the page: one format
shows as a `Download PDF` button instead of the Export menu.
For an app with a list, a search and profiles of its own, set `layout: fill` on
the page: its one `custom` block fills the window beside the menu, under one slim
bar with the title, tabs, filters and buttons. The page does not scroll, so the
script sets `html, body {height: 100%}` and scrolls inside, with no border around
the whole. `height` then counts only in a PDF, a PowerPoint, a preview, Present
and a person's space. `mb check` refuses anything beside that block
(`pages.fill_layout`).
Say who or what an entity page shows in `header:`, not in a table with one row:
`header: {status: orders.status, facts: [orders.channel, {metric: net_sales,
label: Net sales}]}`. The entity's name is the title; the status is a chip and the
facts, at most six, stand on one line under it. Write it on the page, not on its
tabs, which show it too. A dimension must be one the dataset can answer for that
entity (`pages.header`). `image: stores.photo` in it puts a small picture beside the
name: a dimension of the same dataset that holds one as `data:image/webp;base64,...`,
from a model with one row per entity. Without one the name's initials stand there.
Give a `custom` block `link: stores/[store]` to let it open that entity page:
from a click, `mb.open(key)` opens the page for the key at its own
address with the page's filters. The block names only the key. To open
more than one kind of page, list the others in `links:` and call
`mb.open(key, "people/[member]")` with the page written exactly as
declared; any other page is refused. `mb check` refuses a link or a link in
`links` that is not an entity page of the project (`pages.unknown_page`).
Every query of a `custom` block is narrowed to the page's period and comparison.
When the script sets its own days, such as the next 30, write `period: false` on
the block, or rows outside the period are missing without a word. The page's
other filters still apply. Have the drawing say which days it covers.
Draw many `custom` blocks with one script instead of a copy per page: give each
block `settings: {rows: dim_stores.region, metric: number_of_orders, floor: 30}`
and read them in the script as `Anfra.block.inputs.settings`. A value is text, a
number, true, false or a short list of them. `mb check` refuses a name such as
`dim_stores.regoin` that a model or dataset does not have
(`blocks.unknown_field`); it cannot check a bare name. Write no secret there:
everyone who may see the block can read them.
