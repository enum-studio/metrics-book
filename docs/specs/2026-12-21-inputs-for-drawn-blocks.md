# Inputs for drawn blocks, 21 December 2026

Status: draft, design only (issue 909). No code until it is approved. Built on
`2026-12-20-drawn-blocks-keep-their-block.md` (contract 1.2); its rules are
taken as given, read at its head.

A scenario is a question asked by typing: a price, a quantity, and the answer
moves. A script that holds one builds everything around the sum by hand, loses
what was typed on reload, and shows the start values on a link and in an export.

**A block declares its inputs. The core draws and keeps them. The script gets
their values as it gets any other choice of its block.** A scenario then needs
only the sum and the drawing.

## The first case, read for what is plumbing

A project's calculator finds the cheapest quantity to buy from a year of daily
use, a unit price, an extra price above the quantity, and prices that fall from
some quantity. About 1,540 lines:

| Part | Lines | Stays? |
|---|---|---|
| The sum (cost at n, the cheapest n, why there is no answer) | 730, much of it comment | script |
| The drawing (cards, chart, help, messages, queries) | 600 | script |
| Reading one typed number strictly (`3,700` yes, `3.700` asked about); a field with label, unit, typed mark and message | 55 | core |
| Plus and minus (phone and chart; 15 stay, the chart's own control); typed state, reset per limit, "back to the signed prices", arrays for the sum | 105 | core |
| Giving focus back after a redraw; field styles | 40 | core |
| The list of prices for more places (add, remove) | 60 | script until `rows` (v2) |

About 180 lines go in v1 and 240 with `rows`; the page file gains 15 lines of YAML
and the script 25. The bigger gain is what it never had: a scenario that survives
a reload, a link and an export, and works on a phone.

## One mechanism: an input is a choice of the block

Contract 1.2 has both directions. Inputs add no second path.

- **To the script:** `Anfra.block.chosen.input` holds the effective values (typed,
  else start), by name and, for a keyed input, by key. `Anfra.block.choices.input`
  gives each input's type, limits, unit, start, whether it was typed and whether
  its start is withheld. A change arrives through `mb.onData(draw)`, in place. A
  typed value runs no query, so `pending` is never set by one.
- **From the script:** `mb.choose("input", {unit_price: 55})`, by the existing press
  rule: the reader's latest press in this drawing, one choice per press. The
  value is an object, so **one press sets several inputs, all or none**
  (opening a saved scenario, or stepping two together); `null` means back to the
  start. The host checks it against the declaration and refuses with the names
  it offers.
- **A reader typing in a host field** acts on the host, as with Sort by: no press.
- **Names:** each input is a filter of the page read, `get_page`, `mb page export`
  and `mb pages plan`: `input.<script>.<name>[.<key>]`, `.2` after the script for
  a second block, as trends write it.

Not in v1: a drag in the chart. The rule counts one call per press, so a drag
needs it to know a held pointer (one press, last value wins, address written on
release). That changes the rule, so it is decision 3.

## The YAML

```yaml
- custom:
    script: next_order
    inputs:
      quantity:   {label: Units, type: number, integer: true, min: 0, step: 10, start: 100}
      unit_price: {label: Price per unit, type: number, unit: EUR, min: 0, start: {metric: average_unit_price}}
      supplier:   {label: Supplier, type: choice, values: [current, new], start: current}
```

- `inputs` on `custom`, a map by name (snake case: it is the filter's name).
  `Anfra.block.inputs` is the block's own declaration; the values are `chosen.input`.
- Two types, `number` and `choice`. The issue's `money` is a number with a
  `unit`: the strict reading is the same. Dates, text and sliders wait.
- `min`, `max`, `step` (also gives plus and minus), `integer`, `unit`, `decimals`.
- `start` is a value or `{metric: name}`. The word is the reader's "back to the
  start value".
- At most 12 inputs a block, 40 keys an input.

### Keys: one set of fields per limit

The calculator has fields for each of several limits, and how many, and which
apply, come from its data. An input says `per: limit`, and the script says which
keys exist once its data has arrived:

```js
mb.inputs.use({
  price:   { a1: { label: "Line A", start: 1200 }, b2: { label: "Line B", start: null } },
  rate:    { a1: { label: "Line A", start: 40 } },   // one signed extra price
  weekday: { b2: { label: "Line B", start: 30 } },   // three: their own fields
});
```

`use` states structure, not a choice: no press, safe on every draw, and a repeat
of what it said changes nothing, so it cannot loop. A key is `[A-Za-z0-9_-]{1,64}`;
a typed value for a key no longer used is dropped. The host never reads the
data. `reset_by: [price, rate]` on an input forgets its typed values when the
reader changes one of those: a new price puts the chosen quantity back on the new
cheapest.

## Where values live

Default **`keep: tab`**: the browser tab's `sessionStorage`, by page and block. It
survives a reload and Present, and is never in the address, a saved view, the
history or the proxy's log. `keep: link` writes the input into the address as a
filter, for a quantity an author wants shared. A value equal to its start is never
written. `mb check` warns (`inputs.link_governed_start`) when a `link` input
starts from a metric a policy tag hides from someone.

Values reach the server only where it must render them: an export (PDF,
PowerPoint, image) and an agent's read, in the request body, never an address.
A screen read sends none, since an input moves no query. An audit row names the
input and never a `tab` value. A saved view and a block in a person's space keep
`link` inputs only and show start values for the rest.

**Start from a governed number**, `start: {metric: m}`: read as a headline with the
page's filters and period, in the page's one planned read, decided and audited as
a tile, one more query in `mb pages plan` and in the count of 40. A reader who may
not see it gets `start: null, withheld: true`: an empty field, never a placeholder
holding the number; they may type their own. A keyed start comes from the script,
which holds data already read as that reader.

**Agents:** `get_page` lists a block's inputs (limits, the start as read for that
caller) and takes values as filters. A drawn block has no text form until a
drawing can declare its marks as rows (contract 1.2, "Headless"), so the answer
to a value waits for that; a value outside the declaration is refused with
`inputs.value_invalid`.

**Saved scenarios** use what exists, with nothing new in v1: the script calls
`mb.action("save_scenario", {name, ...values})` into a record type, lists them with
`mb.recordList`, and opens one from a press with `mb.choose("input", values)`.
A "Save as" the core draws (`saves: {action, records}`) is v3.

## What `mb check` refuses

`inputs.name_invalid`, `inputs.type_unknown`, `inputs.too_many`,
`inputs.on_block_kind` (v1: `custom` only), `inputs.range_invalid` (min above max,
step not above 0, start out of range), `inputs.choice_values` (2 to 12 distinct),
`inputs.start_metric` (unknown, hidden to all, not a number), `inputs.per_unknown`,
`inputs.reset_by_unknown`, and `blocks.input_not_declared`: the script reads or
chooses an input the block does not declare, with the nearest name. A script
without `inputs` behaves exactly as today. An input never narrows or widens a
query; a script that builds its own query from one does what it does today,
and a value that should narrow data is a page filter.

## The calculator on it

```yaml
- custom:
    script: next_order
    datasets: [supplier_costs]
    period: false
    inputs:
      price:   {label: "Price per unit, a year", type: number, min: 0, per: limit}
      rate:    {label: Extra price per unit over the quantity, type: number, min: 0, per: limit}
      weekday: {label: "Extra price, weekday", type: number, min: 0, per: limit}
      weekend: {label: "Extra price, weekend", type: number, min: 0, per: limit}
      holiday: {label: "Extra price, public holiday", type: number, min: 0, per: limit}
      held:    {label: Units, type: number, integer: true, min: 0, step: 1, per: limit,
                reset_by: [price, rate, weekday, weekend, holiday]}
```

```js
// the sum and the queries: unchanged
function draw(block) {
  const lines = readLines();                          // as now
  const typed = block.chosen.input;                   // {price: {a1: 1500}, held: {a1: 12}}
  const plan = Calc.plan(lines, optionsFrom(typed));  // 8 lines: keys to the arrays the sum takes
  mb.inputs.use(fieldsFor(lines, plan));              // 12 lines: which fields, labels, starts
  paint(plan, typed.held);                            // cards, chart, help: as now
}
mb.onData(draw);
// the chart's own step: mb.choose("input", { held: { [key]: n } })
```

Gone: `entry`, `parseTyped`, `isUnclear`, `state`, `unclear`, `keepFocus`,
`restoreFocus`, `typedFor`, the typing half of `options`, the field styles, the
phone row of plus and minus, "back to the signed prices" and the reset per limit.

## Order, and what is left out

1. **v1:** `number` and `choice`, `per` with `mb.inputs.use`, `reset_by`, `start`,
   `keep`, filters, exports, `get_page`, the checks.
2. **v2: `rows`**, a short list with the same fields, such as
   `bands: {type: rows, per: limit, max: 6, columns: {from: {type: number, integer: true, min: 2}, price: {type: number, min: 0}}}`;
   add, remove and "not used" are the core's. This finishes the calculator.
3. **v3:** saved scenarios the core draws; a drag.

Left out, since the calculator does not need it: sliders, dates, free text, inputs
on built-in blocks, inputs shared between blocks.

## To decide (recommended first)

1. `keep` default: `tab`, or `link`.
2. Keys: `mb.inputs.use` from the script, or `per: <dimension>`, which makes the
   host run a query for the keys.
3. A drag: step only in v1, or change the press rule now.
4. `rows`: v2 (the calculator then moves in two pull requests), or in v1.
