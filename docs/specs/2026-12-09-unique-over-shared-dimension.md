# unique() over a dimension several facts share, 9 December 2026

Status: approved and built. `mb check` warns with
`semantic.unique_source_other_fact`, and
`apps/cli/tests/semantic_rules/test_unique_source_against_anfra.py` proves the
prediction on the pinned image. The prediction leaves out `many_to_many`
joins: a fact that reaches a dimension only through one is not ranked.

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
   included; a one_to_one join counts both ways. If anfra's pick (fewest
   joins, then first in `models:`) is neither a fact the metric reads nor U
   or B, the check warns. It gives one finding per metric or measure,
   dataset, `unique()` fields and listed model, listing every such B; its
   `own` and `candidates` are those of the first B.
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
  "name": "ecommerce_marketing.average_daily_marketing_spend_excl_vat",
  "value": {
    "dataset": "ecommerce_marketing",
    "breakdowns": ["dim_ecommerce_high_level__channels"],
    "unique": ["dim_ecommerce_high_level__dates.calendar_date"],
    "lists": "fct_orders_base__orders",
    "own": ["fct_marketing_base__ad_spend"],
    "candidates": ["fct_orders_base__orders", "fct_marketing_base__ad_spend"]
  },
  "rule": "Broken down by a dimension several facts share, unique() lists the rows of the fact anfra reaches first: fewest joins, then first in the dataset's models. A metric must read that fact or switch the others off",
  "suggestion": "Start it with fct_marketing_base__ad_spend | group(dim_ecommerce_high_level__dates.calendar_date) to list the fact's own rows, or add | with_relationships(relationship(fct_orders_base__orders.order_created_date > dim_ecommerce_high_level__dates.calendar_date, false))"
}
```

The text line reads:
`metric average_daily_marketing_spend_excl_vat: by dim_ecommerce_high_level__channels, unique(dim_ecommerce_high_level__dates.calendar_date) lists the rows of fct_orders_base__orders, not fct_marketing_base__ad_spend`.
The suggestion puts the `group` form first: it is short and always lists
the fact's own rows. The pin second switches off, for every candidate ranked
before the metric's fact, the joins that lead it to the `unique()` model and
that the metric's fact does not use; only when there are none, its joins to
the breakdown. Cut from the dates, a fact drops out under every breakdown, so
the pin stays one entry per competing fact. Applying either passes the check,
and the contract test compiles both pins of its cases to the metric's fact.
When a dimension ranked first shares every join with the metric's fact, no
pin can move it and the suggestion holds the `group` form alone. With several
breakdowns the text line names them all, `by a, b,`.

## What the contract test settled

Each was run on the pinned image, and the check follows the result.

- **Joins are counted as a union.** A fact that reaches a date and its month
  through `dates > months` and the channel directly counts three joins, not
  the four of its path lengths summed; ad spend joining all three directly
  also counts three, and the first in `models:` wins. The `chain_union` case
  fails if the count is changed to a sum.
- **`>=`, `<=`, `!=` and `-` join like `>`.** A fact joined to a dimension by
  any of them is listed.
- **A one_to_one counts both ways, whichever side it is written from, and
  every model competes.** The direction a one_to_one is written in never
  changed what anfra read:
  - Fact to dimension, written from the fact (`targets - dates`) or from the
    dimension (`dates - targets`): the targets are listed when they come
    first in `models:`. With the dates listed before every fact, anfra reads
    the dates themselves in both directions, since they reach the channels
    through the targets in as few joins.
  - Dimension to dimension (`fiscal_dates - dates` or `dates -
    fiscal_dates`, with `fiscal_dates > fiscal_periods` and
    `ad_spend > dates`), by fiscal period: anfra reads the dates in both
    directions when they come first in `models:`, and the fiscal dates in
    both directions when those come first, ahead of ad spend's three joins.
  So the check ranks the `unique()` model and the breakdown beside the
  facts. When one of them comes first the dimension lists its own rows and
  the check is silent; when another dimension comes first, as the fiscal
  dates do, the check names it, because that is the model anfra reads.
  The contract test compiles every breakdown the check reads, the silent
  ones too, and fails if anfra reads another model.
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
  image: the table's datasets compile, and the model the first CTE reads
  equals the check's pick. An anfra upgrade that changes the rule fails it.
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
