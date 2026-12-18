# Rows that fold out in a table

A reader opens a row of a table, such as a venue type, and sees that row's
values of a finer dimension, such as its sub types, with the same columns. The
parent's number stays the metric's own governed number; the parts are read
only when a row is opened.

Status: 18 December 2026. Corrected the same day after the two kinds of finer
level (F3) were measured on the pinned anfra; "What was measured" lists what
changed. Slice 1 builds the key, its checks, the read and the screen. Slice 2
builds the plan, the exports and the other clients.

Pictures, drawn from the shared tokens and the kit's table rules with invented
venue data (a drawing, not a running screen):

| | Light | Dark |
|---|---|---|
| 1280, one row open | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-1280-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-1280-dark.png) |
| 1280, the four states | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-1280-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-1280-dark.png) |
| 375, one row open | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-375-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-375-dark.png) |
| 375, the four states | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-375-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-375-dark.png) |

The pictures came before the corrections. Where they and the text differ, the
text holds: a difference and an overlap are one sentence each, with no row of
their own. The last pair draws the kind of finer level where one venue sits in
several parts.

| | Light | Dark |
|---|---|---|
| 1280, parts that overlap | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-several-1280-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-several-1280-dark.png) |
| 375, parts that overlap | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-several-375-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-several-375-dark.png) |

## What exists, and what this adds

The `table` block takes `rows` as one dimension, or as a list of 2 to 6 that
the reader switches between with buttons: one regrouping at a time, never
nested. `kpi_tiles` has `breakdown`, which unfolds a tile behind a button and
reads nothing until it is pressed. Goals folds a goal into its split on the
same terms and says in a footer whether the parts add up. `profit_and_loss`
nests lines, but its lines are metrics. Nothing folds a table row into a second
dimension. This adds that, on the existing block, with one key.

Established products draw it the same way: a chevron before the row's label,
parts indented under it, the total kept apart at the foot (Square's item
reports and AirOps' page lists on Mobbin). The chevron is the one control, and
a click elsewhere on the row keeps doing what it did.

## The page file

```yaml
- table:
    rows: dim_venues.venue_type
    breakdown: dim_venues.venue_sub_type
    columns: [visits, {metric: visits, change: percent}, active_members, average_rating]
```

### F1. The key is `breakdown`

`kpi_tiles` already uses `breakdown` for "this unfolds into", `mb check` already
refuses `pages.breakdown_not_offered` for it, and the kit's button is "Show
breakdowns". A second word (`within`, `then`, `under`) would give agents two
words for one idea. The grammar differs on purpose and the difference is small:
a tile holds one metric, so its `breakdown` is a name that
`semantic/metric_values.yml` resolves; a table's columns span metrics and its
`rows` already takes `model.field`, so its `breakdown` takes `model.field` too.

### F2. One extra level, no more

A part cannot be opened again. Each level multiplies the rows read, the
indentation on a phone and the cases of adding up, and a third level is a
different thing: a tree the reader navigates, which an entity page behind
`link` already is. If a project needs three levels it uses two tables, or
`link` from the part's own page. Nothing in the key prevents a later `depth`.

### F3. Two kinds of finer dimension, worked out and never declared

A finer dimension relates to the rows in one of two ways, and the table must
treat them differently. `mb check` works out which from the relationships, the
page file does not say, and the key stays `breakdown` for both.

| Kind | What it means | Example | Parts |
|---|---|---|---|
| `one` | Each row of the parent's model has exactly one value of the finer dimension: it sits on the row's own model, or is reached by active many-to-one joins. | A venue has one sub type. | Partition the parent. For an additive metric they add up to it. |
| `several` | A row can have several values: the finer dimension is reached through one one-to-many join from the row's model. | A venue has a sauna and a steam room, so it counts under both. | Overlap. They can add up to more than the parent, and the table never claims otherwise. |

The proof is the one `pages.table_dataset` already runs
(`TableBreakdowns.splits`), over the pair (parent, part):

- **`one`** is the existing proof: the metric's facts reach both dimensions
  through active many-to-one joins, so every fact row has one value of each.
  It does not demand a hierarchy: "venue type, then city" is `one` as well, and
  adds up as "venue type, then sub type" does.
- **`several`** is new. The metric's facts still reach the parent through
  many-to-one joins. Exactly one declared, active join of one column leads from
  a bridge model many-to-one to the parent's model, and the finer dimension is
  on the bridge or on a model the bridge reaches many-to-one, such as a table
  of tags. Each part then reads as the metric filtered to that value, which is
  what a reader opening "Sauna" expects. Four things break that and are
  refused, each measured:
  - The bridge's join is written `'one_way'`. anfra then repeats the parent's
    own number in every part, with no error.
  - The metric is read on one day: a latest date, a balance on a calendar's last
    day, or a daily total. Over the bridge each part reads every day.
  - The metric itself changes a join its parts are read through with
    `with_relationships`, or leaves the finer dimension out with `of_all`.
  - The finer dimension shares a second model with the facts, such as a bridge
    with a date of its own on the calendar the facts are dated on. A filter on
    that calendar, such as the page's period, then hides every part whose own
    date lies outside it, whichever way the join is written. Measured: a venue
    with two visits in the period lost the facility added after it.
- Anything else is refused, with the code that says why (below).

`mb build` resolves the kind into the built page, as it resolves a tile's
breakdown from `metric_values.yml`, so the web block never guesses:
`breakdown: {by, kind}`. Every metric column must be of one kind: a table with
both has no one true sentence about its parts. The screen says "by sub type"
from the dimension's own words.

What the table shows for each kind is in F9 and F10.

### F4. With `rows` as a list of splits

`breakdown` belongs to one dimension, as `label` and `link` do, so it goes in
the entry of `rows` it opens:

```yaml
rows:
  - {dimension: dim_venues.venue_type, breakdown: dim_venues.venue_sub_type, button: Type}
  - {dimension: dim_venues.city}
```

A split with no `breakdown` has no carets. `breakdown` at the table's own level
beside a list is refused with `pages.table_splits`, the code every other
split-owned key already gets, and its suggestion says to move it into the
entry. `table_splits()` gains `breakdown` in `SPLIT_KEYS` and nothing else
about splits changes. Switching split closes every open row: the open rows
were rows of the other dimension.

### F5. How it combines with the rest of the table

| Key or column | With `breakdown` |
|---|---|
| `label` | Names the parent only. A part shows its own value, as the query returns it. |
| `link` | Opens the parent's page. A part has no link: the page's parameter names the parent dimension, and a click on a part would open the wrong entity. |
| `sort`, the sort buttons | Order the parents. Each parent's parts follow in the same column and direction. A sort by the first column orders parts by their value. |
| `totals: all` or `rows` | Unchanged. The Total row is of the parents and never takes a part into account, so nothing is counted twice. |
| `change` columns | Parts show their change on the comparison period, read in the same opened read. |
| `where` columns | The part's number is limited the same way. |
| Search, paging | Search and paging count and filter parents. A parent's parts stay with it, and a page break never separates them. The row count reads "4 venue types". |
| Several datasets in `columns` | Refused in this version (`pages.table_breakdown_unsupported`, field `columns`). Another dataset's columns are joined on one key, and a part needs two. A later version can lift this. |
| `segments`, `actions`, `draw`, a record column | Refused (`pages.table_breakdown_unsupported`). These belong to a row that is one entity. A part is not one. |
| `period: false` | Allowed. The parts read the same days as the parents. |

These refusals keep the page file short: a table either folds, or has the
entity features, never half of each.

### Refusals of `mb check`

Every refusal carries the stable `code`, `field`, `value`, `rule` and a
`suggestion` that passes, as everywhere.

| Code | When | Suggestion |
|---|---|---|
| `pages.table_breakdown_dataset` | A metric column cannot be proved to split by the rows and by the finer dimension: no path, or one of the four cases above. Its `value` is the join, function or token that stopped the proof. Also when the columns are of two kinds. | A form that passes. |
| `pages.table_breakdown_fan_out` | More than one many-to-one join leads from the finer dimension to the rows' model, so the parts have no one meaning, or that join is not one column equal to one column. | Name a dimension one join from the rows' model. |
| `pages.table_breakdown_same` | `breakdown` is the table's own `rows`, or a split's. | Name a different dimension. |
| `pages.table_breakdown_unsupported` | `segments`, `actions`, `draw`, a record column or a metric of another dataset than the table's beside `breakdown`, or no metric column. Its `field` is the key or the column. | Remove it, or leave `breakdown` out. |
| `pages.table_splits` (existing) | `breakdown` at the table's level beside a list of splits. | Move it into the entry of `rows` it opens. |
| `pages.unknown_dimension` (existing) | `breakdown` names no dimension, or one outside the rows' dataset. | The nearest name. |

No uniqueness test is asked for. anfra groups the bridge by key and value before
it joins it, so a venue written twice with the same facility counts once.

`mb check` runs the proof once per table whether or not any reader opens a row.
PR #775 has merged: it widened `table_breakdowns.py` to accept pinned values,
calendar balances and case dimensions. Slice 1 builds on that proof, so the
widened rules apply to parts with no second copy of them.

## The read

### F6. Parts are read when a row opens, never planned

A closed table costs the page exactly what it costs today: no query is added to
the page read, none counts against the cap of 40, and `mb check` counts none. The
first time a reader opens a row of a table, the browser sends one read for
that table's parts, as `kpi_tiles` sends a breakdown's. It goes through
`POST /api/v1/query`, so it is decided by Cerbos and written to `audit_event`
like any data request (rule 5), and it spends the reader's own query allowance
as one page read.

The read is the main table query with the part added as a second dimension and
the period as its filter:

```
explore { dimensions { venue_type: dim_venues.venue_type, venue_sub_type: dim_venues.venue_sub_type }
          measures { visits: visits, ... } filters { <the table's period filter> } }
```

A table that shows a `change` column adds one more query, the same grouping over
the comparison period, as it does today beside the main query. So one opened
table reads one query, or two with a change.

A `several` level reads the same query.

The part read carries the page's filters, the entity parameter and the table's
own `where` columns exactly as the main query does.

### F7. One read for every parent, not one per opened row

The read is not narrowed to the row that was clicked: it returns the parts of
every parent, and later opens, "Open all" and a reload that reopens rows cost
nothing more.

| | One read for every parent | One read per opened row |
|---|---|---|
| Queries a reader can cause | at most 1 (2 with a change) per table | one per row opened: ten clicks, ten queries |
| Work for the warehouse | one scan of the fact, grouped by two dimensions | one scan per row, each with a filter on the parent |
| Rows read | up to parents times parts, cut at the table's 50,000 | only the opened parents' parts |
| First open | waits for every parent's parts | waits for one parent's |
| Every later open, "Open all", Markdown, CSV | already there | one more query each |
| Filter value sent to the server | none | the parent value, a literal that audit would have to carry and a masked parent would have to refuse |

One read for every parent bounds what a click can spend, which a page of tables
a reader taps through needs, and it sends no parent value to the server.

A read that reaches its limit, 50,000 rows or 2,000 on the public demo, shows no
parts at all: "There are too many parts by sub type to read at once. Narrow the
period or a filter." Which parents such a read holds whole cannot be told, and a
partial list is never shown as whole.

### F8. The plan names it, the address keeps it

In slice 2, `mb pages plan --json` lists the part reads beside the planned
queries, so an agent sees all that a page can ask:

```json
{"queries": 14, "opens": [
  {"block": "sections.0.blocks.1", "part": "table_breakdown", "dataset": "venues",
   "aql": "explore { ... }", "runs": "when a row is opened", "counted": false}]}
```

`opens` is empty for a page with no `breakdown`. A change column adds the
`table_breakdown_comparison` part. The cap of 40 stays the cap of the page read,
and `opens` is reported so nobody has to wonder.

Open rows are kept in the address, under the table's own place like its search
and sort, so a link reopens the same rows:

- `<table>.open` repeats once per open parent, holding the parent's row key
  (at most 50);
- `<table>.openall=1` opens every parent and lists none, and `<table>.closed`
  then holds the ones closed again (at most 50).

A row whose key is blank or a moment opens, but is not kept in the address (the
same rows `rowFilters` already cannot name). A key that no longer exists in the
answer is ignored. `otherPageSearch` already strips `table.` keys from links to
other pages, so an open row never leaks into another page.

The browser keeps the part read beside the table's own answer, under a key that
names the page read it belongs to. A new page read drops both together. One gap
stays: data published between the page read and the first opened row gives parts
newer than their parent until the page reads again, and the table then says
they do not add up. A query's answer carries no data version today; with one, the
table could say "New data has arrived" instead.

## Adding up

One rule from the product binds this: a split is named parts that add up to one
named total. A parent's number is the metric's own governed value for that
parent, never a sum of its parts. For an additive metric the parts must add up
to it, and where they do not the table says so.

### F9. What a part shows: the kind of the finer level, and the kind of the metric

Two things decide what the table may say, and they are independent. The kind of
the finer level (`one` or `several`, F3) says whether the parts partition the
parent. The metric's `rollup:` tag, which its descriptor already carries, says
whether its numbers add. No descriptor changes, and the table claims nothing
for a metric without the tag.

| Finer level | Metric | The table says |
|---|---|---|
| `one` | `rollup:sum` | Nothing while the parts add up. Where they do not, F10. |
| `one` | `rollup:distinct` | "Parts by sub type overlap in Members: they can add up to more than Gym." |
| `one` | Any other: a rate, an average, a balance | Nothing. No one expects it to add. |
| `several` | Every metric | "Parts by facility overlap: they can add up to more than Gym." No check, no share and no total of the parts. |

Every part shows the metric's own value for that part, whatever the kind.

The note names no entity. It uses the words already on the screen: the finer
dimension's, the row's value and the column's heading. So it needs no singular
and no page-level override, and reads right whatever the models are called.

### F10. When the parts of a `one` level do not add up

For a `one` level and a `rollup:sum` column the table compares, per parent, the
sum of the parts with the parent's number. Whole numbers and decimals are added
exactly, and a floating-point number may be off by its own rounding. Equal shows
nothing. Different shows one line under the parts, in ink weight 600 with a
warning icon: "Does not add up: the parts make 8,558 in Visits, not 9,870." It
states both numbers and names no cause, since a publish between two reads (F8)
can do it as well as a join that repeats rows. Where the column's format would
round both to the same text, they are written whole.

- **A part with no value** (null or an empty text) is one part, named as the pivot
  names it: "No value". It adds up like any part.
- **A parent with one part** shows it. **A parent with none** shows "No parts by
  sub type in this period."

The difference is computed from two numbers the reader may already see, so it
tells them nothing the parent and the parts do not.

A `several` level never reaches this section: it makes no claim of adding up,
so there is nothing to contradict.

## Access

Every case below holds because the part read is an ordinary query through the
same service as the table's own rows. It adds no route, no action and no way
around a mask or a row rule, and its query holds no parent value. The address of
the page does, for an open row, as it does for a search or a filter today.

| Case | What the open row shows | Why nothing leaks |
|---|---|---|
| The finer dimension is masked with a hash for the reader | The parts, named by their hash (`h_` and 16 hex characters), ordered by what is shown | A hash already tells everyone how many distinct values exist, since a tag with `aggregates: allowed` lets any query count them. A tag that does not allow it refuses the grouping, and that is the next row. |
| Masked another way (`null`, `deny`, `constant`, `last4`, `year`, `round`) or `aggregates` is not `allowed` | One line in the parts' place: the service's own refusal. No parts, no note, no count. | The service refuses with `masked_field_use`, `masked_field_denied` or `masked_field_filter`, and the table shows only that. A part row would be a count, a difference would be a total. |
| The dataset has a row rule | The parts of the rows the reader may see, and nothing else | The part read carries the same rule through the same plan checker as the parent read. A part whose rows are all hidden has no group, so it looks like a part that never existed. A plan the checker cannot prove is refused by the service; the open row shows the refusal and never half the parts. The checker accepts many-to-one joins only, so a `several` level is refused to every reader with a row rule. `mb check` cannot know a reader's rules, so this is a runtime state, not a refusal at check time. |
| A metric the reader may not see | An empty column in the parts as in the parents | The read leaves the metric out of the query as the table's own read does (`layout.withheld`). The sentence under the parts never names it. |
| The reader may not query the dataset | No table, so no caret | Nothing was added. |
| The anonymous demo | Opens like any reader, inside the same cap on rows | The same cap applies to the part read (`ANONYMOUS_TABLE_ROWS`), and the same masks. |
| An admin viewing as another person | The parts that person would see, read only | The viewing read already stands in for the person. |

The order of parts is set in the browser on shown values, never by the server
on stored ones.

The audit has one `audit_event` row per part read, the same row a query
writes, with the dataset, the metrics and the query's hash. The parent is not
named, because it is not sent.

A person who sets the page's `breakdown` on a dimension that carries a policy
tag gets the tag's guidance in `mb tags show`, which already says to tag every
column that points to a person: a finer dimension can name a person through a
small group, and the tag is the remedy, as it is for any list.

## Every other client

The same table, opened where the address says, gives the same content:

- **`get_page` and the Markdown export:** one table. Each opened parent row is
  followed by its part rows. A new column after the first, headed with the
  finer dimension's words ("Sub type"), is empty on parent rows and holds the
  part's value on part rows. What the table says of the parts follows as a quoted line
  under the table, naming its parent, and a difference carries
  `table_breakdown_mismatch`. One table over one table per parent because it is
  one result an agent can read as rows, indentation in a Markdown table is lost
  in many renderers, and a column says the level in words. Closed rows give the table that exists today, byte for byte.
- **CSV:** what the screen shows. Columns: the rows' dimension, the finer
  dimension, the metrics, then `level`, present only when at least one row is
  open: `parent`, `part` (a part of a `one` level) or `overlapping_part` (a part
  of a `several` level, so a sum over them is never mistaken for the whole). A
  parent row has an empty cell for the finer dimension.
- **PDF, PowerPoint and PNG previews:** closed, unless the address says
  otherwise, as for a table's split today. They print the opened rows as the
  screen does: indented rows in a table, a Total row last. `mb page export
  --filter table.<name>.open=Gym` and `--filter table.<name>.openall=1` open
  the same rows, the way `--filter table.<name>.by=` chooses a split.
- **`mb blocks list --json`:** the table's inputs list `breakdown`, with its
  refusal codes and the address keys above. The project's `AGENTS.md` managed
  block gets the same text, written for an agent taking over a project.
- **`mb pages plan`:** `opens`, above.

## The drawing

Read with the pictures.

- **The caret.** A chevron before the row's label in the first column, a button
  of its own with a 28 pixel target on a screen and 44 on a phone. Closed points
  right, open points down. Its label is "Show Gym by sub type" and "Hide Gym by
  sub type", and it carries `aria-expanded` and `aria-controls`. It is not the
  title: a row with `link` keeps its whole-row click and its link; only the
  caret opens. A button above the table, "Open all" and "Close all", sits with
  the split buttons.
- **The parts.** In the table: a sunken ground a step apart from the surface, the
  label indented 30 pixels under the parent's, a thin rule down the left edge,
  weight 400 against the parent's 500, ink-2 against ink. The same columns, the
  same alignment, the same number formats and the same change colours. The Total
  row stays last and keeps its weight. All of it from `--` tokens, no literal.
- **Structure for assistive technology.** The parts are their own `tbody`
  (`role="rowgroup"`, `aria-label="Gym, by sub type"`) after the parent's, as
  `DataGroup` already writes groups. The caret's `aria-controls` names it.
  Loading, a refusal, a failed read and a cut one are announced once for the
  table through a polite live region, however many rows are open. The keyboard
  model is the disclosure pattern: Tab to the caret, Enter or Space toggles, focus stays on it. There is no arrow-key tree
  model: this is a table, not a tree widget, and the page already has a Tab order
  that readers know.
- **Phone, below 1024.** A table is already a card per row. A parent card gains
  the caret in its title row, a 44 pixel high target. Opened, the parent's part
  cards sit inside it, indented 20 pixels under a rule, each a smaller card with
  the same values. The sentences sit under the part cards. Nothing scrolls sideways, as the pictures show at 375.
- **Loading** is one line under the row. **A refusal** is one line in
  the parts' place, and a read that failed has a "Try again" beside it.
- **A table that is reflowed to cards because it has no room** (`give`) shows the
  parts as cards the same way.

Every one of these is drawn at 1280 and 375, light and dark.

## Where else a finer level could unfold

Not in this change, so the key now does not block them: `kpi_tiles` accepting
`breakdown: model.field` beside its short names, so a tile unfolds a second
level from its own breakdown; the map's category legend opening a category into
its finer values; and `pivot` rows folding into their finer rows (a pivot
already holds two dimensions, so a finer row level is a third). They would reuse
the same read and the same sentences, and none needs a change to what is decided
here. Lifting the one-dataset limit (a part read
joined on two keys) and a `depth` beyond one are the two likeliest next steps.

## Upgrade note

No existing page reads differently. A table without `breakdown` takes none of
the new code paths: no caret, no extra query, no extra address key, the same
Markdown and CSV bytes. `table_splits()` returns the same dicts for every
existing page, because `breakdown` is read only when present. The existing
table tests (`table.test.tsx`, `splits.test.tsx`, `data.test.ts`, the
prover's `test_table_*` files and the page-markdown table cases) run
unchanged and must pass unedited; slice 2 adds a test that a page file with no
`breakdown` produces the same plan, answer and Markdown as before.

## What was measured

On the pinned anfra with a small set of venues in DuckDB, 18 December 2026. The
test that keeps it true is
`apps/cli/tests/semantic_rules/test_table_breakdown_kinds_against_anfra.py`: for
every form `mb check` accepts, each part equals the metric narrowed to the row
and that value.

- **Right over a bridge:** counts, distinct counts, averages, ratios, a filter
  on past days, a role join, `group` and `unique` pipelines, `of_all` of another
  field, and a table of tags behind the bridge, where two tags of one group
  count a venue once.
- **A repeated pair changes nothing,** so the uniqueness refusal of the first
  draft is gone, and with it the read of the dbt manifest.
- **Wrong, and refused:** a one-way bridge (4 in every part where 3 is right), a
  latest date and a balance on a calendar's last day (3 where 1 is right).

## Delivery

1. **The key, its checks, the read and the screen.** The prover's `part_kind`,
   the refusal codes, `breakdown` in the built page,
   `packages/charts/src/table-breakdown.ts`, the table block with its address
   keys and states, and the card form. Security tests for a masked finer
   dimension, a masked row key, a withheld metric, the page's filters and entity,
   and the anonymous cap. Exports show the rows closed.
2. **Every other client.** `opens` in `mb pages plan`, the Markdown, `get_page`
   and CSV of opened rows, the PDF, PowerPoint and PNG previews, and
   `mb page export --filter table.<name>.open=`.

Each slice ends with shots through the real api at 1280 and 375 in both themes.
The change touches the page read, so each gets a security review.

## Decided

1. **The key** is `breakdown`: one word for one idea across `kpi_tiles` and
   `table`.
2. **Any dimension the facts reach,** not a strict hierarchy. The semantic layer
   has no word for one, and the kind (`one` or `several`) is worked out.
3. **One read for every parent,** not one per opened row.
4. **One dataset** in this version. The refusal says what to change.
5. **A difference is one sentence** with both numbers, and an overlap is one
   sentence. A read that is cut shows no parts.
6. **No link on a part.** It has no page of its own.
7. **`rollup:` says whether parts add,** so no metric descriptor changes.
8. **The note names no entity,** only words already on the screen.
9. **No uniqueness proof** for a `several` level.
