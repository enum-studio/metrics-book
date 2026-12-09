# Scenario block, 9 December 2026

Status: proposed on 9 December 2026. The block is built in the pull request
that adds this note; this design comes first so the reviewer can agree it.

## The problem

A pricing review needs a what-if: "if we take five percent off, how many more
orders do we need to keep net sales where they are?" Today a page can only
show governed numbers. People copy the numbers into a spreadsheet, change a
few cells and read the result. The spreadsheet holds no definitions, drifts
from the warehouse and is never reviewed.

A scenario block keeps the model on the page. A reader edits a few declared
inputs. The block reads governed series from a dataset, works out declared
formulas in the browser and shows the outputs side by side for each
scenario. It writes nothing back.

## Decisions

### D1. Everything is declared in the page file

The example uses the ecommerce template's sales dataset.

```yaml
- scenario:
    series:                              # one query, under the page filters and range
      by: dim_ecommerce_high_level__dates.calendar_date   # one row per value
      metrics: [total_net_sales_excl_vat, number_of_orders]
      dataset: ecommerce_sales           # optional when one dataset answers
    inputs:
      - name: price_change
        label: Price change
        format: "0%"
        default: 0
        min: -0.5
        max: 0.5
        step: 0.01
      - name: elasticity
        label: Orders lost per point of price
        format: "0.0"
        default: 1.5
        min: 0
        step: 0.1
      - name: order_value
        label: Average order value
        format: currency
        default: {metric: average_order_value_excl_vat}   # a governed number over the page range
    scenarios:                           # optional; default one scenario, Base
      - {name: cut, label: Five percent off, inputs: {price_change: -0.05}}
      - {name: base, label: Base}
      - {name: rise, label: Five percent up, inputs: {price_change: 0.05}}
    rows:                                # worked out for each series row
      orders_modelled: number_of_orders * max(0, 1 - price_change * elasticity)
      net_sales_modelled: orders_modelled * order_value * (1 + price_change)
    outputs:                             # one value per scenario
      - {name: modelled_net_sales, label: Modelled net sales, format: currency,
         formula: "sum(net_sales_modelled)"}
      - {name: modelled_orders, label: Modelled orders, format: "#,##0",
         formula: "sum(orders_modelled)"}
      - {name: net_sales_change, label: Change in net sales, format: currency,
         formula: "modelled_net_sales - sum(total_net_sales_excl_vat)"}
    chart:                               # optional: the series against each scenario
      lines: [total_net_sales_excl_vat]
      scenario_line: net_sales_modelled
    max_steps: 5000000                   # optional: the work cap (D8)
```

Each scenario starts from the declared defaults and its own overrides. A
reader edits any input of any scenario; a reset puts the declared values
back.

### D2. A small formula language, parsed, never evaluated as code

Formulas are parsed by one hand-written parser in `packages/charts`, shared
by the browser and the API, and checked by a Python twin in `mb check`. No
`eval`, no `Function`, no lookup outside the names the block declares.

- Numbers, names, `+ - * /`, parentheses, unary minus, comparisons
  (`< <= > >= == !=`) that give 1 or 0.
- Row functions: `min(a, b, ...)`, `max(a, b, ...)`, `abs(x)`, `round(x, n)`,
  `if(condition, then, else)`.
- In outputs only, aggregates over a row column or a series metric:
  `sum(x)`, `avg(x)`, `min(x)`, `max(x)` with one argument, which leave out
  rows with no value, and `count()`, which counts every row. So
  `sum(x) / count()` differs from `avg(x)` when values are missing.
- `round(x, n)` rounds halves away from zero.
- Names: series metrics, inputs, row formulas declared above, outputs
  declared above. Order matters, so there are no cycles to resolve.
- Division by zero, or a missing series value, gives an empty result
  shown as "No value", never a thrown error or `Infinity`.

### D3. Numbers are modelled, and say so

The browser works in double-precision numbers. Results are what-ifs, not
governed numbers: the block labels its outputs "Modelled" and shows the
formula of each output on demand, so a reader sees how it was worked out.
Governed figures (series and metric defaults) read through the page read as
every block does, under the same filters, row rules and Cerbos decision.

### D4. State lives in the address, and nothing is written

A changed input is kept in the page address under the block's key
(`scenario.<section>.<block>.<scenario>.<input>`), so a link shares a
scenario. A value from a link is brought within the input's `min`, `max`
and `step`, and an edit of an input the block does not declare is ignored.
A field keeps what the reader types, such as an empty field or a lone minus
sign, and writes the address only once it holds a number; leaving an empty
field drops the edit. No route, table or file is written. A scenario a team
wants to keep goes in the page file, through a pull request.

### D5. The series has a row cap that is a setting

`series.max_rows` defaults to 5,000 and accepts 1 to 20,000. An anonymous
reader, on a public demo, gets at most 2,000 rows, the cap a table has for
them (`ANONYMOUS_TABLE_ROWS`). The query reads one row past the cap, so above
it the block knows only that there are more: it draws nothing and says the
page range holds more than the cap's rows and that a shorter range or a
coarser `by` fits.

### D6. Exports and agents get the defaults worked out

The Markdown export and MCP `get_page` show the inputs with their defaults,
the formulas, and each output for each scenario at those defaults, worked out
on the server with the same parser and shown in each value's declared
format. An agent can read the model and its result without a browser.

### D7. `mb check` refuses what cannot work

- A formula that does not parse, or names something not declared above it:
  `pages.scenario_formula`, with the field, the formula, the rule and the
  nearest declared name.
- An aggregate in a row formula, or a bare row column in an output:
  `pages.scenario_formula`.
- A series no single dataset answers, or a `dataset` that lacks a part:
  `pages.scenario_dataset`, naming a dataset that would answer.
- Names in `inputs`, `rows` and `outputs` share one namespace and must not
  shadow a series metric.
- A syntax error, an unknown function or a wrong argument count suggests the
  formula without the bad token when that works, or else the simplest formula
  the declared names allow.
- A block that may take more steps than its `max_steps`:
  `pages.scenario_steps`, with the steps measured and the `series.max_rows`
  that fits (D8).
- A page whose scenario blocks may take more steps together than its
  `max_scenario_steps`: `pages.scenario_page_steps`, with the total measured
  and the setting that fits (D8).

### D8. The work has a cap that is a setting

The evaluator runs on the server for every Markdown export and MCP
`get_page`, so a block's work is bounded before any row is read. The work is
counted in formula steps: `series.max_rows` × scenarios × the steps of one
row, which are the nodes of every row formula plus one for each aggregate an
output works over the rows (`count()` reads none). At the schema's maxima, six
scenarios over 20,000 rows of 24 long row formulas, it took about 41 seconds
of one core.

`max_steps` on the block defaults to 5,000,000 and accepts 1 to 20,000,000.
One step is about 20 nanoseconds, so the ceiling keeps one block under half a
second. The page file owns it, as it owns `series.max_rows`: a page reaches
production through a reviewed pull request, and the core's bounds hold
whatever a page sets. `mb check` refuses a block whose declared maximum
passes it (D7). `scenarioModel` refuses the same block before any query, and
`evaluateScenario` refuses a series too long for it before any step, so a page
that skipped `mb check` fails with a refusal instead of blocking the api.

The cap applies to each block, and the evaluator runs on the one thread that
serves the api, so twenty blocks that each pass their own cap could hold it for
seconds on one export. A page has a ceiling on the sum of its blocks' declared
steps: `max_scenario_steps`, at the top of the page file as one flat integer
beside `csv` and `exports` (the page schema has no nested settings, and the
ceiling belongs to the page, not to a block). It defaults to 15,000,000, which
is three blocks at the block default, about 0.3 seconds, and accepts 1 to
20,000,000, the most one block may take. `mb check` refuses a page over it with
`pages.scenario_page_steps` on the block that first passes it, with the
measured total and the setting that fits, or, past the most it accepts, the
blocks to lower. `pageMarkdown` keeps a running total and refuses each block
once the page passes the ceiling. A scenario block that is refused, by a
formula, `max_steps` or the page ceiling, is its own refusal line in the
export, as the page read answers each part on its own; the other blocks
render.

A series sorts on its `by` field, so a scenario whose `by` is masked for the
reader is refused with `masked_field_use`, as any query that sorts on a
masked field is, except a year key.

## What it leaves out

- Optimising (finding the best price) and forecasting. A reader moves
  inputs and compares; the block does not search.
- Writing a chosen scenario anywhere. D4.
- Inputs that are dimensions or dates. Inputs are numbers.
