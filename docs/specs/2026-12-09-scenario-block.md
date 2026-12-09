# Scenario block, 9 December 2026

Status: proposed on 9 December 2026. The block is built in the pull request
that adds this note; this design comes first so the reviewer can agree it.

## The problem

A renewal talk needs a what-if: "if we cut capacity by a quarter at this
price, what do we pay in excess?" Today a page can only show governed
numbers. People copy the numbers into a spreadsheet, change a few cells and
read the result. The spreadsheet holds no definitions, drifts from the
warehouse and is never reviewed.

A scenario block keeps the model on the page. A reader edits a few declared
inputs. The block reads governed series from a dataset, works out declared
formulas in the browser and shows the outputs side by side for each
scenario. It writes nothing back.

## Decisions

### D1. Everything is declared in the page file

```yaml
- scenario:
    series:                              # one query, under the page filters and range
      by: visits.visit_date              # one row per value
      metrics: [peak_visitors, contracted_capacity, excess_rate]
      dataset: venue_days                # optional when one dataset answers
    inputs:
      - name: capacity
        label: Capacity
        format: "0%"
        default: 1
        min: 0
        step: 0.05
      - name: price_per_place
        label: Price per place per year
        format: currency
        default: {metric: price_per_place_year}   # a governed number over the page range
    scenarios:                           # optional; default one scenario, Base
      - {name: low, label: Low, inputs: {capacity: 0.75}}
      - {name: base, label: Base}
      - {name: high, label: High, inputs: {capacity: 1.25}}
    rows:                                # worked out for each series row
      capacity_in_force: contracted_capacity * capacity
      excess: max(0, peak_visitors - capacity_in_force)
      excess_cost: excess * excess_rate
    outputs:                             # one value per scenario
      - {name: capacity_cost, label: Capacity cost, format: currency,
         formula: "max(capacity_in_force) * price_per_place * count() / 365"}
      - {name: excess_cost, label: Excess cost, format: currency, formula: "sum(excess_cost)"}
      - {name: total, label: Total, format: currency, formula: "capacity_cost + excess_cost"}
    chart:                               # optional: the series against each scenario
      lines: [peak_visitors]
      scenario_line: capacity_in_force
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
  `sum(x)`, `avg(x)`, `min(x)`, `max(x)` with one argument, and `count()`.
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
scenario. No route, table or file is written. A scenario a team wants to
keep goes in the page file, through a pull request.

### D5. The series has a row cap that is a setting

`series.max_rows` defaults to 5,000 and accepts 1 to 20,000. Above it the
block draws nothing and says how many rows the page range holds and that a
shorter range or a coarser `by` fits.

### D6. Exports and agents get the defaults worked out

The Markdown export and MCP `get_page` show the inputs with their defaults,
the formulas, and each output for each scenario at those defaults, worked out
on the server with the same parser. An agent can read the model and its
result without a browser.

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

## What it leaves out

- Optimising (finding the best capacity) and forecasting. A reader moves
  inputs and compares; the block does not search.
- Writing a chosen scenario anywhere. D4.
- Inputs that are dimensions or dates. Inputs are numbers.
