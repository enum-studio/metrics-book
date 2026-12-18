# Rows that fold out in a table

A reader opens a row of a table, such as a venue type, and sees that row's
values of a finer dimension, such as its sub types, with the same columns. The
parent's number stays the metric's own governed number; the parts are read
only when a row is opened.

Status: draft for review, 18 December 2026. Nothing is built. This is step 1
of two: the design, the refusals and the pictures. Step 2 builds it in the
slices of "Delivery".

Pictures, drawn from the shared tokens and the kit's table rules with invented
venue data (a drawing, not a running screen):

| | Light | Dark |
|---|---|---|
| 1280, one row open | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-1280-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-1280-dark.png) |
| 1280, the four states | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-1280-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-1280-dark.png) |
| 375, one row open | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-375-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-375-dark.png) |
| 375, the four states | [light](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-375-light.png) | [dark](../assets/specs/2026-12-18-table-fold-out-rows/fold-out-states-375-dark.png) |

The states are loading (Gym), parts that fall short (Pool), a refused child
dimension (Beach club) and a parent with no parts (Spa).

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

### F3. Any dimension that splits every column

The finer dimension need not be a strict child of `rows`. Grouping by (parent,
part) is a valid partition for any dimension that splits the metric, and "venue
type, then city" adds up exactly as "venue type, then sub type" does. `mb check`
proves the split (below) and does not demand a hierarchy, which the semantic
layer has no word for. The screen says "by sub type", from the dimension's own
words.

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
| Several datasets in `columns` | Refused in this version (`pages.table_breakdown_unsupported`, field `columns`). Another dataset's columns are joined on one key, and a part needs two. Slice 3 can lift this. |
| `segments`, `actions`, `draw`, a record column | Refused (`pages.table_breakdown_unsupported`). These belong to a row that is one entity. A part is not one. |
| `period: false` | Allowed. The parts read the same days as the parents. |

These refusals keep the page file short: a table either folds, or has the
entity features, never half of each.

### Refusals of `mb check`

Every refusal carries the stable `code`, `field`, `value`, `rule` and a
`suggestion` that passes, as everywhere.

| Code | When | Suggestion |
|---|---|---|
| `pages.table_breakdown_dataset` | A metric column does not split by the finer dimension. Proved by `TableBreakdowns.splits(dataset, metric, ...)`, the prover `pages.table_dataset` already uses, over the pair (parent, part) instead of the parent alone. | Name a dimension the metric's facts reach through active many-to-one relationships, or drop the column. |
| `pages.table_breakdown_same` | `breakdown` is the table's own `rows`, or a split's. | Name a different dimension. |
| `pages.table_breakdown_unsupported` | `segments`, `actions`, `draw`, a record column or a column of a second dataset beside `breakdown`. Its `field` is the key or the column. | Remove it, or leave `breakdown` out. |
| `pages.table_splits` (existing) | `breakdown` at the table's level beside a list of splits. | Move it into the entry of `rows` it opens. |
| `pages.unknown_dimension` (existing) | `breakdown` names no dimension, or one outside the rows' dataset. | The nearest name. |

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

The recommendation is one read for every parent: it bounds what a click can
spend, which a page of tables a reader taps through needs, and it sends no
parent value to the server. Slice 1 measures the two-dimension query against the
ecommerce sample on a test VM before the choice is final; the argument above
rests on counting queries, not on timings.

If the answer is cut at 50,000 rows, it is ordered by the parent's key and then
the part, so every visit keeps the same rows. Every parent from the cut onward
says "These sub types could not all be read", and never shows a partial list as
whole. Parents before the cut are complete.

### F8. The plan names it, the address keeps it

`mb pages plan --json` lists the part reads beside the planned queries, so an
agent sees all that a page can ask:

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
- `<table>.openall=1` opens every parent and lists none.

A row whose key is blank or a moment opens, but is not kept in the address (the
same rows `rowFilters` already cannot name). A key that no longer exists in the
answer is ignored. `otherPageSearch` already strips `table.` keys from links to
other pages, so an open row never leaks into another page.

The browser keeps the part read in the answer cache under the same key as the
table plus `breakdown`, so a reload within the fresh window asks nothing, and a
new generation (`x-mb-generation`) drops it with every other answer.

## Adding up

One rule from the product binds this: a split is named parts that add up to one
named total. A parent's number is the metric's own governed value for that
parent, never a sum of its parts. For an additive metric the parts must add up
to it, and where they do not the table says so.

### F9. What a part shows, by the kind of the metric

The kind comes from the planner behind "rows behind a number" (R1,
`metric-rows-plan.ts`), which already tells a sum or count from a distinct
count and a ratio. The page's metric descriptors gain `parts: "add" | "overlap" |
"own"`.

| Metric | Part shows | The table says |
|---|---|---|
| Sum, or sums over one model (`add`) | the metric's own value for that part | Nothing while the parts add up exactly. A part row `Not shown` and a sentence when they fall short; a sentence when they exceed. |
| Count (`add`) | as a sum | as a sum |
| Distinct count (`overlap`) | the metric's own value for that part | One sentence under the parts: a thing counts once in each part, so the parts can add up to more than the parent. |
| Ratio, average, median, smallest, largest, share of total, latest day, running total, change on a period (`own`) | the metric's own value for that part, never added | Nothing. No one expects a rate to add. |

A metric whose definition the planner cannot read is `own`. The table never
claims more than it can prove.

The sentence under the parts names only columns that are visible to the reader,
and says "Visits" and "Active members" in the page's headings.

### F10. When the parts fall short

For an `add` column the table compares, per parent and exactly (the values are
decimal text; no floating point), the sum of the parts it holds with the
parent's number.

- They are equal: nothing is shown.
- The parts hold less: a row `Not shown` follows the parts, with the difference
  in each `add` column and nothing in the others, and a sentence under it: "The
  2 sub types shown add up to 8,558 of 9,870 visits; the rest are not shown."
  The reasons it can happen are a cut read, a part the service withheld, and the
  parts the reader may not see. The row never says which.
- The parts hold more: no row; the sentence says "These add up to more than the
  total", and the rows stay. `mb check` proves the dimension splits the metric,
  so this means a join repeated rows. It is shown rather than hidden so a person
  sees it.

The difference is computed from two numbers the reader may already see, so it
tells them nothing the parent and the parts do not.

Two further cases:

- A part with no value (null or an empty text) is one part, named as the pivot
  names it: "No value". It adds up like any part.
- A parent whose only part is "No value" shows that part. It is true and it
  costs one row. A parent with no part at all, because no fact has it in the
  period, shows "Spa has no sub types in this period." once the read answered,
  and its caret turns inert (greyed, `aria-disabled`) without moving the layout.
  The carets of a closed table are never inert: a closed table has read
  nothing, so it cannot know.

## Access

Every case below holds because the part read is an ordinary query through the
same service as the table's own rows. It adds no route, no action and no way
around a mask or a row rule, and it never sends a parent value to the server.

| Case | What the open row shows | Why nothing leaks |
|---|---|---|
| The finer dimension is masked with a hash for the reader | The parts, named by their hash (`h_` and 16 hex characters), ordered by what is shown | A hash already tells everyone how many distinct values exist, since a tag with `aggregates: allowed` lets any query count them. A tag that does not allow it refuses the grouping, and that is the next row. |
| Masked another way (`null`, `deny`, `constant`, `last4`, `year`, `round`) or `aggregates` is not `allowed` | One line in the parts' place: "Sub type is hidden from you", the tag's name as a withheld column gives it. No parts, no `Not shown`, no count. | The service refuses with `masked_field_use`, `masked_field_denied` or `masked_field_filter`, and the table shows only that. A part row would be a count, a difference would be a total. |
| The dataset has a row rule | The parts of the rows the reader may see, and nothing else | The part read carries the same rule through the same plan checker as the parent read. A part whose rows are all hidden has no group, so it looks like a part that never existed. A dimension the checker cannot prove (a join that is not many-to-one on one column) is refused by the service; the open row shows the refusal and never half the parts. |
| A metric the reader may not see | An empty column in the parts as in the parents | The read leaves the metric out of the query as the table's own read does (`layout.withheld`). The sentence under the parts never names it. |
| The reader may not query the dataset | No table, so no caret | Nothing was added. |
| The anonymous demo | Opens like any reader, inside the same cap on rows | The same cap applies to the part read (`ANONYMOUS_TABLE_ROWS`), and the same masks. |
| An admin viewing as another person | The parts that person would see, read only | The viewing read already stands in for the person. |

The order of parts is set in the browser on shown values, never by the server
on stored ones, except for the one case the service itself decides: where a
read is cut, it is ordered by the dimension values the service allows ordering
by, and where either dimension is masked so that ordering would tell, the
service refuses the order and the open row shows the refusal.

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
  part's value on part rows. A `Not shown` part row and the sentences follow the
  parts as quoted lines under the table, naming their parent. One table over
  one table per parent because it is one result an agent can read as rows,
  indentation in a Markdown table is lost in many renderers, and a column says
  the level in words. Closed rows give the table that exists today, byte for byte.
- **CSV:** what the screen shows. Columns: the rows' dimension, the finer
  dimension, the metrics, then `level` with `parent`, `part` or `remainder`,
  present only when at least one row is open. A parent row has an empty cell for
  the finer dimension. The `remainder` row is the `Not shown` row, so a sum over
  the `part` rows alone is never mistaken for the whole.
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
  Opening, loading, a refusal and an empty answer are announced once through a
  polite live region. The keyboard model is the disclosure pattern: Tab to the
  caret, Enter or Space toggles, focus stays on it. There is no arrow-key tree
  model: this is a table, not a tree widget, and the page already has a Tab order
  that readers know.
- **Phone, below 1024.** A table is already a card per row. A parent card gains
  the caret in its title row, a 44 pixel high target. Opened, the parent's part
  cards sit inside it, indented 20 pixels under a rule, each a smaller card with
  the same values. `Not shown` is a part card with only its amounts. The sentences
  sit under the part cards. Nothing scrolls sideways, as the pictures show at 375.
- **Loading** draws the rows as grey bars in the number of parts expected, three
  before the answer says, with `aria-busy`. **A refusal** is one line in
  the parts' place. **A parent with one part** shows that part, with no
  special case. **A parent with none** is described under "When the parts fall short".
- **A table that is reflowed to cards because it has no room** (`give`) shows the
  parts as cards the same way.

Every one of these is drawn at 1280 and 375, light and dark.

## Where else a finer level could unfold

Not in this change, so the key now does not block them: `kpi_tiles` accepting
`breakdown: model.field` beside its short names, so a tile unfolds a second
level from its own breakdown; the map's category legend opening a category into
its finer values; and `pivot` rows folding into their finer rows (a pivot
already holds two dimensions, so a finer row level is a third). They would reuse
the same read, the same `parts` kind and the same sentence, and none needs a
change to what is decided here. Lifting the one-dataset limit (a part read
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

## Delivery

One branch of slices, each reviewable alone, each with its tests beside the
code, run on a test VM by file (`stack/dev/test-vm.sh proof`, one proof per
SHA per host, `pytest -n` with `--dist loadgroup`, no full suite):

1. **The prover and the read.** `table_splits.py` and `table_breakdowns.py`
   (the pair proof), the refusal codes in `pages.py`, `codes.py` and the CLI's
   page help; `partNames.tableBreakdown`, the part query in
   `packages/charts/src/page-queries.ts`, `opens` in `page-plan.ts` and
   `mb pages plan`; the `parts` kind on metric descriptors; the one-query
   measurement against the sample.
2. **The web block.** `apps/web/src/pages/blocks/table/` (`index.tsx`,
   `data.ts`, a new `breakdown.tsx`), the address keys, the states, the card
   form in `data-table.tsx`, and the no-`breakdown` equivalence test.
3. **Exports.** `page-markdown.ts`, the table CSV, the PDF, PowerPoint and PNG
   previews, `mb page export` and `get_page` filters, `mb blocks list`, the
   `AGENTS.md` block.

Tests: `table-breakdown.test.tsx` and `data.test.ts` for the web block and the
read, `page-plan.test.ts` for `opens`, `test_table_breakdown*.py` for the
refusals, and security tests named `*_security_test.*` for the masked child
(each mask kind), a dataset with a row rule, a withheld metric, the anonymous
cap, the audit row, the export of each, and the cut read. Slice 2 ends with a
shot through a running dev stack at 1920, 1280, 768 and 375 in both themes,
with the console read. The change touches the page read, so it gets a security
review before the head is handed over.

## Open questions, with a recommendation each

1. **The key.** `breakdown` (this spec) against `within`. Recommend `breakdown`:
   one word for one idea across `kpi_tiles` and `table`.
2. **A strict hierarchy, or any dimension that splits the metric.** Recommend
   any dimension: the partition holds, and the semantic layer has no word for a
   hierarchy.
3. **One read for every parent, or one per opened row.** Recommend one for every
   parent, subject to the slice 1 measurement.
4. **One dataset only in this version.** Recommend yes. It halves the cases, and
   the refusal says what to change.
5. **A `Not shown` row, or only a sentence, when parts fall short.** Recommend
   the row for `add` columns: it is exact, and a reader sees the gap in the
   column where it is. A sentence alone for `overlap`.
6. **No link on a part.** Recommend none in this version. A part has no page of
   its own unless the project writes one, and then `link` on a second table is the
   way.
7. **A `parts` kind from the rows-behind planner on every descriptor.**
   Recommend it: it reuses one classifier rather than inventing a second.
8. **Order of work.** #775 has merged, so slice 1 can start from main as soon as
   this spec is approved. Recommend building on the widened proof as it is.
