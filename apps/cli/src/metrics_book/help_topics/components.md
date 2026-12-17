# Design kit components: the thirteen parts every report is built from

Build what people see from these classes before writing CSS of your own. The
kit block `mb fmt` writes into each report holds them; they draw in the
project's tokens (`mb help kit`), so a brand change restyles them.

The variant rule, as Material 3 and Apple's kits split it:

- A class says what this instance is: `mb-button`, `primary`, `destructive`.
- A `data-` attribute named as the look setting says how the project draws
  it: `data-layout`, `data-style`, `data-inset`, `data-numbered`. Take its
  value from `mb kit components --json` (`chosen`); `mb kit check` warns
  `kit.variant.stale` where a report's differs from the look.
- Native and ARIA attributes carry state: `disabled`, `aria-pressed`,
  `aria-current`, `aria-busy`.
- One other kind: a `data-` attribute that carries the data's own meaning,
  which the report writes per row: `data-outcome` (`better` or `worse`) on a
  change, `data-status` (`better`, `warning` or `worse`) on a status,
  `data-label` (the column's name) on a table cell.

A look setting a token carries, such as the card's corner, needs nothing in
the markup.

```bash
mb kit components --json   # every component, its variants and the project's choice
mb fmt                     # writes the palette, font, look and kit blocks
mb kit check --json        # a variant attribute the look no longer sets, and more
mb check                   # a missing or stale kit block is a warning
```

## Pane: `mb-pane`

For the page's main area, one per view.

- Do: put sections inside it.
- Don't: nest a pane in a pane.
- Variants: `data-inset`: `normal` or `none` (`components.page.inset`).

```html
<main class="mb-pane" data-inset="normal">
  <h1>Sales held up in November</h1>
  ...
</main>
```

## Card: `mb-card`

For one chart, one table, one tile.

- Do: one subject per card, its title inside it.
- Don't: put a card inside a card.
- Variants: `radius.card`, by `--mb-radius-card`; `shadow.card`, by `--mb-shadow-card`.

```html
<section class="mb-card">
  <h3>Orders by week</h3>
  ...
</section>
```

## Panel: `mb-panel`

For a quiet area inside a card or a page, such as filters or a note.

- Do: use the one grey (sunken), no border.
- Don't: give it a border or a second grey.

```html
<div class="mb-panel">Figures exclude test orders.</div>
```

## Glow: `mb-glow`

For the one lead picture of a reading page.

- Do: a label, the one hero figure, its change, then its trend.
- Don't: a second figure or a table on it, or two glows on a page.

```html
<div class="mb-glow">
  <p class="mb-glow-label">Net sales, 2026</p>
  <p class="mb-glow-value">DKK 8,420,000</p>
  <p class="mb-change" data-outcome="better">↑ +14.2%</p>
  <figure class="mb-trend">...</figure>
</div>
```

## KPI tile: `mb-kpi`

For one metric: value, change, optional sparkline.

- Do: the value in the numbers face, semibold, the change under it; tiles of 14rem or more share each row, so no row ends in an empty slot.
- Don't: colour the value.
- Variants: `data-layout` on `mb-kpi-row`: `cards` or `joined` (`components.kpi_tiles.layout`).

```html
<div class="mb-kpi-row" data-layout="cards">
  <div class="mb-kpi">
    <p class="mb-kpi-label">Net sales</p>
    <p class="mb-kpi-value">DKK 1,204,330</p>
    <p class="mb-change" data-outcome="better">↑ +4.2%</p>
  </div>
</div>
```

## Change: `mb-change`

For a change against the comparison.

- Do: an arrow, a sign and the value; data-outcome better or worse, from the metric's direction and the change's sign; as wide as its text; pill, on its outcome's soft ground, where a dashboard tile draws components.kpi_tiles.change pill.
- Don't: colour alone; colour a metric whose direction is neutral.
- Variants: `radius.chip`, by `--mb-radius-chip`; the class `pill`.

```html
<span class="mb-change" data-outcome="worse">↓ −1.8%</span>
```

## Status: `mb-status`

For a value its metric's format names a status for, such as Watch or At risk.

- Do: the formatted value as its text; data-status better, warning or worse, from the [status:...] tag of the format section the value shows through; inside mb-kpi-value it draws as a dot and the word, one step below the value, or at the value's size with data-figure when the section shows a figure; the tile's change line under it is muted, with no data-outcome.
- Don't: a status the format does not name; colour without the word.
- Variants: `radius.chip`, by `--mb-radius-chip`.

```html
<span class="mb-status" data-status="warning">Watch</span>
```

## Trend: `mb-trend`

For a metric over time.

- Do: current solid, previous grey, plan dashed, one axis; an optional area under the current line.
- Don't: a second axis; more than eight series.

```html
<figure class="mb-trend">
  <svg viewBox="0 0 640 160" preserveAspectRatio="none" role="img"
    aria-label="Net sales by week, this year and last">
    <line class="gridline" x1="0" y1="80" x2="640" y2="80" />
    <line class="mb-trend-baseline" x1="0" y1="159" x2="640" y2="159" />
    <path class="area" d="M0 100 L640 40 L640 160 L0 160 Z" />
    <path class="previous" d="M0 110 L640 80" />
    <path class="current" d="M0 100 L640 40" />
  </svg>
  <div class="mb-trend-axis"><span>Jan</span><span>Apr</span><span>Jul</span><span>Oct</span><span>Dec</span></div>
</figure>
```

## Table: `mb-table`

For rows of an entity or a breakdown.

- Do: numbers right-aligned in tabular figures, a sunken header, a divided list below 1024.
- Don't: scroll sideways on a phone; colour a whole row.
- Variants: `density`, by `--mb-density-row`.

```html
<div class="mb-table">
  <table>
    <thead><tr><th>Channel</th><th class="mb-table-num">Net sales</th></tr></thead>
    <tbody>
      <tr><td>Web</td><td class="mb-table-num" data-label="Net sales">812,400</td></tr>
    </tbody>
  </table>
</div>
```

## Notice: `mb-notice`

For one sentence about the data: not final, missing, late.

- Do: warning text on warning-soft, with a word, not only an icon.
- Don't: use it for marketing or success messages.

```html
<p class="mb-notice" role="note">
  <strong>Not final.</strong> November closes on 5 December.
</p>
```

## Button: `mb-button`

For an action.

- Do: one primary action per view, in accent; destructive, worse text on the plain button, for an action that removes.
- Don't: two primary buttons; a button styled as a link; a filled red button.
- Variants: `radius.control`, by `--mb-radius-button`; the class `primary` or `destructive`.

```html
<button class="mb-button primary" type="button">Download CSV</button>
<button class="mb-button" type="button">Copy link</button>
<button class="mb-button destructive" type="button">Remove filter</button>
```

## Segmented: `mb-segmented`

For two to five views of the same thing.

- Do: short labels, one selected.
- Don't: use it to move between pages.
- Variants: `data-style`: `joined` or `pills` (`components.segmented.style`).

```html
<div class="mb-segmented" data-style="joined" role="group">
  <button type="button" aria-pressed="true">Week</button>
  <button type="button" aria-pressed="false">Month</button>
</div>
```

## Section title: `mb-section-title`

For a section's name.

- Do: a claim or a question as the title.
- Don't: a label over a single card.
- Variants: `data-numbered`: `true` or `false` (`components.section_titles.numbered`).

```html
<h2 class="mb-section-title" data-numbered="false">Web carried the month</h2>
```

## Text styles: `mb-type-*`

Text outside a component takes a text style: `mb-type-display` (one hero
figure), `-title`, `-heading`, `-body`, `-ui`, `-meta` and `-label`. Each
sets its size, line height, weight and face from the tokens; `-label` also
the label face, case and tracking. A KPI value is `title`, never display.
Text drawn on an SVG chart takes a chart class, one size and weight each:
`mb-chart-headline` (the chart's one sentence), `mb-chart-value` (the value
on a mark), `mb-chart-label` (the name of a mark) and `mb-chart-axis` (the
ticks). They set `fill`, so write no `font-size` or `font-weight` on a chart.

## States

States belong to each component; never draw your own. Hover, pressed and
disabled mix the content's colour over its ground at --mb-state-hover,
-pressed and -disabled. Focus is the accent ring, on keyboard focus only.
Empty is `mb-empty`: one sentence on what is missing and one action.
Loading is `mb-loading`, the size of what it stands for; it holds still
under reduced motion. Error is `mb-error`: the engine's error, next to its
block. With more contrast asked for, muted text draws as secondary and a
hairline as an input edge.
