# Building reports and Data Apps

A report is one HTML file that asks the semantic layer for numbers and draws
them. Build it over the project's governed datasets, add
interactions from anfra's gallery, and let `mb fmt` and `mb check` hold it to
the project's rules.

## Where reports live

- Each report is one `.html` file under `semantic/apps/`.
- Each folder there has a `_meta.yaml` that lists its reports under `apps:`.
  Every `.html` file must be listed in the nearest `_meta.yaml` above it.
- An entry gives the report a `name` and an `order`, plus three keys of ours:
  `audience`, the roles that may open it (the Cerbos action is `view`);
  `owner`, an email address that `list_reports` and `get_report` answer only to
  a person's own browser session and `mb`; and `template`, set on a report copied from a
  template, which marks it as that template's: the template and its major
  version, like `ecommerce@1`.
- `icon` is a lowercase Lucide name, like `chart-line`; `tags` is a list of
  strings. Folders may add a `description`. Only reports may add `endorsed`,
  a boolean.
- Each report's `<head>` contains a non-empty
  `<meta name="description" content="Sales by channel.">`. A missing or blank
  description is refused as `report.no_description`.
- An optional `<meta property="og:image" content="https://example.com/report.png">`
  supplies a custom report image. Its URL must be absolute HTTPS; other URLs
  are refused as `report.invalid_og_image`.
- Reports change in git. No MCP tool, API route or screen writes or deletes one.

## A report is an anfra Data App

anfra by Holistics ([anfra](https://anfra.ai), [Holistics](https://www.holistics.io))
makes the Data Apps and their SDK. A report is a Data App: it declares
queries and filters with the SDK, and the SDK sends them to the API, which
decides each one before it reaches anfra.

- A query is written in AQL against a dataset and its metrics, such as
  `explore { measures { ... } }`. It never contains SQL, and a report never
  names a table.
- Write each query's name, dataset and AQL, and each filter's field, as plain
  literals. `mb check` reads them out of the file and runs every one through
  anfra, so a value built at run time cannot be checked.
- A period comparison is not a metric. Ask for the same metric again through
  `relative_period`, shifted back a year or a month.
- A breakdown is not a metric either. Ask for the metric with the field as a
  dimension, and filter the query when a chart shows one value of it. A page
  needs neither: its tile, trend line or table column takes `where`.
- Opening a report never grants data. Every query passes the same dataset
  check as any other query, so a viewer sees only what their roles may query.

## Query options an app sets

An app may declare a `timezone` or a `weekStartDay`, and the SDK sends them in
every query. Queries run in UTC and in the project's own week start
(`week_starts` in `brand.json`), whoever asks. Send those values, or leave the
options out, and the query runs. Any other zone or day is refused as
`invalid_input` with the field (`input.timezone`, `input.weekStartDay`), the
rule and a suggestion. Set `query.default.input.timezone` to `UTC` and
`query.default.input.weekStartDay` to the project's day in the app's
declaration. A `seeds.referenceTime` is refused too: relative dates count from
the day the query runs, in UTC. An app that shows local times converts them
after reading.

## Save, read back and open

An HTML app, a `custom` block and a `draw:` script have functions of Metrics
Book's own. `Anfra` is the SDK's name; `mb` is ours.

- `mb.action("add_note", {entity_key, fields})` runs a declared action as the
  person looking, from their click. `{record_id, fields}` edits a record and
  `{record_id, hide: true}` hides one.
- `mb.actions` names the declared actions the person looking may run. Leave out
  the button of one that is not in it.
- `await mb.records("product_note", keys)` answers `{records}`: the current
  records of a type declared in `records`, for one key or up to 200, newest
  first. Each has `id`, `key`, `fields`, `author`, `author_name`, `version` and
  `updated_at`. `author` is the account id. Show `author_name`, and "Someone"
  where it is null. It is never an address. A person chose it, so draw it with
  `textContent`, as any record text.
  A `draw:` script has no `records` of its own to declare.
- `await mb.recordList("follow_up", {where: {status: "open"}, pageSize: 50})`
  answers `{records, next_cursor}`: one page of a declared type's records by
  filter, most recently updated first, for records you cannot name by key.
  Filters: `where` (a choice field's declared option, up to 4 fields), `metric`
  with `from` and `to` (an attach type; without `metric`, across the metrics
  the person may read), `key` (one entity key), `pageSize` (1 to 200, default
  50) and `cursor`. Read on with `cursor: page.next_cursor` until it is null; a
  page can hold fewer than `pageSize` while it is set. A type attached to a
  metric period (a target, such as a budget) is not listed. The same read is
  `mb records list follow_up --where status=open --json`.
- `await mb.csv(rows)`, in a `custom` block or a drawn pivot with several
  metrics, gives the block a Download icon whose Download CSV holds the rows
  you hand over: an array of rows, the first the headings, each cell
  text, a number, true, false or null, up to a million cells and 50 million
  characters. Nothing is saved until the reader presses it.
- `mb.open(key)` opens the entity page declared in `link`, and
  `mb.open(key, "people/[member]")` one listed in `links`, from a click.

The frame does not submit forms: a `<form>` submit does nothing and no handler
runs. Save from a button's click, with `type="button"`, and show the answer
beside it. A refused save rejects with the api's own message.

A block declares them in its page file. An HTML app declares them in its entry
in `_meta.yaml`:

```yaml
apps:
  product-desk.html:
    name: Product desk
    order: 1
    audience: [viewer]
    owner: sales@example.com
    actions: [add_product_note]
    records: [product_note]
    link: "products/[product]"
```

`links:` lists up to eight more entity pages. `mb check` refuses an action the
project does not declare (`report.unknown_action`), one on an app's operation, which a
page's table offers and a report cannot (`pages.app_action`), a record type that does not
exist or holds targets (`report.unknown_record_type`) and a page that is not an entity
page (`report.unknown_page`).

- Someone who may not read the type gets an error from `mb.records` and
  `mb.recordList`: catch it.
  Someone who is not signed in reads no records, and neither does a preview.
- Record text is what people typed. Write it with `textContent`, never with
  `innerHTML`.

- Before it saves, the app shows the person a confirm dialog for every hide,
  every action that calls a connection or runs a handler, and every action with
  `confirm: true`. One dialog says it all: what the row is called, the values,
  what else goes with it, and that a delete deletes. The call waits while the app
  asks the server about it first. The person is asked a second time only where the
  row changed before they pressed. Where they may not do it on that row, the dialog
  says so and has nothing to confirm.
  The script gets an error when they cancel. Set `confirm: true` on an action
  whose mistake costs something.
- A call of an action on a connection, a handler or an app is one press, which the
  server sends once. After a call whose answer was lost, the same call again,
  before the page is reloaded, answers with the first send.
- A write to a record has no press. The same call again writes a second record
  or version, so after a lost answer look at the row before you send it again.
- An action that starts from nothing takes `mb.action(name, {fields})`.
- One save runs per click. A save or a link at load is refused. A save, and in
  an app a link, is also refused in the first five seconds after the click that
  brought the person there.
- A person's roles still decide each save, and each one is audited. Someone who
  is not signed in saves nothing, and neither does a report preview.
- Read what was saved back with `mb.records`. Numbers change only after a chain
  run loads the record; `app.refresh()` reruns the queries. Catch the error a
  refused save throws.

In a block, `Anfra.block.action`, `Anfra.block.open` and `Anfra.block.actions`
are the same and keep working.

## A drawn block keeps its name and questions

A data block on a page takes `title` and `about:`, the same whatever draws it.
The frame draws the `title` as a heading above the block, and the questions
belong to the page: a script draws neither. A script may read
`Anfra.block.inputs.title` and is never handed `about`.

## A drawn table keeps its table

A `table` with `draw:` keeps its download menu, its (?) and the large view. What
else stands around the drawing depends on its script.

**A script that listens**, by calling `mb.onData(draw)`, keeps the whole table:
its split buttons or segments, search, Open all and notes, a "Sort by"
control above the drawing, and the table's Total row and row count under it, on
a phone and in a file too. It draws the marks alone: never a title, a switch, a
search box, a sort control, a Total or a CSV button. Write new scripts this way.
The controls come when the frame says it listens. Call `mb.onData` as the
script starts, or within three seconds of its first draw, as after a library has loaded:
the table keeps their room so long where the script's text names `mb.onData`,
and the drawing does not move. Later still works, but the drawing moves down,
and a script whose text names `mb.onData` has been started once more by then.

**A script that never calls it** stands alone, as every drawn table did before
`mb.onData` was there: it sorts, counts and totals its own rows and says what
it leaves out. Its rows come in the order they were read, which is no set order;
`chosen` and `choices` are empty and `mb.choose` refuses, naming `mb.onData`; a
table with a number withheld from the reader is refused whole; an empty answer
reaches the script as no rows; and each new answer starts the script again. A
table with several `rows`, `segments`, `search` or a `breakdown` needs a script that
listens, or nobody can use them.

A table's frame is 320 pixels high until its script calls `mb.fit()`: call it when you
have drawn, listening or not, so a short drawing leaves no empty space below it
and a long one is not cut off. A `custom` block may set `height` instead. The rest of this section is about a script that listens.

- `Anfra.block.data.rows` is every row the table would list, searched and in
  its order, not one page of them. `csv` links the table's whole answer, as
  its own download does, before the search. `totals`, `formats`, `tags` and
  `key` are as the table reads them.
- The rows arrive in the order the table shows them: the page's `sort` and
  `direction`, else a metric high to low or a dimension A to Z, and the reader's
  own sort over both. `Anfra.block.chosen.sort` and `direction` say which. The
  table orders them once, for itself and for the drawing, so the two never
  differ. Draw the rows in the order given; sort again only to draw something
  else.
- `columns` describes each column once, so a script never works anything out
  from a name. Every column has `name`, `kind` (`dimension`, `metric`, `change`
  or `record`), `heading` (the words the table writes above it: the page's
  `label`, else the metric's short name, else its name) and `full_name` (the
  governed name in full, for hover). A dimension column adds `field`
  (`orders.country`). A metric column adds `format` (its number format),
  `unit` (`count`, `quantity`, `money`, `rate`, ...), `rollup` (`sum`, `ratio`,
  `average`, `last`, ...), `direction` (`higher_is_better`, `lower_is_better`
  or null), `tags`, and `adds_up`: true for a count, quantity or amount whose
  groups add up to the whole, false for a rate, share, average or amount per
  something. Scale marks that share one axis, such as bars, by a column with
  `adds_up: true`, and compare a column with `adds_up: false` on its own scale
  or as a mark's position, never as a share of a total. `mb blocks list --json`
  states these fields under the table's `drawing`.
- `mb.format(value, name)` writes a number in full, by the metric
  column's `name`: `mb.format(row.net_sales, "net_sales")`. `mb.format(value,
  name, true)` writes it short as a tile without room does: `1.2m` for
  1,234,567, and a number under 10,000 in full. It runs in the frame, so hovering costs
  no message to the host. A name with no format shows the plain number, a null
  shows "No value". `mb.meaning(name)` gives `{name, text}`, the governed name
  and first sentence the table shows on hover, or undefined for a name that has
  none or that the reader may not see.
- `await mb.metric(name)` answers what the semantic layer already says of a metric,
  for every drawn block, with no line in the page file and no request: `{name,
  short_name, dataset, text, format, unit, rollup, direction, adds_up}`, in the words a
  table column reads. A tile, trend, pivot, map, notice, table, equation or metric card has its own
  metrics; a `custom` block those its `metrics: [sales.net_sales, ...]` key lists (at most
  30; `mb check` refuses a name the project does not have and gives the nearest), and a
  block that names none is told of none. Ask as `sales.net_sales`, or
  as `net_sales` when only one of the block's metrics has that name; a bare name two
  datasets share is an error that says to use `dataset.metric`. A name that is not a
  metric of the block, that is not a plain name, or that the reader may not see answers
  `undefined`, never a reason. The formula, the owners and the policy tags are never
  given, and a metric a policy tag withholds is not described. `name`, `short_name` and
  `text` are text: write them with `textContent`. `mb.format(value, name)` and
  `mb.meaning(name)` work for the same names, and `await mb.change(name, value, base)`
  writes a change as the table does: `{change, text, arrow, tone, flat}`, a share of the
  comparison (`as: "number"` gives the difference), points for a rate, and `tone` is
  `better`, `worse` or `neither` from the metric's direction; colour a change with it,
  never with a guess from the sign. `mb.change` is one message to the page per call, for a handful of figures: never call it for each row of a table or each point of a series: a drawn table gives each row's change ready, as `data.changes[row][metric column]` with the same fields, and `data.roles` names the column that plays each role (`own`, `low`, `high`, `healthy_low`, `healthy_high`, `group`, `count`, `small`, `small_reason`, `metric`), so a drawing reads a row by role and never judges a cell itself; `data.masked` names the columns whose values came masked, and a masked column of a query answer says `masked: true`. Each metric a `custom` block names must belong to a dataset it lists in `datasets`. `mb.metricName(element, name)` makes an element the
  metric's name: pointing at it, or the keyboard's focus, shows its governed name and first
  sentence in the page's own box, under the name. A press, a tap or
  Enter opens the page's card with "Open the metric page", where the project serves it, and
  the focus in it; Escape or a press outside closes it. The card opens only on the reader's
  own press in that drawing, and a script's own events open nothing. It is true for a metric
  of the block and false otherwise; call it once for every name a drawing shows, so the
  reader can always say what each one is. The element must have no role of its own: name a `span` inside a `th`, `td` or `li`, not the cell itself. On a `th`, `td` or any element with a role it throws a `TypeError`, so wrap a call you are unsure of in `try`/`catch` or the whole drawing stops; a name that is not clear answers false. `await mb.rows(name, groups, days)` opens the rows
  behind a number on the reader's press, as a table's number does: `groups` is up to three
  `{field, value}` for a number of one group, and `days` is `{from, to}` for a number that
  is not the page's period (one point of a series, a comparison, or a drawing with
  `period: false`). The answer is false where the page cannot name exactly that number: a
  figure the block limits with its own `where`, a `period: false` drawing that gives no
  `days`, an export, a preview.
- `mb.tip({title, rows: [{name, value, color}]}, {x, y, touch})` shows a hover box, and
  `mb.tip(null)` closes it. The page draws it over everything, so a drawing lower than the box
  does not cut it. `x` and `y` are `event.clientX` and `event.clientY`; `touch: true` keeps the
  box clear of a finger. The words are plain text on one line: a title of at most 120
  characters, at most 10 rows, a name of at most 120 and a value of at most 60. Every row needs
  a name a reader can see. A tag, an invisible character and an address that starts with `www.`
  or a scheme such as `https://` are refused; an address without one, such as `example.com`, is
  not caught. `color` is a token of the look such as `--mb-accent`, `#rrggbb` or
  `rgb(r, g, b)`. The box shows only while the reader's pointer or focus is in the drawing, and
  closes when they leave, scroll or press Escape. Once the mouse moves on the page outside the
  drawing, or the page is pressed, none shows until the pointer is back over the drawing, or the
  reader presses in it or presses Tab. After Escape none shows for a second. A tap on the box
  closes it. It does nothing in an export, a print, Present or a preview. It answers true when it shows, false where it may not, and an error that says what to
  change. A screen reader does not hear it: give each mark an `aria-label` with the same words.
- A number withheld from the reader is left out of `rows`, `columns` and
  `totals`, and named in `withheld` with its `heading`. Say so in the drawing
  rather than reading what is left as the whole.
- With `breakdown`, `parts` holds the parts of each open row by its key, and
  `partsBy` the field they are split by. Where the parts of an open row
  overlap, do not add up or cannot be checked, the table says so beside the
  drawing: one line for all the rows whose parts overlap.
- `Anfra.block.chosen` holds the reader's choices: `split`, `segment`, `sort`,
  `direction`, `open`, `openAll` (`"true"` or `"false"`) and `search`, where
  the table offers them. `Anfra.block.choices` lists the values each takes.
  The search is the reader's to type in the table's own box: a drawing reads
  it and cannot set it.
- `mb.choose(name, value)` makes one of those choices from a click on the
  drawing, as the table's own button would: `mb.choose("split",
  "orders.campaign")`, `mb.choose("open", key)` to open or close a row,
  `mb.choose("sort", "net_sales")`. Each click, tap or key in the drawing makes at most one
  choice, within a few seconds. A key counts once the reader has clicked in the
  drawing or moved into it with Tab, not because the script took the focus: Tab
  stops beside the drawing first, and the next Tab goes in. Once the reader
  presses or moves to anything else on the page, the drawing makes none until
  they press in it or Tab into it again. The table
  writes the address and draws again with the new answer. A name or value the table does not offer is
  refused with the ones it does.
- `mb.onData(draw)` draws each later answer, choice or filter in place: the
  table calls `draw(block)` with the new `data`, `chosen`, `choices`,
  `filters` and `inputs`, in the same
  document, so nothing reloads and the page does not move. Draw once at load,
  then pass the same function: `draw(Anfra.block); mb.onData(draw)`. A script
  that does not listen is started again for each answer, as before. Where
  `draw` throws, or the promise it returns rejects, an error stands in place
  of the drawing, an export fails, and the next answer starts the script again.
- `Anfra.block.pending` is true while a newer answer is read; `data` is still
  the last one, whole, with the `filters` and `inputs` it was read under, while
  `chosen` is already what the reader chose. It is also true while the table's
  record columns or an open row's parts are read. Dim the marks rather than
  clearing them. While another filter or split is read, the table dims the
  drawing itself and says it is loading.
- Until the script shows something, the page keeps an outline over the drawing's
  frame, so draw no loading state of your own unless it says more. Words, an
  SVG mark, a canvas, a picture or `mb-loading` take the outline off; an empty box
  does not. When the query limit holds the script's questions back, the page says
  so and when it tries again. When the last try is refused, it offers Try again,
  which starts the script anew. When a question fails for another reason, such as
  a refusal, write why yourself: after half a second without a word of yours the
  page says that the drawing could not read its numbers, until you show something.
- `mb.fit()` sets the drawing's height to what its document holds, from 160
  to 2000 pixels, so it grows with its rows. Call it when you have drawn an
  answer, or from a click that changed what you show: the table takes it for
  1.5 seconds after the drawing first draws or is sent a new answer, or while
  the reader's latest press is a recent one in the drawing, so a drawing never
  moves the page under the reader. In a `custom` block a reader who uses only the
  keyboard cannot give that press, so after the first 1.5 seconds it takes a click or
  a tap. An export waits until those 1.5 seconds are over. The window runs from when the answer is sent, not from when a
  script's own queries finish: fit again from a click after a slow query. Do not set
  `height: 100vh` on what you measure. A block with `height` keeps that height.
- `mb.contract` and `Anfra.block.contract` name the version of all this. It
  only grows: a key is never renamed, removed or given another meaning.

## What a drawn trend compares with

A page's `draw:` function reads each metric of a trend in
`Anfra.block.data[i]`. Each trend also says what it drew: `grain`, `range` (`start` and `end`) and
`comparison`, with its own `start` and `end` and the `name` the built-in trend
gives it, `Last year` or `Previous period`. It is null when nothing is compared.
Name the comparison from there, not from `filters.compare`: a trend by month
compares with a year earlier whatever the page's comparison is. A drawing of the
period's totals reads `kpi_tiles`, whose `value` and `comparison` follow the page.

## Notes on a trend in a custom draw

A page's `draw:` function reads a trend's notes in
`Anfra.block.data[i].annotations`: each note's id, date (its first day), to
(its last, or null for one day), text and narrow, and not who wrote it.

A plain `trend` block needs no script to take a note: a reader who may run an
action targeting the `annotation` record type gets Add note on it, and Edit and
Hide on their own notes. It sends the same request as
`mb actions run <action> --metric M --from D`. The page's current filters set
the note's `narrow` values.

## The build-data-app skill

`mb skills sync` installs anfra's `build-data-app` skill, pinned in
`skills.lock.yml`, into the project's agent skill folders. Use it to write or
change a report: it knows the SDK. This topic adds what is ours: where the
file goes, the palette, the checks and the interactions below.

## Palette and checks

- Do not write colours in a report. `mb fmt` writes one block of `--mb-`
  custom properties from the project's palette into every report. Change the
  palette (`mb brand palette <name>`), never the block.
- Everywhere else a report reaches a colour as `var(--mb-...)`, or reads the
  property in script for its charts.
- Dark is a class the app sets itself. Toggle `dark` on the root element from
  `Anfra.theme.scheme === "dark"`, once and in `Anfra.theme.subscribe`.
- `mb check` refuses a report whose palette block is missing, doubled or
  stale, one that holds another colour literal, an unlisted report, and any
  query or filter that anfra cannot compile. Run `mb fmt`, then `mb check`.

## Interactions

An interaction is what a reader can do to a report: pick dates, filter, sort,
drill into a row, compare, save a view. anfra publishes a gallery of them:
[anfra's interaction gallery](https://anfra.ai/interaction-patterns/interaction-gallery.html).

It is a gallery of patterns, grouped by the kind of state each one keeps: dates
and time, selections, filters, tables and calculations, drilling, scenarios,
controls, saving and sharing, and annotation. Each pattern is marked with how
far it works today, and has a "Copy magic" button that copies a prompt which
adds the pattern to your own Data App.

To add one:

1. Open the gallery and pick the pattern that fits what the reader needs.
2. Take its "Copy magic" prompt. The gallery publishes no licence, so use the
   prompt in your conversation and commit the result, not the prompt.
3. Apply it to the report with the `build-data-app` skill, over this
   project's datasets and the rules above.
4. Run `mb fmt`, then `mb check`.

The gallery is the work of anfra by Holistics. This topic links to it and
describes it in our own words; it copies none of its text or prompts.
When the gallery does not load, https://anfra.ai/llms.txt lists anfra's other
pages, and the `build-data-app` skill documents the calls named below.

### Pick the interaction from what the reader wants next

| The reader wants to | Pattern | How to build it here |
|---|---|---|
| see the parts of a number | drill down | a second query by the next field, with a path back up |
| split a number another way | break down | a control that swaps the query's dimension |
| change a trend from months to days | date drill | `app.createDateDrill`, mapped to the field itself |
| see the rows behind a number | underlying data | your own second query, see below |
| narrow the rest of the report | cross-filter | on a Page: `filter:` on a table; in an HTML report: `app.mapCrossFilter`, with the selection shown and removable |
| compare a group with everyone else | selection cohort | one query for the group, one for all, side by side |
| study one customer, product or place | drill-through | an entity page, linked from a `table` or `map` block |

- Keep the reader where they are. Open details beside or over the report, and
  let Escape and a close button bring the report back unchanged.
- Show what is selected and how to clear it. A filter the reader cannot see
  makes a correct number look wrong.
- A list opened from a number says how many rows it stands for. Its rows add
  up to that number, or it says how many of them it shows.

### Rows behind a number

anfra's `query.menu()` can offer "View underlying data". That item comes from
the SDK's `view-underlying-data` plugin, which Metrics Book does not load, so
do not rely on it. Write a second query instead: the same metric and filters
as the number, by the key and fields of the rows, with a page size. It runs as
the reader, so row rules and masks apply. Where the key is masked for them,
the rows come back hidden or the query is refused: show the group's count and
say that the rows need another role.

`mb metric rows NAME --from 2026-08-01 --to 2026-08-31 --json` writes that
query for you. `rows.aql` is the list, and `status` says whether its rows add
up to the number. Start from it, and keep its key and filters. Its columns are
those the project chose; `mb metric columns` shows what they can be. The query
returns rows of 0 too, which the list leaves out and counts in `rows.left_out`. On a Page
nothing needs writing: the built-in blocks open the rows on a click.

### What a report or custom block cannot do

Both run in a sandboxed frame:

- Images load only from `data:` and `blob:` addresses. An image from another
  site, or from the app itself, stays blank.
- A link cannot open another page of the app. Call `mb.open` for a declared
  entity page, or use a `table` or `map` block with `link`.
- An overlay stays inside the frame. Give the block the height it needs.
- A custom block queries only the datasets its `custom:` entry lists.

## Patterns exercised by the report fixtures

The core keeps eight report fixtures under `stack/testkit/fixtures/reports/ecommerce`
to test the report contract. They are not installed in projects. The e-commerce
template uses built-in pages; these patterns apply to a project's own reports.

- Every report draws its KPI tiles, changes, section titles and segmented
  controls with the kit's classes (`mb help components`) and writes every
  size, space and corner as a token, so `mb kit check` finds nothing in it.

- Every report has a date filter: two date inputs with presets for the last
  12 months, the year to date and last month, and one date control mapped to
  each query's date field.
- Every report compares with the year before: each metric is asked for again
  through `relative_period(..., interval(-1 year))`, and the report shows the
  change. By `week()`, use `interval(-364 day)`, 52 weeks: a year moves days
  into another week, and can add two weeks together.
- Acquisition and Retention also filter on the month of a customer's first
  order, a second control mapped to the cohort queries only.
