# unique() over a dimension several facts share, 9 December 2026

Status: approved and built. `mb check` warns with
`semantic.unique_source_other_fact`, and
`apps/cli/tests/semantic_rules/test_unique_source_against_anfra.py` proves the
prediction on the pinned image. A `many_to_many` join ranks below every
other. Where only paths through one reach, anfra reads `FROM` the `unique()`
model and walks the fewest joins, the `many_to_many` first in
`relationships:` breaking a tie, and the check follows that walk. A metric
that states a listed dimension's joins as active means to list its rows, and
the check is silent.

## Problem

A metric that averages one fact over a dimension's rows can average over
another fact's rows instead, silently. In anfra 0.25.0,
`unique(dim.column)` broken down by a second dimension lists the pairs of
some fact that links to both. anfra picks the fact with the fewest joins,
then the one listed first in the dataset's `models:`. The fact the metric
reads plays no part, and nothing warns.

Reproduction in ecommerce names. `dim_ecommerce_high_level__dates` and
`dim_ecommerce_high_level__channels` are shared by
`fct_marketing_base__ad_spend` and `fct_orders_base__orders`, as in
`ecommerce_marketing`. paid_search spends on all 30 days of November, k EUR
on day k, and has orders on 26 of them. The metric:

```
unique(dim_ecommerce_high_level__dates.calendar_date)
  | select(x: coalesce(sum(fct_marketing_base__ad_spend.marketing_spend_excl_vat_eur), 0))
  | avg(x)
```

Broken down by `dim_ecommerce_high_level__channels.channel`:

| Dataset shape | Fact anfra lists | paid_search days | paid_search avg |
|---|---|---|---|
| ad spend only | ad spend | 30 | 15.5 |
| ad spend listed before orders | ad spend | 30 | 15.5 |
| orders listed before ad spend | orders | 26 | 17.5 |
| orders first, their joins `false` | ad spend | 30 | 15.5 |
| order lines (two joins) listed first | ad spend | 30 | 15.5 |
| daily targets added, no date join | ad spend | 30 | 15.5 |
| the same with `target_date > calendar_date` | targets | 15 | 8 |

The last row also drops paid_social, which has no targets: a whole row of
the answer disappears. Swapping only the `relationships:` order changes
nothing; swapping only the `models:` order flips the fact. `one_way` changes
nothing. Without a breakdown, `unique()` reads the dimension table itself
and lists all 30 days. A filter does not switch it: filtered to paid_search
with no breakdown, the same metric answers 15.5 in every shape. So "paid
search's average daily spend" answers 15.5 as a filter and 17.5 as a row.

Adding an unrelated relationship, such as the targets row above, changes the
numbers of every channel the new fact reaches.

## Evidence

- Run on the pinned image (`ghcr.io/holistics/anfra:0.25.0`, AQL compiler
  v2) through `metrics_book.anfra_check`'s `stage`, `serving` and
  `run_anfra`, with `anfra query` and `anfra query compile` on DuckDB.
- The compiled SQL names the fact. Its first CTE reads
  `FROM "marts"."fct_orders_base__orders"` and comments
  `dim_ecommerce_high_level__channels.channel (fct_orders_base__orders->dim_ecommerce_high_level__channels)`.
  The metric's own CTE then reads ad spend and is left-joined onto it.
- A positive pin does not help. Adding
  `with_relationships(fct_marketing_base__ad_spend.channel > ..., fct_marketing_base__ad_spend.ad_spend_date > ...)`
  compiles to the same SQL with orders as the source.
- A negative pin does. `with_relationships(relationship(fct_orders_base__orders.channel > dim_ecommerce_high_level__channels.channel, false), relationship(fct_orders_base__orders.order_created_date > dim_ecommerce_high_level__dates.calendar_date, false))`
  makes ad spend the source: 30 days, 15.5.
- `fct_marketing_base__ad_spend | group(dim_ecommerce_high_level__dates.calendar_date) | ...`
  always reads ad spend, whatever the dataset holds.
- anfra's own `unique` reference says it "will choose the source table with
  the most number of rows"
  ([anfra skill reference](https://github.com/holistics/anfra/blob/v0.25.0/skills/plugins/anfra/skills/anfra-aql/references/aql/unique.md),
  [Holistics docs](https://docs.holistics.io/reference/aql/unique)). 0.25.0
  does not: 15 target rows won over 40 ad spend rows and 108 order rows.
- The path ranking in the
  [with_relationships reference](https://github.com/holistics/anfra/blob/v0.25.0/skills/plugins/anfra/skills/anfra-aql/references/aql/with_relationships.md)
  ranks tier, weight and length; equivalent paths "Throw an error". Equally
  short source facts do not: the `models:` order breaks the tie.
- anfra's maintainers track it as
  [anfra#210](https://github.com/holistics/anfra/issues/210). The compiler is
  not in anfra's public source.

So it is undocumented behaviour that contradicts anfra's own docs, not a
pattern the docs warn against.

## Decision

Core can predict the fact without running anfra. The check reads what
`mb check` already parses: the dataset's `models:` order and its active
`relationships:`. It needs no AQL parser beyond finding `unique(` and
`with_relationships(` with `relationship(..., false)` in a definition, the
kind of scan `metricSources` in the API already runs for query warnings.

1. `mb check` gains a warning, `semantic.unique_source_other_fact`. For a
   metric or measure that calls `unique()` on fields of model U, it looks at
   each other one-side model B of every dataset that serves the metric, as a
   possible breakdown. The candidates are the models that reach U and B
   through active relationships the metric does not switch off, U and B
   included; a one_to_one join counts both ways. anfra's pick is the fewest
   joins, then first in `models:`. A fact is a model whose name starts with
   the project's fact-mart prefix (`models.date_ordered_prefixes`, `fct_` by
   default); where none can be told apart, every model counts as one. The
   check is silent when the pick is a fact the metric reads. Otherwise it
   warns when the pick's shortest paths to U and B pass through a fact the
   metric does not read, and names that fact. With no such fact on the way,
   it is silent when the pick is U or B, a dimension that reaches U through
   one_to_one joins only, or a dimension that reaches U through `>`
   joins only and through which the metric's own fact reaches U and B on its
   shortest paths. It warns when the pick is another fact or another dimension
   whose rows map many to one onto U's, unless the metric's
   `with_relationships` states every join on that dimension's way to U and B
   as active: listing from it is then intended. Where no path without a
   `many_to_many` reaches U and B, the pick is U, walked through the fewest
   joins, the `many_to_many` first in `relationships:` winning a tie, and a
   fact on that walk the metric does not read is named. It gives one finding
   per metric or measure, dataset, `unique()` fields, listed model and pick,
   listing every such B; its `own` and `candidates` are those of the first
   B. That holds when every such B gets a pin and their pins together clear
   them all, or when none gets one. Otherwise it gives one finding per B,
   each with one B in `breakdowns`, its own `own`, `candidates` and
   suggestion, and a pin only where that B's pin clears it alone.
2. An upstream issue asks anfra to document the rule, or to refuse the tie as
   path ambiguity does, and to let a positive `with_relationships` choose the
   source. It is
   [anfra#210](https://github.com/holistics/anfra/issues/210). The contract
   test follows whatever anfra decides there: a change of rule fails it, and
   the check then follows anfra or goes.

It is a warning, not an error. Rule 16 makes a new error a breaking change
with an `mb upgrade` migration. No migration is safe: which days the author
meant (the fact's own days or every calendar day) is a business choice, and
the pin changes a closed period's number (rule 15, `expected_changes`).

Alternatives:

- **A query warning, like `breakdown_not_applied`.** It sees the real
  breakdown and covers ad hoc AQL. It repeats the prediction in TypeScript,
  fires only after a wrong answer is served, and `with_relationships` already
  marks a metric as not checked there. Not now.
- **Nothing, wait for upstream.** The wrong numbers ship meanwhile, and an
  unrelated edit to `models:` can move them.

When it stops being right: anfra refuses the tie, documents another rule, or
picks the metric's own model; the check then follows anfra or goes. If agents
write `unique()` in ad hoc queries (`audit_event` shows it), add the warning.

## The warning

```json
{
  "code": "semantic.unique_source_other_fact",
  "severity": "warning",
  "field": "definition",
  "name": "ecommerce_marketing.average_daily_spend",
  "value": {
    "dataset": "ecommerce_marketing",
    "breakdowns": ["dim_ecommerce_high_level__channels"],
    "unique": ["dim_ecommerce_high_level__dates.calendar_date"],
    "lists": "fct_orders_base__orders",
    "own": ["fct_marketing_base__ad_spend"],
    "candidates": ["fct_orders_base__orders", "fct_marketing_base__ad_spend"]
  },
  "rule": "Broken down by a dimension several facts share, unique() lists the rows of the model anfra reaches first: fewest joins, then first in the dataset's models, and only those that join each fact on its way to the breakdown. A metric must list the rows of a fact it reads, of the unique() model or of a dimension one to one with it, or switch the other models off",
  "suggestion": "Start it with fct_marketing_base__ad_spend | group(dim_ecommerce_high_level__dates.calendar_date) to list its own rows, or add | with_relationships(relationship(fct_orders_base__orders.order_created_date > dim_ecommerce_high_level__dates.calendar_date, false))"
}
```

The text line reads:
`metric average_daily_spend: by dim_ecommerce_high_level__channels, unique(dim_ecommerce_high_level__dates.calendar_date) lists the rows of fct_orders_base__orders, not fct_marketing_base__ad_spend`.
`lists` is the model whose rows decide the list, and `candidates` starts
with the model anfra's first CTE reads. They differ when the pick reaches
the breakdown through another fact: with the dates listed first and
one_to_one with the daily targets, the line reads `lists the rows of
dim_ecommerce_high_level__dates joined to fct_planning_base__daily_targets`
and `lists` is the targets.
The suggestion puts the `group` form first: it is short and always lists
the metric's own fact's rows. The pin second switches off, for every model
the check would name until the pick is one it accepts, the joins that lead
that model to the `unique()` model and that the metric's fact does not use;
only when there are none, its joins to the breakdown. Cut from the dates, a
fact drops out under every breakdown, so the pin stays one entry per
competing fact. Applying either passes the check, and the contract test
applies each form every warning of its cases prints and compiles it to the
metric's fact. When a model the check names shares every join with the
metric's fact, no pin can move it and the suggestion holds the `group` form
alone. When the model it names reaches no `unique()` model or breakdown
outside the fact's joins, such as orders on the returns' way that reach no
date, the pin switches off the pick's own joins instead. With several
breakdowns the text line names them all, `by a, b,`.

A pin is printed only where the check, reading the definition back with
the pin applied, finds the breakdown listing no other fact and the metric's
own fact among the models anfra's first CTE joins; where it then finds no
reading under that breakdown at all, the fact must still reach U and B,
and anfra reads FROM it. So a pin that cuts the fact off is not printed, nor
one that leaves the pick a model whose way misses the fact: the check is
silent on a dimension one to one with U, but when that dimension carries B
itself, such as promotions joined to the dates by `>=` and to the channels,
anfra lists the dimension's (B, day) pairs. This changes what the
suggestion offers, never whether the check warns. The contract recording
compiles every printed pin of its shapes, and of the random datasets that
print one, and fails unless the metric's fact is the first fact read.

Where no pin is printed, the suggestion is the `group` form alone when the
fact can start one, else one of two texts. When every way the fact has to
some of U and B passes through a model a pin would take out:
`No single with_relationships pin fixes it: <fact> reaches <models> only
through <listed> or <other>, so the joins switched off to take <listed> and
<other> out also take every way <fact> has to <models>` (`a join` and
`takes the only way` for one model). Otherwise:
`No single with_relationships pin fixes it: <fact> is not the fact anfra
lists by <breakdowns>, and no with_relationships pin the check can write
makes it so`. Either may end with the stated form below. Neither names a
join to add: a join from the fact to the models it lacks, applied, still
left anfra listing another model's rows in about half the shapes probed.

When the listed model is a dimension, the suggestion ends with a third form
for a metric that means to list it, such as one row per channel per day:
`. If listing from dim_ecommerce_high_level__channel_days is intended, state
it with | with_relationships(relationship(dim_ecommerce_high_level__channel_days.channel > dim_ecommerce_high_level__channels.channel, true), relationship(dim_ecommerce_high_level__channel_days.calendar_date > dim_ecommerce_high_level__dates.calendar_date, true))`.
It names every join on the dimension's shortest paths to U and B. anfra
compiles the same first CTE with it, and the check reads it as intended.

## What the contract test settled

Each was run on the pinned image, and the check follows the result.

- **Joins are counted as a union.** A fact that reaches a date and its month
  through `dates > months` and the channel directly counts three joins, not
  the four of its path lengths summed; ad spend joining all three directly
  also counts three, and the first in `models:` wins. The `chain_union` case
  fails if the count is changed to a sum.
- **Every short operator but `>` is a one_to_one equality join.** anfra
  0.25's
  [with_relationships reference](https://github.com/holistics/anfra/blob/v0.25.0/skills/plugins/anfra/skills/anfra-aql/references/aql/with_relationships.md)
  documents two short forms, `>` (many_to_one) and `-` (one_to_one); any
  other relationship is named. The pinned anfra still takes `<`, `=`, `==`,
  `>=`, `<=` and `!=` in a dataset's `relationships:`, shows each as a
  one_to_one from the side written first, and compiles each as an `=` join.
  With the channels, dates, promotions and ad spend in that `models:` order,
  `promotions.start_date >= dates.calendar_date` and
  `promotions.channel > channels.channel`, anfra reads `FROM` the dates and
  joins the promotions `ON dates.calendar_date = promotions.start_date`, as
  it would for `-`. So the check reads every one of them as `-`: a fact
  joined to a dimension by any of them is listed, and a dimension reached
  by one is the one_to_one partner described below.
- **A one_to_one counts both ways, whichever side it is written from, and
  every model competes.** The direction a one_to_one is written in never
  changed what anfra read:
  - Fact to dimension, written from the fact (`targets - dates`) or from the
    dimension (`dates - targets`): the targets are listed when they come
    first in `models:`. With the dates listed before every fact, anfra reads
    `FROM` the dates in both directions, since they reach the channels
    through the targets in as few joins. Its first CTE is `dates LEFT JOIN
    targets LEFT JOIN channels`, so each channel's days are the days it has
    a target: the targets' rows, not every calendar day.
  - Dimension to dimension (`fiscal_dates - dates` or `dates -
    fiscal_dates`, with `fiscal_dates > fiscal_periods` and
    `ad_spend > dates`), by fiscal period: anfra reads the dates in both
    directions when they come first in `models:`, and the fiscal dates in
    both directions when those come first, ahead of ad spend's three joins.
    Its first CTE is `fiscal_dates LEFT JOIN fiscal_periods LEFT JOIN
    dates`: every fiscal day, the same days the dates list.
  So the check ranks the `unique()` model and the breakdown beside the
  facts, and reads which models the pick joins on its way.
- **Which rows a pick lists follows its joins, so the check tells facts from
  dimensions.** anfra lists the pick's rows that join every model on its
  shortest paths to U and B. A fact on that way the metric does not read
  decides the list, whatever the pick: the check names it. Taking
  `orders_listed_first` and adding `dates - daily_targets` with the targets'
  channel join makes the dates the pick, and without this the true warning
  went silent. With only dimensions on the way:
  - U or B lists its own rows: silent, the rows the metric lists with no
    breakdown.
  - A dimension joined to U by `-`, or any other operator but `>`, such as
    the fiscal dates, lists the U rows it has a partner for: silent. A
    partner missing some of U's rows narrows the list, and the check does not
    catch it. The promotions joined to the dates by `>=` are such a partner:
    each channel lists the days its promotions start on.
  - A dimension many to one onto U lists its own rows, which cover U only
    where every U row has one. A promotions dimension (`start_date > dates`,
    `channel > channels`) listed first lists each channel's promotion start
    days, a subset the metric did not ask for. The check cannot see whether
    its rows cover
    U, so it warns and names it.
  - A dimension reaching U through `>` joins only, through which the
    metric's own fact reaches U and B on its shortest paths, lists the pairs
    the fact can reach and more, the superset U itself lists as the pick:
    silent. The dates read first for `unique(months)` by fiscal period list
    every calendar month, and ad spend reaches the months and the fiscal
    periods only through the dates. The cost: such a dimension that does not
    cover U is not caught. The promotions are not on ad spend's way to the
    dates, so they still warn. Nor is a dimension the fact passes on its way
    to U but not to B: orders reach a segment through their customer and a
    region by where they were delivered, so the customers' own (region,
    segment) pairs are not the orders', and the customers warn.
  The contract test compiles every breakdown the check reads, the silent
  ones too, and fails if anfra reads `FROM` another model or joins other
  models in its first CTE than the pick's shortest paths. A wrong silence
  fails as surely as a wrong warning.
- **The suggestion, applied as written, lists the metric's own fact.** The
  contract test reads each warning's suggestion, builds the pinned, the
  grouped and the stated metric it offers, and compiles them under every
  breakdown the warning names, the two-breakdown market case included: anfra
  reads `FROM` the metric's own fact, or the `unique()` model through it for
  a fact in force, or the stated dimension, and the check is silent. Inside `with_relationships`
  anfra takes only `>` and `-`, so a pin of a join written with any other
  operator is written with `-`, the one_to_one anfra compiles it as; written
  with its own `>=`, `<=` or `!=` the pin fails validation.
- **A `many_to_many` ranks below every other join.** Campaign flights in force
  from one day to another meet the dates through a `many_to_many` block and
  the channels by `>`: two joins, as many as ad spend's. Listed first in
  `models:`, they still lose to ad spend, and so they do when ad spend needs
  three joins (through `dates > months`, for `unique(months)`), and to daily
  targets one_to_one with the dates, listed after them. This is the tier
  rule of the with_relationships reference: a path through a many_to_many
  ranks below tier 2 (tier 3 or 4), after paths of many_to_one and one_to_one
  joins, before length or order. With no other path, anfra reads `FROM` the
  dates, joined to the flights by the match condition, and lists the dates
  beside the flights' (channel, day) pairs. A fact the metric reads that
  reaches the dates only in force still counts as its own: when another fact
  is listed in its place the check warns. anfra refuses the `group` form for
  it (a fan-out error, which the contract test asserts), so the suggestion is
  the pin alone, which switches off every model ranked in its place; anfra
  then reads `FROM` the dates and joins that fact through the match condition.
  Read as a step, the `many_to_many` made the check predict the flights and
  print a pin anfra cannot parse.
- **Two facts in force tie by `relationships:` order.** Sponsorships and
  campaign flights each meet the dates through their own `many_to_many` block
  and the channels by `>`. anfra reads `FROM` the dates and walks the fewest
  joins; of two equally short walks, the one through the `many_to_many` listed
  first in the dataset's `relationships:` wins. The `models:` order, the
  blocks' names, the files they sit in and where the `>` joins stand change
  nothing: all 24 orders of the four joins followed the first `many_to_many`,
  and a walk of three joins lost to one of two listed after it. So the
  flights' average with the sponsorships' block first lists the
  sponsorships' days, and the check warns. The pin switches the
  sponsorships' block off, `relationship('sponsorship_in_force_on', false)`,
  and anfra then walks the flights.
- **A stated dimension is intended.** A metric that means to average over a
  dimension's rows, such as one row per channel per day, states its joins to U
  and B with `relationship(..., true)`. anfra compiles the same first CTE
  with or without it, and the check reads it as intended and stays silent.
  Stating only some of the joins is not enough.
- **A pin names a `Relationship` block as a text literal.** Inside
  `with_relationships` anfra takes `a.x > b.y`, `a.x - b.y` or a name in quotes,
  `relationship('orders_on_date', false)`; a bare name fails validation. The
  check prints each entry in one of these forms, reads them back, and the
  contract test compiles every suggestion it prints across the cases.
- **A `where()` changes nothing.** Filtering on the other fact's column lists
  the same fact as without the filter, so a name inside `where(...)` is not
  the metric reading that fact and does not silence the warning.

## Where it lives

- `apps/cli/src/metrics_book/semantic_rules/unique_source.py`: the graph walk
  and the finding, yielded from `check_aml` beside `section_warnings`.
- `apps/cli/src/metrics_book/output/codes.py`: the code.
- `apps/cli/src/metrics_book/help_topics/aql.md` and the project's
  `AGENTS.md` managed block: one paragraph on `unique()` with a breakdown.

## Test plan

- `apps/cli/tests/semantic_rules/test_unique_source.py`, shard
  `pytest apps/cli: checks`, no Docker: each table row above as an AML
  fixture, the expected pick, the warning only where the pick is not read,
  both fixes passing, and a model measure checked in every dataset that
  lists its model.
- A contract test beside `test_aml_against_anfra.py`, Docker, on the pinned
  image: the table's datasets compile, the model the first CTE reads equals
  the check's pick, and the models it joins equal the pick's shortest
  paths. Each warning's suggestion, applied, compiles to the metric's own
  fact. An anfra upgrade that changes the rule fails it.
- `mb check --all` on `templates/ecommerce` stays free of the warning. Its
  one `unique()` reads `fct_ecommerce_high_level__variant_days.calendar_date`,
  a column only that fact has.

## Effect on existing projects

`mb check` still passes; the warning shows in text and `--json`. A metric
pinned with `relationship(..., false)` raises nothing. Fixing a metric
changes its numbers for closed periods, so that pull request lists them in
`expected_changes`. A pinned metric already counts as an overridden path in
the API's query warnings, which then report it as not checked.

## Open questions

1. Should a breakdown on a fact's own column count? That source is the
   fact the person chose, so the first version skips it.
2. Without a breakdown, or with a filter, the metric averages over every
   calendar day; by channel it averages over one fact's days, even when that
   fact is its own. Should the check also warn that the rows and the total
   use different day lists, which the pin does not fix?
