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
- `mb.tone(metric, change)`: better, worse or neither, from the metric's
  direction, and the token that colours it.
- `mb.tip(element, read)`: the block's own hover, tap and focus box, so every
  drawing's numbers open the same way and a project keeps no copy of the code.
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
- **Hover never leaves the frame.** `mb.tip` and `mb.format` run inside the
  frame, so pointing at marks costs no message to the host.
- **Off screen, not drawn.** A frame starts its script when it comes near the
  viewport, at the height it will take, so a long page draws what the reader
  sees first. An export and Present draw everything.
- **Budgets the tests enforce.** Each template draws its block's largest
  answer (1,000 table rows, 120 trend points, 2,000 map points) within its
  budget: first marks in 50 ms after its data, a redraw on new data in 16 ms,
  no layout read inside a draw loop, nothing sent to the host on hover. The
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

## Delivery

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

## Acceptance

- Every feature the inventory lists for a block works on its drawing, or the
  spec names why not.
- No drawn path builds its own query, switch or notice.
- A drawn block in an export, Present and a person's space shows what the
  screen shows.
- The sample shop has one drawn block of each kind, passing the same tests as
  its built-in twin.
- The contract tests draw every kind with scripts written against the previous
  contract, and pass.

## Inventory

`2026-12-20-drawn-blocks-inventory.md` lists, per block, what the built-in
block does and what its drawing gets today. Each stage closes its blocks' rows.
