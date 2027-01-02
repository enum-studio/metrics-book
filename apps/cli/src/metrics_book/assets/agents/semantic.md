# The semantic layer

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a metric, dimension, dataset, relationship or golden query, or write AQL.

For the semantic layer:

- Use the [AML reference](https://amql.org/docs/reference/aml) and [AQL reference](https://amql.org/docs/reference/aql) for syntax.
- Read `mb help aql` before writing AQL: what to look up first, working queries, warnings and refusals.

- anfra runs queries in UTC (checked through 0.30.0). Check day boundaries
  before changing its pin; name every closed-period change in `expected_changes`.
- Use plain Model and Dataset blocks. `aml_form_unsupported` refuses other
  forms and `RelationshipConfig`; use `relationship(...)`. `aml_join_unread`
  refuses a `relationship(...)` entry that is not `relationship(a.x > b.y, true)`,
  another operator anfra takes (`-`, `<`, `=`, `==`, `>=`, `<=`, `!=`), or
  `relationship(<name>, true)`; a row rule reaches both tables of any join but `>`.
- A join that is not one column equal to one column is a standalone
  `Relationship <name> { ... }` block, listed in the dataset as
  `relationship(<name>, true)`. An interval overlap is `type: 'many_to_many'`
  with a `match:` condition. A composite key is a `many_to_one` join with one
  more `on { from: r(a.x) to: r(b.y) }` pair per extra column. Both are early
  preview AML that anfra compiles. A dataset with row rules cannot reach a table
  through either: the row rule plan checker accepts only declared many-to-one
  single-column equality joins, and refuses the plan.
- A metric goes in the dataset of its domain (`semantic/datasets/`), over a
  hidden measure on the mart's model (`semantic/models/`). Its `domain:` tag may
  nest, `domain:sales.orders`, and the catalog's tree shows each part as a level.
- Never `avg` or `sum` a ratio, an average or a median: a small group would weigh as much as a
  large one. Write `safe_divide(sum(a), sum(b))`; `mb check` refuses `semantic.average_of_averages`.
- One metric, many fields: a breakdown is never a metric. Query the metric by a
  field, `explore { dimensions { <model>.<field> } measures { <metric> } }`, and
  give a page the same two in a `table`, `pivot` or `trend`. Never add
  `number_of_orders_by_channel`, `number_of_web_orders` or a mart per breakdown;
  add the missing field instead. For one value, limit the tile, trend line or
  table column with `where` (`.metrics_book/agents/page-tiles.md`). `mb check` warns with
  `semantic.breakdown_metric` and names the metric and field to use.
- What an agent should know about a metric, dimension or dataset goes in its
  description, which people read too. Agents never see a measure, and see only
  the first sentence of the description of a semantic model or of a dimension
  that a dataset's file declares. On a metric write which one to use instead
  under `**Use instead:**`, one
  `- [words](/catalog/metrics/<dataset>/<metric>): what that one shows` line each; `search` and `get_dataset` show that section beside the metric. Never write anfra's `ai_context`: nothing reads it, and
  `mb check` warns with `semantic.ai_context_unread`.
- `mb check` refuses a `tier:north_star` or `tier:driver` metric that no golden
  query asks for; add one to `semantic/golden_queries/<dataset>.yml`.
- `unique(<dimension>.<field>)` broken down by a second dimension that several
  facts share lists the rows of one fact: anfra 0.30 takes the fewest joins,
  then the first in the dataset's `models:`, not the fact the metric sums.
  `mb check` warns with `semantic.unique_source_other_fact` and names both.
  Switch the other fact's joins off in the definition with
  `| with_relationships(relationship(<fact>.<key> > <dimension>.<key>, false))`,
  as its suggestion writes, or start from the fact with
  `<fact> | group(<dimension>.<field>) | ...`. Either changes closed periods'
  numbers: list them in `expected_changes`. A pin is printed only where, once
  applied, the metric's own fact is the first fact read. When only some
  breakdowns get a pin, or the pins together do not clear every breakdown,
  the warning comes once per breakdown. Where it says no single pin fixes it, it
  names the models the fact reaches only through models a pin would take out,
  or says no pin makes it the fact listed. It names no join to add: one can
  still leave another model's rows listed. Change the definition or the
  dataset's joins and rerun `mb check` until the warning clears.
- `mb templates guide ecommerce` shows how the e-commerce template defines
  metrics, terms and reports. Read it before writing similar ones.
- `mb templates copy ecommerce <item>` copies one metric, term or report into
  the project.
- `mb templates look ecommerce` puts the sample shop's colours, fonts and
  sign-in picture on a project that has no brand of its own.
