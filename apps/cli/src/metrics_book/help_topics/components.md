# Design kit components: the twelve parts every report is built from

Build what people see from these classes before writing CSS of your own. The
kit block `mb fmt` writes into each report holds them; they draw in the
project's tokens (`mb help kit`), so a brand change restyles them. A variant
the project picks in its look is a data attribute named as the setting: take
its value from `mb kit components --json` (`chosen`). A variant a token
carries needs nothing in the markup.

```bash
mb kit components --json   # every component, its variants and the project's choice
mb fmt                     # writes the palette, font, look and kit blocks
mb check                   # a missing or stale kit block is a warning
```

## Sheet: `mb-sheet`

For the page's main area, one per view.

- Do: put sections inside it.
- Don't: nest a sheet in a sheet.
- Variants: `data-inset`: `normal` or `none` (`components.page.inset`).

```html
<main class="mb-sheet" data-inset="normal">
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

- Do: put one sheet or one figure on it.
- Don't: put data on it, or use two on a page.

```html
<figure class="mb-glow">
  <svg class="mb-trend" viewBox="0 0 640 200" role="img">...</svg>
</figure>
```

## KPI tile: `mb-kpi`

For one metric: value, change, optional sparkline.

- Do: the value in the numbers face, the change beside it.
- Don't: colour the value.
- Variants: `data-layout`: `cards` or `joined` (`components.kpi_tiles.layout`).

```html
<div class="mb-kpis" data-layout="cards">
  <div class="mb-kpi">
    <p class="mb-kpi-label">Net sales</p>
    <p class="mb-kpi-value">DKK 1,204,330</p>
    <p class="mb-change" data-direction="better">↑ +4.2%</p>
  </div>
</div>
```

## Change: `mb-change`

For a change against the comparison.

- Do: an arrow, a sign and the value, better or worse by the metric's direction.
- Don't: colour alone; colour a metric whose direction is neutral.
- Variants: `radius.chip`, by `--mb-radius-chip`.

```html
<span class="mb-change" data-direction="worse">↓ −1.8%</span>
```

## Trend: `mb-trend`

For a metric over time.

- Do: current solid, previous grey, plan dashed, one axis.
- Don't: a second axis; more than eight series.

```html
<svg class="mb-trend" viewBox="0 0 640 200" role="img"
  aria-label="Net sales by week, this year and last">
  <line class="grid" x1="0" y1="100" x2="640" y2="100" />
  <path class="previous" d="M0 120 L640 90" />
  <path class="current" d="M0 110 L640 60" />
  <text x="0" y="196">Jan</text>
</svg>
```

## Table: `mb-table`

For rows of an entity or a breakdown.

- Do: numbers right-aligned in tabular figures, a sticky sunken header, cards below 1024.
- Don't: scroll sideways on a phone; colour a whole row.
- Variants: `density`, by `--mb-density-row`.

```html
<div class="mb-table">
  <table>
    <thead><tr><th>Channel</th><th class="num">Net sales</th></tr></thead>
    <tbody>
      <tr><td>Web</td><td class="num" data-label="Net sales">812,400</td></tr>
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

- Do: one primary action per view, in accent.
- Don't: two primary buttons; a button styled as a link.
- Variants: `radius.control`, by `--mb-radius-button`; the class `primary`.

```html
<button class="mb-button primary" type="button">Download CSV</button>
<button class="mb-button" type="button">Copy link</button>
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

## States

States belong to each component; never draw your own. Hover, pressed and
disabled mix the content's colour over its ground at --mb-state-hover,
-pressed and -disabled. Focus is the accent ring, on keyboard focus only.
Empty is `mb-empty`: one sentence on what is missing and one action.
Loading is `mb-loading`, the size of what it stands for; it holds still
under reduced motion. Error is `mb-error`: the engine's error, next to its
block. With more contrast asked for, muted text draws as secondary and a
hairline as an input edge.
