# A drawn block keeps everything its block has, 20 December 2026

A project draws a built-in block its own way with `draw: <script>`. Today the
drawing replaces the whole block: the page swaps it for the `custom` component,
which shows a 320 px frame and nothing else. The reader loses the block's
switches, its change on the comparison period, its notices, its row features and
its large view, and `mb check` refuses several of them outright. An agent that
wants a better chart has to give up features a reader relies on, or rebuild
them inside the frame, where they do not reach the address, exports or `get_page`.

The maintainer's guiding principle, 20 December 2026: the agent drawing a block
has real visual creative freedom, knowing that every core feature of the block
works around its drawing, and that a core feature added later never breaks a
drawing a project already has. A drawn block is as easy to use as the built-in
one and has every feature it has, out of the box.

## The design on one page

Decided 21 December 2026, from the maintainer: no standard visuals, only data
contracts, and templates that draw them. Everything is built on the same
principle, and a drawing is free as long as it keeps to the contract.

**The rule.** A block in a page file names a data contract and a template that
draws it. With no template the core's default one draws it, so every page keeps
working unchanged. A framework on top (ECharts, MapLibre) stays.

| Side | What it holds |
|---|---|
| **Contract** | the data in its shape; meaning (name, format, unit, direction); comparisons and named windows; trust (through-day, few cases, withheld); choices; access and masks; the one planned read; speed limits; loading, empty and no-access states; exports; the text version |
| **Template** | marks and layout, nothing else. It reads the contract and the kit and has no private way in: a core template that needs something the contract lacks gets it added to the contract |
| **Kit** | theme tokens and a small set of shared classes (label, axis, value, **legend**, **heading**, hover, few-data mark), used by core and project templates alike; `mb check` refuses a literal colour or a class outside it |

**Which contracts.** One per shape of data; the block kind names the default.
`table` (rows, columns, totals, choices: exists, 1.2 and 1.3), `series` (a
trend), `figures` (tiles, notices), `places` (a map), `matrix` (a pivot),
`steps` (a waterfall), `statement` (profit and loss), `rows` (plain rows with
column roles, for a free block's own reads). Guide and list blocks follow.

**Which templates.** Each core block's drawing becomes the default template of its
contract (table, lines, tiles, map, heat matrix, waterfall, statement), and a
variant is a setting or one more core template (bars in a table, a line that
labels its last point). The sample shop shows what a project can do beyond them.

```yaml
- table:
    rows: sales.market
    columns: [{metric: net_sales, change: percent}]
    template: bars            # a core template, or a project's blocks/<name>.js
    settings: {label_last: true}
```

`draw: <script>` keeps working and means `template:` naming the project's own.

**Where templates run.** Core templates are trusted code and run in the page, over
the same contract object a project's script gets in its sandboxed frame. Same
data, choices, `mb` calls and tests; only the sandbox differs.

**The first pull request** moves the core's own table onto its contract and
deletes the old drawing in the same pull request. It holds the table contract
at parity with today (every feature the table's marks use), the `template:` and
`settings:` keys with their `mb check` refusals, the default `table` template
reading only the contract and the kit, an import boundary (a template may import
nothing else, enforced by lint and a test), and the contract tests run over the
core template and a project script alike. Pictures at 1920 and 375, light and
dark, and the existing tests pass unchanged; no page file changes and no number
moves. New table features (change writing, windows, measure choice, row count,
`mb.rows`, range and picture marks) come after, each only in the contract and
its template. 0.5.30 does not wait for it.

**Settings first, a copy only when they cannot say it.** A template declares its
settings (name, type, default, range) and `mb check` validates them, so a project
tunes a template and keeps every later fix. A project copies one
(`mb templates copy <contract>/<template>`) only for marks or layout no setting
expresses. A copy records its source and digest and runs sandboxed; `mb check` notes
when the original changed, as it does for a replaced guide. A copy carries marks
alone, as data, formats, hover and colours come from the contract and the kit.

**Every number comes with its words, and is made once.** Decided 21 December 2026:
a reader can say what every number and mark is without hovering. So the contract,
never a template, supplies the words, in every shape (`table` rows and columns,
`series` lines and points, `figures`, `matrix` cells, `steps`):

| Each value arrives with | Example |
|---|---|
| its heading: the metric's short name (the full name for hover and for the text version) | "Net sales" |
| its unit, where the format does not already show it | "DKK", "orders", "per customer" |
| the comparison's name, from the named comparison | "vs last year", "vs prior period" |
| its role's name, for every line, bar or marker that is not the plain actual | "Target", "Last year", "Normal for similar stores", "Unfinished week" |
| both texts of the number itself: `short` and `full`, made in one place | "1.24M" and "1,238,450" |

The roles are the series roles of Contract 2 (`actual, compare, plan, target,
earlier, second`): each carries a `name` the same way a metric carries its short
name, written by the core from the comparison or the setting that made the line, and
a project may name its own (`settings: {target_name: "Plan"}`) without touching a
script. A line, bar or marker with no name is refused by `mb check` and by the
contract tests, as a number column without a heading is.

*One place makes the numbers.* The contract gives each value as `{ value, short,
full }` (core draft #915: `gridValue` in `apps/web/src/charts/compact-value.ts`
and `Figure` in `apps/web/src/pages/blocks/figure.tsx`: from 10,000 up three
significant digits, the full number on hover, in View large and in every file). A
template draws `short`, offers `full` on hover, tap and focus, and never formats a
number: no `toLocaleString`, no `Intl.NumberFormat`, no format string in a
template, core or project. The table template builds on #915's function, so
there is one rule and one test for it. `mb.format(value, name)` stays for a free
block's own text and calls the same function.

*One legend, one heading.* The kit gets exactly two classes for this: a legend
(a row of swatch and role name, shown whenever a block draws more than one role or
a colour that is not a metric, left to right in drawing order, never over the marks)
and a small heading (the metric's short name and unit over a column of numbers, a
tile, a chart). Every template uses them. A chart with one line and one metric
still has its small heading; a legend appears when there is a second role. Neither
class is optional in a template and neither is drawn by hand: the core builds the
legend from the roles in the answer, so a template places it and cannot forget a
name. Tests: no number column or tile without a heading, no line or bar role
without a legend entry, no number drawn by a template that is not the contract's
`short`, over every core template and a project's script alike.

**A metric can always be opened.** Decided 21 December 2026: "I don't see any metric
in that, so I don't have a way to click in and see what the metric I'm looking at
actually is." So a drawn block cannot draw a metric that has no way in:

- *The name is one shared element.* Wherever a template places a metric's name it
  uses the kit's metric name: the governed name (short where the room is tight),
  opening the same metric card as a table or a tile, with the full name and first
  sentence on hover, focus and tap, by keyboard too. A core template places the
  component; a sandboxed script calls `mb.metricName(element, name)` (or sets a
  data attribute the host wires up), and the host does the rest. Only a metric the
  block names can be opened, by the same selection that sends its descriptor
  (`drawnRefsOf`, and for a custom block its named metrics or listed datasets), so
  a script learns nothing and cannot open what it was not given.
- *A number opens its rows.* A value in a drawing opens the rows behind it where a
  table's number does today (`mb.rows`), through the same host panel and the same
  rule for when the rows add up to the number.
- *A comparison says who it is with.* Beside its name ("vs last year"), a
  comparison carries its group and size where there is one: "23 stores in Copenhagen",
  "Normal for similar stores (23)". The core works it out with the comparison
  and sends it as `with: {group, count}`; no template words it.
- *A test finds the gap.* For each metric in a block's inputs the contract test
  opens it from the drawing and checks the card is the metric's; a drawing that
  names none of its metrics fails with the metric's name.

This is the descriptor of #912 (name, short name, first sentence) plus host
behaviour, so it is its own pull request right after #912 and before the table
template: the element and its test first, then every template uses it.

*One neutral colour.* The theme gets a token for marks that are neither the accent
nor better or worse (a bar in a ranking, a plain actual, an earlier year):
`--mb-mark-neutral`, set by the look from `--mb-ink-secondary` by default, in light
and dark, with its contrast against the page proved by `mb brand theme` like the
other tokens. A template uses it for any mark whose colour carries no verdict, and
`mb check` refuses `--mb-ink-secondary` for a mark (text colour only).

**Risks.**
- *Speed.* The contract object is built once and shared by the in-page template and
  a frame (a frame gets a clone). Templates load by block kind when near the
  viewport. Named windows, year lines and running totals must fold into the page's
  one planned read (one query per fact, not per overlay) or they eat the page's 40
  queries. The existing budgets (first marks 50 ms, redraw 16 ms, 1,000 rows) apply
  to every template, and a core template is measured as a project's is.
- *Libraries.* Measured: ECharts 6.1.0 as one file is 1.12 MB, 368 KB gzipped; the
  app imports only parts of it, so the real chunk is smaller and is measured in the
  first pull request. MapLibre 6.22.0 is not installed in this checkout, so it is
  not measured here. An estimate to verify, not a measurement: a sandboxed frame that
  loads a library of that size pays tens to over a hundred milliseconds and tens of
  megabytes of memory per frame, even from cache, where an in-page template pays
  once per page. So the core offers a library to a frame only when a template
  declares it (`libs: [echarts]`), with the theme applied, starting near the
  viewport and with a per-page limit; core templates share the page's copy.
- *Access.* The contract carries only what this reader may see, with masks and
  withheld applied before any template runs, a core one included, so no template
  can widen access. A core template is trusted code, so its boundary is a lint and
  a test: no fetch, no storage, no DOM outside its root, no import beyond the
  contract and the kit. Settings are plain data, never markup. A copied template
  runs sandboxed: copying never grants trust. A map's tiles are fetched by trusted
  code today and a sandboxed frame has no connect rule, so a map stays an in-page
  template until that is decided (open).

**For Freja** (her decision): the `mb templates` commands, `template:` and
`settings:` checks and `mb help templates`, with the docs; then the `figures`
(tiles) contract and template once the table's pattern is in; then `places`, which
her map work already knows. I keep the table and `series` contracts and templates,
because every later template copies their pattern.

## Where this ends: data contracts and templates

Decided 20 December 2026 and widened on 21 December: no visual in the core is
standard. Every block's data is a contract, and every drawing, the core's own and
a project's, is a template on it. A project picks a template, tunes it with
settings, copies it when settings cannot say it, or writes its own, and all get
exactly the same frame, data, choices and guarantees. There is one way of doing
things, so a template proves the contract every day, and a gap in the contract is a
gap in the core's own drawing, found at once. Client projects adopt the approach
once the core has moved over.

This is the way the core is built from now on, not a last stage: no new feature
goes into an old standard visual only. It goes into the contract, and the template
shows it.

Each step in Delivery therefore moves the core's own drawing of that block onto
its contract, once the contract carries everything the block's marks need, and
deletes the old drawing in the same pull request. Never two ways side by side in
`main`.
## Where this ends: one way to draw

Decided 20 December 2026: in the end every visual in the core follows this
structure. A block's marks are always a drawing on the same contract; the
core's own charts, tables and tiles become templates drawn on it, the same way
a project's drawing is. A project picks a template or writes its own, and both
get exactly the same frame, data, choices and guarantees. There is one way of
doing things in the core, so a template proves the contract every day, and a
gap in the contract is a gap in the core's own drawing, found at once. Client
projects (the first is the one that asked for this) adopt the approach once
the core has moved over.

So each stage below also moves the core's own drawing of that block onto the
contract, once the contract carries everything the block's marks need.

One contract, two places to run it. A project's script is untrusted and runs in
the sandboxed frame. The core's own templates are trusted code that ships with
the app, so they run in the page against the same contract object: a frame per
block would cost memory and load time on every page, and would break find in
page, keyboard order and text selection across blocks. Same data, same
choices, same `mb` calls, same tests; only the sandbox differs. Exports keep
their native forms (a PowerPoint table stays a table) where a template says how
its marks export.

## The principle

**The block draws its frame; the script draws its marks.**

A block drawn by a script is still that block. Its own component renders as it
always does (title, hint, switches, notices, Download CSV, large view, empty and
refused states, pager), and only the area where it would draw its marks is
handed to the script's frame. The script gets the same answer the block drew
from, the reader's choices, and a way to change them.

This holds for a script that listens with `mb.onData`. One that does not was
written for a frame with nothing around it and keeps exactly that, beside
Download CSV and the large view (decided 21 December 2026,
the download menu, the page's hint and the large view (decided 21 December 2026,
`docs/decisions/pages.md`, "A drawn block keeps its block").

Three things follow:

1. **Parity by construction.** No feature is copied into a drawn path, so none
   can be missing from it, and a feature added to a block later reaches its
   drawings the same day. One source of truth.
2. **The reader's choices stay the host's.** A split, a step, a chosen metric or
   an open row lives in the address as it does for the built-in block, so a
   link, a saved view, an export, Present and `get_page` show the same thing.
3. **The script is free inside its area.** It chooses the marks, the layout,
   the motion and the interactions on the marks, within a contract that says
   what it gets and what it can ask for.

## What changes for a reader

- Every switch the block has (a table's row splits, a trend's step and metric,
  a map's metric and view, a pivot's metric, the tiles' breakdowns) shows above
  a drawing as it shows above the built-in one.
- A change column, a Total row, a comparison line and a date notice work in a
  drawing.
- A number withheld from the reader blanks its column or series, as in the
  block; the drawing is no longer refused whole for it.
- A drawing of rows grows with its rows, as the block does.
- The large view, Download CSV, the (?) and Present work on a drawing.

## The script contract

`Anfra.block` keeps its shape: `data`, `filters`, `parameter`, `width`,
`inputs`. Added:

- `Anfra.block.chosen`: the reader's choices this block holds, by name (for a
  table `{split: "orders.country", open: ["Footwear"], sort: "net_sales",
  direction: "desc"}`, for a trend `{step: "week", metric: 0}`), and
  `Anfra.block.choices`, the values each choice takes
  (`{split: {options: [{value, label}]}, open: {by: "orders.city"}}`), so a
  script that draws its own control for one knows the options.
- `mb.choose(name, value)`: asks the host to make a choice the block offers,
  from a reader's click on a mark (a bar opens its parts, a legend entry picks
  the metric). The host checks the value against what the block offers, writes
  the address and reads again; the script is drawn again with the new answer.
  It needs a press in the drawing, the reader's latest on the page, and one
  press makes one choice. A key is a press only once the reader clicked in the
  drawing or moved into it with Tab.
- `mb.fit()`: the frame takes the height of the drawing's document, between
  160 and 2000 px. See Sizing.
- `data.withheld`: the columns or series withheld from this reader, so a
  drawing says so instead of reading the rest as the whole.
- `mb.rows(target)`: opens the rows behind a number (a row's cell, a point, a
  tile, a pivot cell) in the block's own rows panel, as a click on the built-in
  block does. The target names the metric and the row key or point; the host
  builds the request from the block's own inputs and filters.
- `mb.openMetric(name)`: opens a metric's page, as a metric's name does in the
  block.
- What the block works out, added to its data so no script works it out
  again: a trend's step, its ranges and which step is to date; a tile's
  to-date week; profit and loss lines signed, with their shares; a pivot's heat
  steps; a table's date notice.

### What the frame gives a drawing

The script should spend its lines on the drawing, not on what every drawing
needs. The frame provides, each optional:

- `mb.format(value, metric)`: a number in the metric's own format, short or in
  full, and its change in percent or points, as the block writes them.
- `mb.change(metric, value, base)`: a change as the table writes it (percent, or
  points for a rate) with its words, and better, worse or neither from the metric's
  direction. It replaced `mb.tone` before release.
- `mb.tone(metric, change)`: better, worse or neither, from the metric's
  direction, and the token that colours it.
- `mb.tip({title, rows}, {x, y, touch})`: the page's own hover, tap and focus box, so
  every drawing's numbers open the same way and a project keeps no copy of the code.
  Built in contract 1.9. It was planned as `mb.tip(element, read)`, drawn inside the
  frame; there the edge of a low drawing cut the box, so the page draws it.
- `data-mb-key`: an attribute, not a call. An element of a table's drawing that carries
  a row's key opens the table's own row menu, on a right click, the menu key or a held
  finger. Built in contract 1.10. The script sends a key and a place; the page writes
  every item.
- `mb.meaning(name)`: the governed name and first sentence of a metric or
  dimension, as the block shows them on hover. Built for the table in
  contract 1.2, with `mb.format`; so are a column's `full_name`, `unit`,
  `rollup`, `direction` and `adds_up` (`numberKind` in `page-queries.ts` is
  the one place that decides whether figures add up).
- `mb.valueName(value, field)`: as now.
- The theme tokens: surfaces, ink, the chart palette (sequential, categorical,
  better and worse), radii, spacing and the kit's fonts, in light and dark.

What stays open: the marks, the layout inside the area, motion (respecting
reduced motion), interactions on the marks, and any library the report check
accepts.

A drawn block never runs a query of its own. What it reads is what the block
reads, decided, masked and audited as before.

### Light and dark

Every drawing works in both, with no work from the script, by the same two
classes the app uses:

- The frame's head holds both sets of tokens: the light ones on `:root` and
  what differs in dark under `.dark`, as a report's blocks write them. The
  bridge puts `.dark` on the frame's root and `color-scheme` beside it at mount,
  and again on every change of theme. A drawing that colours with
  `var(--mb-…)`, in its CSS or in an SVG `fill` or `stroke`, follows a change
  at once, without drawing again.
- A drawing that turns a token into a value in script, for a canvas or a
  colour scale, reads `Anfra.theme` (scheme and tokens), which is current. A
  change of theme calls its `mb.onData` listeners with the block, as a new
  answer does, and starts a drawing that does not listen again, as with data.
  A drawing therefore never shows one theme's colours in the other.
- `mb check` warns with `blocks.literal_colour` where a script under `blocks/`
  writes a colour (`#hex`, `rgb()`, `hsl()`, `oklch()` or a CSS colour name)
  and suggests the token. The kit's chart palette covers what a drawing needs:
  sequential, categorical, better and worse, axis and grid.
- `mb blocks preview` draws a script on its sample answer in light and in dark;
  the contract tests draw one script of each kind in both and check that a
  mark's colour is the token of the theme shown.
- The guide's section says to look at a drawing in both before it ships.

## A drawing keeps working as the core grows

A project's drawings are written once and live for years; the core changes
every week. So the contract between them only grows:

- **Additive only.** A key of `Anfra.block`, its `data` or `mb` is never
  renamed, removed or given another meaning. A new feature adds a key; a script
  that does not know it keeps drawing what it drew.
- **New features land in the frame, not the drawing.** A new switch, notice,
  export or button is the block's, so it reaches every drawing without the
  script changing. Where a feature changes the answer (a new choice narrows the
  rows), the script is drawn again with the narrower answer, in the shape it
  already reads.
- **A choice the script does not know is still the host's.** `Anfra.block.chosen`
  gains names over time; `mb.choose` refuses a name the block does not offer,
  with the names it does, and never throws a drawing away.
- **Versioned and tested.** The contract is a written document with a version
  (`Anfra.block.contract`). The core's tests draw each block kind with a pinned
  set of older scripts (the sample shop's and fixtures written against each
  released contract) and fail when one draws differently or throws. A change
  that would break them needs a new contract version and a migration note, and
  the old version keeps being served.
- **A drawing never reads the block's DOM or styles.** It reads only its data,
  its inputs, its choices and the theme tokens, so a redesign of the block's
  frame cannot break it.

## Fast by contract

Because a drawing reads nothing of its own and draws only through the
contract, the host can keep every page fast however creative its drawings are.
The contract carries these rules, and the contract tests measure them:

- **One read per page.** A drawing's data comes from the page's one planned
  read, inside its query budget and its cache window (`fresh_seconds`). A
  drawing can never add a query, so it can never slow the page's numbers.
- **Draw again in place.** A new answer, a filter or a choice reaches a running
  drawing as new data, `mb.onData(draw)`, without reloading its frame or its
  script. A script that does not listen is reloaded, as today, so old drawings
  keep working; the guide and the templates always listen.
- **The last answer stays until the next arrives.** While a filter or choice
  is read, the drawing keeps its marks and its height, and `Anfra.block.pending`
  says a new answer is coming, so a drawing can dim instead of blanking.
- **Choices the host can answer at once are answered at once.** A sort, a
  direction, a search or opening a row already read changes the data in the
  browser with no query; only a split or a filter reads again.
- **Hover costs little.** `mb.format` runs inside the frame, so writing a mark's number
  costs no message to the host. `mb.tip` sends one, at most once a frame of the screen,
  and only the box on the page is drawn again.
- **Off screen, not drawn.** A frame starts its script when it comes near the
  viewport, at the height it will take, so a long page draws what the reader
  sees first. An export and Present draw everything.
- **Budgets the tests enforce.** Each template draws its block's largest
  answer (1,000 table rows, 120 trend points, 2,000 map points) within its
  budget: first marks in 50 ms after its data, a redraw on new data in 16 ms,
  no layout read inside a draw loop, nothing but `mb.tip` sent to the host on hover. The
  host reports each drawing's draw time with `mb pages plan --measure`, and the
  page's settled time counts it.
- **Small, cached frames.** The frame document and the SDK are the same bytes
  for every block and cached by the browser; a script stays under its size
  limit and loads no other code at run time.

## Headless: the same contract without our screen

A project that builds its own frontend (`access/apps.yml`), an agent reading
`get_page`, and an export all read the same thing a drawing reads, so a
drawing works in each of them without a second copy:

- **The contract is the page read's answer.** `POST /api/v1/pages/{path}/read`
  gives each block its `data`, `chosen`, `choices` and `contract`, in exactly
  the shape `Anfra.block` has, under the person's access, row rules and masks.
  Nothing a drawing reads exists only inside the app.
- **A choice is a filter.** Every name `mb.choose` takes is a filter the page
  read, `get_page`, `mb page export` and `mb pages plan` already take
  (`table.0.1.by`, `table.0.1.open`, `trend.net_sales.grain`). A headless
  frontend makes a choice by reading again with that filter; the app does the
  same and writes it in the address. One vocabulary, so a shared link, an
  export and an agent's call all land on the same view.
- **Templates are plain functions.** A template is `draw(root, block, mb)`
  that reads only the contract, shipped as a package beside the web app. The
  app runs it in the page, the frame runs a project's script, and a headless
  frontend imports the same function and passes its own `mb` (its `choose`
  reads again with the filter; its `open` routes in its own app). The core's
  look comes with it through the theme tokens, or the frontend passes its own.
- **Every drawing says how it reads as text.** A template declares its marks as
  rows for Markdown, `get_page`, the CSV and a PowerPoint table, so a block
  read headless or by an agent is never empty because it is drawn.

## Help for people who draw

Whoever writes a drawing, a person or an agent, learns the contract from the
CLI and gets told at once when a script steps outside it:

- `mb help drawing`: the whole contract, per block kind, with a worked
  example each. It is generated from the same schema the web app's contract
  types come from, so the help cannot drift from what a script receives.
- `mb blocks list --json` adds per block: whether it can be drawn, the
  contract version, its data keys, its choices and the filter name each maps
  to. `mb blocks contract table --json` prints the shape and a real
  `Anfra.block` from the sample shop to write against.
- `mb blocks templates` lists the core's templates and
  `mb blocks copy table/ranked_bars` copies one into `blocks/` as a starting
  point, as `mb templates copy` does for metrics.
- `mb blocks try blocks/own.js --page sales/overview --block 0.1` runs the
  drawing on the development stack against the page's read, in a real browser,
  at 375 and 1280 wide, light and dark, and writes the pictures with its draw
  times and anything it did outside the contract: a key it read that the
  contract does not have, a layout read inside a draw loop, a host call on
  hover, a height it never fitted. That is the picture the QA rule asks for,
  before anything is deployed.
- `mb check` reads each script for the contract: an unknown key of
  `Anfra.block` (`blocks.contract_unknown_key`), a choice the block does not
  offer (`blocks.choice_not_offered`), a script over its size, and, as a
  warning, a contract version newer than the core it runs on.

## Sizing

The decision in `docs/decisions/pages.md` ("Custom drawing keeps the declared
data") kept the frame from sizing itself, and named the case that ends it: a
drawing whose height depends on how many rows it reads. A drawn table is that
case.

- A block with `height` keeps that height, as now.
- A drawn block without `height` that holds rows (table, pivot, profit and
  loss, records, alerts) starts at 320 px and may call `mb.fit()`: the host
  measures the document once the drawing settles, clamps it to 160..2000, and
  sets the frame. After that the frame changes only when the answer changes, on
  a width change, or while the reader's latest press is a recent one in the
  drawing, so a drawing cannot move the page
  under a reader. An export waits for the settled height, as it already waits
  for the settled drawing.
- `height` is accepted on every drawn block, not only `custom`.

## Guidelines for the agent that draws

Shipped as a guide (`mb help drawing`, the docs site, the managed block) and as
`mb blocks list --json` entries per block:

- What the block already does around the drawing, so the script never redraws
  a title, a hint, a switch, a notice, a pager or a CSV button.
- The data of each block, with an example answer.
- Draw with the kit's tokens (`--mb-*`), never literal colours or sizes, and
  light and dark come free (see Light and dark).
- Every mark gives its numbers on hover, tap and keyboard focus.
- Quiet charts: a label on the last point of a line, the rest on hover.
- Compare sizes fairly: beside a count, a share, a rate or a change.
- One measure at a time beats many small scales: let the block's switch, or
  `mb.choose`, change it.
- No pie charts.
- Fit the width you are given down to 320 px; never scroll sideways.
- A worked example per block kind, from the sample shop.

## Blocks that need more than the frame

- `bridge` and `drivers` accept `draw` but have no data for a drawing and throw
  on the page. They get their block's data like every other.
- `equation`, `areas` and `metrics` read no figures when drawn; they read the
  figures the block shows.
- PowerPoint takes a drawing as a picture; the block's title, Total line and
  notes are now outside the frame and stay text on the slide.
- `pivot`, `trend` and `kpi_tiles` refuse one part at a time as the block does,
  so one withheld metric no longer fails the drawing.

## Rules that go

`mb check` refusals that exist only because a drawing lost the block's features
go: `pages.table_splits` for `draw`, `pages.table_change` for `draw`,
`pages.table_breakdown_unsupported` for `draw`, `pages.map_heat_views` for
`draw`, and the trend's single step when drawn. Their data already reaches the
script.

## Delivery: one order

Each step is one pull request that leaves every drawn block working. Per block:
the contract complete, the template at parity (pictures and the existing tests),
and the old drawing deleted in the same pull request. No page file changes and no
number moves. After a block is moved, a new feature goes into its contract and
shows in the template, never into an old visual only.

| Step | Contract (data) | Template (marks) | Column |
|---|---|---|---|
| 0 (1.2, 1.3) | **In 0.5.30:** the table drawn through a listening script (`mb.onData`, `chosen`, `mb.choose`, `mb.fit`, the press rule); `mb.metric`, `mb.format`, `mb.meaning`, and `mb.change` (which took the place of `mb.tone` before release) for every drawn block, with each metric's description sent in the page's own read (#912) | | a |
| 1 (1.4) | The `table` contract at parity with today's table (splits, change, totals, withheld, open rows, notices, the (?), CSV, large view, height); `template:` and `settings:` keys and their checks; an import boundary for templates; contract tests over core and project templates | the default `table` template, with its small headings and legend, the `{value, short, full}` form from #915, and the neutral mark token | |
| 1b (1.5) | `mb.change(name, value, base)` (a change as the metric decides: percent, points for a rate); named windows (the next N days, the latest complete week or month of the loaded data, the same ISO week last year, the average of N periods before: names, never free text); a measure choice (one metric column at a time), a row count that follows what is drawn, `mb.rows` on a mark; a range role and an image role; `change_min` with `below: difference`; `mb.tip`, the shared hover | `bars`, the range mark, a picture column | a |
| 2 (1.6) | The `series` contract: step and its ranges, comparison name, covered days, which points are unfinished, one line per calendar year, a running total within the period against comparison and target, the plan as a series, notes; per-part refusal; the metric switch and chart or table view | the default `lines` template; a line that labels its last point | a |
| 3 (1.7) | The `figures` contract: tiles with breakdowns, the to-date week, a notice that hides at 0 hides its drawing | the `tiles` template | a |
| 4 (1.8) | The `places` contract: points, heat and clusters, category, view and place pickers, notes | the `map` template (in the page: tiles) | a |
| 5 (1.9) | `matrix` (a pivot: heat steps, per-metric refusal), `steps` (a waterfall: each step's parts as rows, days cut as `completed_days`), `statement` (profit and loss: signed lines and shares, the print lines); then the guide and list blocks: bridge and drivers data, figures for equation, areas and metrics, alerts and records with their empty states and the action form | one default template each; a page that prints on one A4 sheet | a |
| 6 (1.11) | One setting per metric for few cases and estimate against actual, read by every contract: groups under N marked, out of rankings and still in totals | the few-data mark in the kit | b |
| 7 (1.12) | The `rows` contract for a free block: declared `reads` with roles (key, date and step, span, cell), completeness and source totals; a selection that reaches other blocks; "may I" per row; the core's states and the text version | | c |
| 8 (1.13) | Inputs, the calculation, answers, states (today, best, yours), "no answer", the tipping point, reload | an inputs template | c |
| 9 (1.14) | Saved scenarios and what moved since; agents run the calculation | | c |

Each step also adds to the sample shop one template a person would not expect from
a BI tool, built only on the contract and the kit, so it doubles as the worked
example. It answers its page's question better than the default would, uses the
block's switches and its marks' interactions (`mb.choose`, `mb.rows`), and passes
the same tests. No pie charts.

Every step: page rule tests, a web test per feature on a drawn block, pictures at
1920 and 375 in light and dark, the guide's section for that block, and the
contract tests drawn with scripts written against each released contract.

## Acceptance

- No block of the core is drawn by a path that bypasses its contract: each core
  drawing is a template on it, with an import boundary a test enforces, and the
  old drawing is gone from `main`.
- A project script and a core template pass the same contract tests.
- A reader can say what every number and mark is without hovering: each number
  column, tile and chart has its small heading, each line, bar and marker its role
  in a legend, each comparison its name. A test finds none without, and none that
  formats a number itself.
- Every metric a drawing shows can be opened from it: its name opens the metric
  card, its numbers open their rows, and a test fails a drawing that names a
  metric of its block without a way in.

## Delivery (as first written)

Each stage is one pull request that leaves every drawn block working.

1. **The shared piece and tables.** `DrawnMarks` inside a block; `mb.onData`
   and `pending`; `mb help drawing`, contract fields in `mb blocks list`,
   the `mb check` contract checks; the contract shape worked out once, in a
   module the page read's answer can also carry; `chosen`,
   `mb.choose`, `mb.fit`, `mb.format`, `mb.tone`, `mb.tip`, `mb.meaning`,
   `mb.rows`, `mb.openMetric`, `Anfra.block.contract`; a theme change reaching
   listening and non-listening drawings, and `blocks.literal_colour`; the table drawn through
   it with splits, change, totals, withheld columns, open rows, notices, the
   (?), CSV, large view and its height; the guide with the table section; the
   contract tests with the sample shop's table script.
2. **Trends, tiles, notices.** Step and metric switches, chart or table view,
   comparison name, covered days, Add note, Show breakdowns, to-date marks,
   per-part refusal; a notice that hides at 0 hides its drawing.
3. **Maps, pivots, profit and loss, statements.** Metric, category, view and
   place pickers, heat, notes; pivot heat and per-metric refusal; signed lines
   and shares; the statement's print lines.
4. **Guide and list blocks.** Bridge and drivers data, figures for equation,
   areas and metrics, links and meanings for the rest; alerts and records with
   their empty states and the action form.
5. **The sample shop shows what a drawing can be.** Once the stages above are
   in, the demo holds, for each block kind, at least one drawing a person would
   not expect from a BI tool, built only on the contract and the guide, so it
   doubles as their worked example. Each answers its page's
   question better than the built-in drawing would, uses the block's switches
   and its marks' interactions (`mb.choose`, `mb.rows`), and passes the same
   tests as the built-in. No pie charts.

Every stage: page rule tests, a web test per feature on a drawn block, one
drawn block of each kind in the sample shop, pictures at 1920 and 375 in light
and dark, the guide's section for that block, and the contract tests.

## Acceptance (as first written)

- Every feature the inventory lists for a block works on its drawing, or the
  spec names why not.
- No drawn path builds its own query, switch or notice.
- A drawn block in an export, Present and a person's space shows what the
  screen shows.
- The sample shop has one drawn block of each kind, passing the same tests as
  its built-in twin.
- The contract tests draw every kind with scripts written against the previous
  contract, and pass.

## Contract 2: one data contract for every block, 21 December 2026

Contract 1.2 gives a drawn table everything around its marks. Tiles, trends and
the rest get their data with less around it, and a `custom` block gets raw query
answers and works out meaning, trust and states itself. The end state is one
contract for all of them: **a block names what it reads, what it takes as input
and what it answers; the core does everything else; a template draws.** Each part
below was tested on paper against ten blocks from different lines of work. A part
only one of them needs stays out; the contract only grows, and a script that
ignores a part works as before.

**The rule: the contract never declares again what the semantic layer knows.** A
block names metrics and dimensions. What is known about them follows, under the
reader's own access, with no line in the page file. A key that repeats a
definition does not go in; if the definition is missing, it is added to the
definitions, once, and every block reads it.

### The eight parts, in three columns

| Part | a. Already defined: hand it over | b. Missing in the definitions | c. New in the contract |
|---|---|---|---|
| 1 Data in a stated shape | the rows behind a number (`mb metric rows`); a table's columns | | `reads`: shapes beyond rows, completeness, source totals |
| 2 Meaning | description, short name, format, unit, rollup and direction tags (`numberKind`), value names, order and colours, breakdowns offered (`metric_values.yml`) | | |
| 3 What to compare with | last period and last year; targets (budgets, goals, plan metrics); trees (`metric_tree.yml`) | | |
| 4 Trust | how fresh and when a number is complete (`freshness_date`, `matures_after_days`, the page's `through`); withheld (policy tags) | when a number rests on too few data points; estimate against actual | |
| 5 Choices | a table's split, sort, open, search; a trend's step | | one selection that reaches other blocks |
| 6 Inputs and answers | | | declared inputs, one pure calculation, named answers |
| 7 Acting | `mb.action`, `mb.actions`, `mb.rows`, `mb.open`; who may run which action | | "may I", per row, before the button is drawn |
| 8 Every place | light and dark, table Markdown | | a text version of any drawing; loading, empty, too little data, no access and failed, drawn by the core |

Column a is most of the eight parts. It is handing over what exists, so it is
built first and costs the contract only the names it hands over (step 0 in
Delivery, `mb.metric`). Column b is one setting per metric, in the definitions next to
`grain` and `matures_after_days`, read by every block; its keys are named in
their own change, not here. Only column c is new surface, and it is three things:
shapes beyond rows, one selection reaching other blocks, and inputs with their
calculation and answers.

### Ten blocks on paper

Dots mark the parts a block needs. "Still missing" is what no part gives it.

| Block | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | Still missing |
|---|---|---|---|---|---|---|---|---|---|
| Why a number moved (parts of a sum) | ● | ● | ● | ● | ● | | ● | ● | parts with a sign that add to a source total |
| Ranking | ● | ● | ● | ● | ● | | ● | ● | |
| Budget what-if | ● | ● | ● | ● | ● | ● | ● | ● | |
| Sharing a fixed budget over channels | ● | ● | ● | | | ● | ● | ● | inputs that must add to a total; best over several inputs |
| Staff or room planning over time | ● | ● | ● | ● | ● | ● | ● | ● | |
| Stock running out | ● | ● | ● | ● | ● | ● | ● | ● | an answer that is a date |
| Customer journey | ● | ● | ● | ● | ● | | ● | ● | flows from step to step |
| Work list to clear | ● | ● | ● | ● | ● | | ● | ● | undo |
| One customer's profile | ● | ● | ● | ● | | | ● | ● | |
| Experiment result | ● | ● | ● | ● | ● | ● | ● | ● | |
| **Need it** | 10 | 10 | 10 | 9 | 8 | 5 | 10 | 10 | |

Inside the parts, the counts decide:

- **Shapes (c).** Every read is **rows with column roles**: a key, a `date` with
  its step (a series, 4 blocks), a `span` from and to (2), a `cell` of row by
  column (2). A tree, flows between things and places on a map are one block each,
  so they are plain rows for the script (the map keeps its own block). `mb check`
  proves a role: unique keys, a regular step, a span that ends after it starts.
- **Companions (a):** last period 8, limit 4, last year 4, plan or target 3, group
  average or a chosen row 4. All stay, and every one but a chosen row is already
  defined. **Trust:** through-day 8, unfinished period 5 (both defined: a), few
  points 4 and estimated against actual 3 (b), notes on dates 3, known gap 2. All
  stay. **Acting (a, and c for the row):** open the rows 10, open a page 4, note
  4, assign 2. A row's "may I" stays (2). Undo (1) and a date answer (1) stay out.
- **Inputs (c):** number, money and percent are one type with a `unit` (percent is
  stored as a fraction); `choice` (a switch is a choice of two); keyed inputs (one
  per market, channel, shift: 4); a start from a governed number (4); keys that
  must add to a total (3); the best over one input (3); the tipping point (4);
  saved scenarios (4). Out: a date input (1), a list of prices (the calculator that
  asked for it, 0 of the ten: it keeps its list in the script until a second block
  needs one), the best over several inputs (1), a drag in the chart (1).

### What moving real drawings found

A project moved its drawn visuals onto the contract on paper and listed what
still stopped each one. Each need splits in two: the data goes into the contract's
answer, where it is defined once and every template reads it, and the look goes
into a template.

| Need, in the order it pays | In the contract (data) | In a template (look) |
|---|---|---|
| A change written as the metric decides, and whether it is better or worse | `mb.change(name, value, base)`, with the writing `changeText`, `pointsText` and `pointsRoundToZero` already do; direction from the metric | the arrow, the colour, from the kit |
| The shared hover and better or worse colour | `mb.change` (built, #912); the hover's content | `mb.tip`, the kit's hover, so ten scripts stop carrying one copy |
| The trend in full | one line per calendar year; a running total within the period against comparison and target, aligned by day of month; the plan as a series; which points are unfinished; the step's ranges | the lines, the dotted plan, the unfinished mark, a label on the last point (quiet charts) |
| Named windows instead of the page's period | the next N days from today, the latest complete week or month of the loaded data, the same ISO week last year, the average of N periods before: "complete" is `freshness_date` and `matures_after_days`; names, never free text, which `mb check` lists | none |
| A change under a small base reads as a difference | `change_min` gains `below: difference` | the text it shows |
| A table's own measure choice, a row count that follows what is drawn, `mb.rows` on a mark | `choices.measure`, `count`, `mb.rows` (the table's own choices, as `split` and `sort` are) | the bars, the buttons |
| Groups under N marked, out of rankings, still in totals | column b: the one setting for numbers resting on few cases, in the metric's definition; a privacy floor is the same setting | the few-data mark in the kit |
| Links between two groups (from, to, value) | plain `rows` with from, to and value; one drawing needs it | a project's own template, or a pivot with heat |
| A waterfall step's parts as rows | the `steps` contract carries each step's parts and the days cut | the table of parts |
| A range mark, a picture column and header photo, a page that prints on one A4 sheet | a `range` role (low, high, own) and an `image` role (an image dimension) on a column; for a metric tagged `in_band`, a second pair of roles, `healthy_low` and `healthy_high`, because the healthy band is a rule that changes by counting type, so it is never a constant on the metric and always comes on the row; the word Above, Normal or Below follows value and `range`, the colour follows direction and, for `in_band`, the healthy pair; and the comparison's group and size as `with: {group, count}` | the range mark, the thumbnail, the one-sheet layout |
| Inputs with saved scenarios; selections shared between blocks | column c, as below | |

The paper test uses five of those drawings, each as the page file it needs once
the contracts have the above. None has a script of its own for data, meaning or
states; the first two keep a short template for their marks.

```yaml
# 1 A ranking by market, one measure at a time, bars scaled by what adds up
- table: {rows: sales.market, columns: [{metric: net_sales, change: percent}, {metric: orders, change: percent}], choose_measure: true, totals: true, template: bars}

# 2 Is a group's use normal for its type: low, high and its own value
- table: {rows: stores.city, columns: [{metric: orders_per_customer, range: {low: orders_low, high: orders_high}}], template: range_band}

# 3 Ahead or behind this month: running total, last year's, the target
- trend: {metrics: [net_sales], running: month, compare: same_month_last_year, target: true}

# 4 Latest complete week against the same ISO week last year and the four before
- table:
    rows: sales.market
    columns:
      - {metric: net_sales, window: latest_complete_week, compare: same_iso_week_last_year, change: percent, change_min: {value: 20, below: difference}}
      - {metric: net_sales, window: latest_complete_week, compare: {average_of: 4}, change: percent}
      - {metric: subscriptions_ending, window: {from: today, days: 30}}

# 5 Which part of a step moved
- waterfall: {count: closing_stock, steps: [units_received, {metric: units_sold, sign: -1}], parts_table: true}
```

The keys are proposals, named in their own pull requests. Each of the five uses a
template from the core (`table`, `lines`, `waterfall`) or one short project
template (1 and 2) that draws marks only.

### The window and the series answer (steps 1b and 2)

**One window, one word.** A window decides which data comes; the template only
draws it. It is the same object on a column, a block and a trend, and a project
never works one out in a script:

```yaml
window: {latest: week, closed: true}       # the last week the loaded data completes
window: {from: today, days: 30}            # forward from today
window: {from: loaded_end, days: -28}      # back from the last loaded day
window: month                              # the month the period ends in, to the last loaded day
```

Keys: `from` (`today`, `loaded_end` or `period_end`), `days` (N forward, -N back),
`latest` (`day`, `week`, `month`) and `closed` (only complete steps). "Loaded" and
"complete" come from the metric's `freshness_date` and `matures_after_days`, so a
day not loaded never reads as a day of nothing. A column's window replaces the
page's period for that column, and the table's Total, search, CSV and rows panel read
the same window. `mb check` refuses an unknown key, `latest` with `from`, and a
window that needs a loaded end for a metric that has none.

**Named comparisons** replace free text: `prior_period`, `same_period_last_year`,
`same_month_last_year`, `same_iso_week_last_year` (empty where that year has no
such week), and `{average_of: N, periods_before: 1}`. `base_min: N` writes a change
as a difference, not a percent, while its base is under N.

**The `series` answer**, per metric. The core works every value out once from the
page's one planned read; a script and a template read them and compute none:

```
{ metric, step: day|week|month|quarter|year, window: {from, to},
  points: [{ start, end, value | null,
             complete, to_date, days_covered,
             compare, compare_start,            # aligned to this point
             plan, gap,                         # gap counted only where a plan exists
             cumulative, cumulative_compare, cumulative_plan }],
  lines: [{ key, label, points }],              # one line per calendar year, when asked
  plan: { metric, by: [...], left_out: null | "plan_not_set_at" },
  notes: [...], withheld: [...] }
```

Rules the core keeps: `cumulative` runs from the first day of the window and aligns
by day of month, so a shorter February ends early on a shared axis; a running
month is cut at the last loaded day and marked `to_date`; `lines` align by day of
the year over the same step; a plan set at some dimensions (`by`) is left out, with
`left_out` saying so, where the reader chooses a filter it is not set at, as a
block does for a withheld number. Choices: `step`, `metric`, `view` (chart or table)
and, where a block lists `windows: [...]`, the window. Keys are additive: a key
added later is ignored by a script that does not know it.

**Lines by role.** The answer's `lines` are already on one shared `x` axis (each
`x` has a short and a full label), so a template draws and computes nothing. Each
line carries `metric`, `role`, `points` aligned to `x` (a line that ends early has
nulls after its end), `running` and, where it was left out, `withheld` with its
reason.
- `role` is one of `actual`, `compare`, `plan`, `target`, `earlier` (one per
  calendar year, with `year`) or `second` (another metric of the block, drawn with
  it). Every line also carries its `name` ("Target", "Last year", "2025", the
  second metric's short name) and `unit`, and every point and `x` its value as
  `{value, short, full}`, so the legend and the small heading are made by the core
  from the answer and no template writes a name or formats a number. A role says what a line is, so a plan is dashed because it is a plan. The set
  only grows; a template treats a role it does not know as `second`.
- `running` is a fact on the line: true when its unfinished end continues the line
  (a cumulative), false for a step, whose unfinished point stands alone. A template
  never infers it.
- A point is unfinished when `complete` is false; `to_date` and `days_covered` say
  how far. The last full month is the last point with `complete: true`.
- `gap` on a point is the plan's gap, counted only where a plan exists.

**Several metrics in one block.** The answer always carries every metric of the
block, each its own lines. Whether they draw in one picture is the page's setting
`together` on the template (`settings: {together: true}`): the host reads it and
offers the metric switch only when it is false, and `Anfra.block.chosen.metric`
says which one is picked then. A template draws every line it is given when
`together` is true and the chosen metric's lines otherwise. The setting is the
page's choice; the contract never decides it.

**Cost.** Points, comparison, plan and years read the same fact once per grouped
step. Cumulative, gap and alignment are worked out in the core from those rows, not
queried, so a running total with a comparison and a plan costs the page no extra
query over a plain trend with a comparison.

**The `steps` contract** (a waterfall) likewise carries `parts` for each step: rows
with a `where` on the step's terms, `only` for a subset of its metrics and `neutral`
for a part that is neither better nor worse, and a last "other" row so the parts
always add up to the step.

The template side of all this is marks: the lines, the dotted plan, the unfinished
mark, a label on the last point, the parts table.

**Built so far** (PR 912, step 0): `mb.metric(name)` gives every drawn block, a free
`custom` block's own datasets included, the meaning of its metrics with no new line
in a page file; a name the reader may not see answers `undefined`, a drawing may
look up at most 100 names, and the formula, the AQL, owners and policy tags are
never given. It needs a security review because it hands definitions into the frame.

**The smallest first step of column c is `reads` on a `custom` block** (step 7),
answered as `Anfra.block.reads.<name>` in the shape of the table's `columns[]`
(heading, `format`, `unit`, `adds_up`, `direction`, tags) plus `rows`, `complete`,
`left_out` and `totals`. Its columns carry their meaning from step 0, so `reads`
repeats none of it. A block with no `reads` keeps its own queries, as today.

```yaml
- custom:
    script: stock_runway
    reads:
      stock:
        explore: "explore { dimensions { item: stock.item, day: stock.day } measures { on_hand: units_on_hand } }"
        key: item
        date: {field: day, step: day}
        window: {ends_on: stock.last_loaded_day, days: 90}   # the one dependent range
```

A drawn block never runs a query of its own, so the page's one planned read
carries it, as the reader, with row rules, masks and the audit.

### Part 6 (column c): inputs, one calculation, answers

A block declares its inputs, one pure calculation and its named answers; the core
draws the fields and keeps what was typed, finds the best, the tipping point and
the differences, and writes the formats, hover, CSV, Markdown and agent text.

**The calculation** is `blocks/<name>.calc.js`, its own file, a plain function
of `(inputs, reads)` that returns named answers: no page, no clock, no network.
It also exports `describe(reads)`, which says which keys exist (one per market,
shift or limit), their labels, limits and start and today values, and `examples`,
cases with the answers expected. The same file runs in two places: in the
frame's sandbox on the screen and for an export, and in an isolated WASM
JavaScript engine with no globals and a memory and time cap, for `mb check`, for
searches and for agents. It never runs in the CLI's or the API's own interpreter.
Engines differ in the last bits of a `Math.exp`, so answers are rounded to their
declared decimals and an example must pass on both.

**Inputs** in YAML (`number`, `choice`, `per:` a key name, `sum:` keys add to a
total, `reset_by:`, `start:` a value or `{metric: name}`); a start the reader may
not see is empty and says so, never a placeholder holding the number.
**Answers** have a label, a `unit` and `better: lower|higher|neither`, like a
metric, so format, "less than today", hover and the CSV come from the core.
`best: {over: held, minimize: cost}` is searched by the core on the input's grid
(a tie goes to the smaller value; a grid over 5,000 points is refused).
`breakeven: {input: price, answer: cost, against: today}` is the value of the
input where "yours" costs the same as today, written as a sentence by the core.

**States.** Every answer is shown for `today`, `best` and `yours`. An answer may be
`{none: "too_little_use", fix: [price]}`: a reason declared in YAML with
`{param}` text, drawn by the core, never a zero, empty in the CSV with its reason,
and the fields it names are marked for the reader to fill.

**Memory.** Working values stay in the browser tab and never in the address. A
shared link names a saved scenario: `scenario=<id>`. Saving goes through a
declared action and record (`edit: own`), holding inputs, answers and the date of
the data, in one new record field type, `data` (JSON the core writes, at most
20,000 characters, checked against the declaration). Whoever opens the link is
checked by the record's policy; the core calculates again and says what moved
since it was saved. No value is saved to the server before the reader saves.

**Agents and exports** take values as they take filters:
`input.<script>.<name>[.<key>]`, in a body and never an address. The calculation is
pure, so `get_page` can state the answers for the values given.

`mb check` refuses: an unknown type or name, a start that is out of range or a
metric the reader cannot see, a grid too wide, a calculation that reads a global,
returns a non-number or is not the same twice, an example that fails, and a script
that reads an input the block does not declare.

## Inventory

`2026-12-20-drawn-blocks-inventory.md` lists, per block, what the built-in
block does and what its drawing gets today. Each stage closes its blocks' rows.
