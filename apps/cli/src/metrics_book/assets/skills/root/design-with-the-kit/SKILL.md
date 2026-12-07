---
name: design-with-the-kit
description: Use before building or restyling a report, or anything else people see, so it is written in the project's --mb- tokens and checked as rendered images.
---

# Design with the kit

Read `mb help kit` first: the tokens, what each colour may colour and the
layouts. Then `mb help components`: the twelve components every report is
built from, each with its markup. Read [appearance](https://metricsbook.io/docs/guides/appearance/)
for the brand, and [report interactions](https://metricsbook.io/docs/concepts/report-interactions/)
<<<<<<< HEAD
for a report's filters and drill-downs. Custom blocks (`blocks/*.js`) get the
same `--mb-` tokens as reports, with `.dark` on the frame's root in dark mode.
=======
for a report's filters and drill-downs. Custom blocks (`blocks/*.js`) do not
get the `--mb-` tokens or the components yet; there, keep to the frame's
`--anfra-` theme.
>>>>>>> 96ca85e (Add the design kit's components and write them into reports)

1. Pick the layout before any markup. A report opens with the question as its
   title, then its filters, then the answer as one figure or table, then what
   explains it. A dashboard opens with its KPI row. Below 1024 pixels every
   block is full width and a table becomes one card per row.
2. Use kit components first: `mb-sheet`, `mb-card`, `mb-kpi`, `mb-table`,
   `mb-button` and the rest. They carry their states, focus ring, phone
   layout and dark mode, so you draw none of those. Run
   `mb kit components --json` and write each variant the project chose
   (`chosen`) as its data attribute, such as `data-layout="joined"`.
3. Write your own CSS only for the layout around the components, and write
   every size, space, corner, shadow, face and colour in it as a `--mb-`
   token. `mb brand show --json` lists each one with its value in each mode.
   A literal such as `14px`, `#1f4a3a` or `border-radius: 6px` is a bug:
   the next brand change will not reach it.
4. Use each colour only for what it may colour: a ground as `background`,
   an ink as `color`, a chart role as SVG `fill` or `stroke`. The accent fills
   the one primary action of a view. `better` and `worse` always come with an
   arrow and a sign.
5. Never pick a colour, corner or face for the brand by hand. When the look
   is wrong, change the brand with `mb brand` and show the person
   (`mb help brand`).
6. Run `mb fmt`. It writes the palette, font, look and kit blocks into each
   report. Never edit inside those blocks.
<<<<<<< HEAD
6. Run `mb kit check --json` and fix every warning: each names the file,
   the line, the selector and the token to use instead. Then run
   `mb check` and fix every finding, warnings included.
7. Render it and read the images at 375, 768, 1280 and 1920 pixels, in light
=======
7. Run `mb check` and fix every finding, warnings included.
8. Render it and read the images at 375, 768, 1280 and 1920 pixels, in light
>>>>>>> 96ca85e (Add the design kit's components and write them into reports)
   and in dark, before you call it done. Show the person the PNGs.

## A report built from the kit

<<<<<<< HEAD
A KPI tile reads as a label, a figure and its change. The figure is `title`
size, not `display`: `display` is for one hero figure a view leads with.
Tiles share the row in a grid that fills it, with a hairline border and the
card shadow. Numbers never wrap.

```css
.tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
  gap: var(--mb-density-gap);
}
.tile {
  display: flex;
  flex-direction: column;
  gap: var(--mb-space-1);
  padding: var(--mb-density-pad);
  border: 1px solid var(--mb-border);
  border-radius: var(--mb-radius-card);
  background: var(--mb-surface);
  box-shadow: var(--mb-shadow-card);
}
.tile-label {
  font: 400 var(--mb-type-meta) / var(--mb-leading-meta) var(--mb-font-labels);
  text-transform: var(--mb-label-case);
  letter-spacing: var(--mb-label-tracking);
  color: var(--mb-ink-secondary);
}
.tile-value {
  font: 600 var(--mb-type-title) / var(--mb-leading-title) var(--mb-font-numbers);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.change {
  font: 400 var(--mb-type-meta) / var(--mb-leading-meta) var(--mb-font-text);
  font-variant-numeric: tabular-nums;
}
.change.better {
  color: var(--mb-better);
}
.chip {
  padding: var(--mb-space-1) var(--mb-space-3);
  border: 1px solid var(--mb-border);
  border-radius: var(--mb-radius-chip);
  font: 400 var(--mb-type-ui) / var(--mb-leading-ui) var(--mb-font-text);
}
.chip:focus-visible {
  outline: var(--mb-focus-width) solid var(--mb-accent);
  outline-offset: var(--mb-focus-offset);
}
tr:hover td {
  background: color-mix(in srgb, var(--mb-ink) var(--mb-state-hover), var(--mb-surface));
  transition: background var(--mb-duration-short) var(--mb-ease);
}
```
=======
A KPI row, a card with its trend and a table, and the one primary action.
The only CSS of the report's own is the grid around the cards.
>>>>>>> 96ca85e (Add the design kit's components and write them into reports)

```html
<main class="mb-sheet" data-inset="normal">
  <h1>Web carried November while stores held level</h1>
  <p class="mb-notice" role="note">
    <strong>Not final.</strong> November closes on 5 December.
  </p>
  <div class="mb-segmented" data-style="joined" role="group">
    <button type="button" aria-pressed="true">Month</button>
    <button type="button" aria-pressed="false">Quarter</button>
  </div>
  <button class="mb-button primary" type="button">Download CSV</button>
  <div class="mb-kpis" data-layout="cards">
    <div class="mb-kpi">
      <p class="mb-kpi-label">Net sales</p>
      <p class="mb-kpi-value">EUR 412,380</p>
      <p class="mb-change" data-direction="better">↑ +6.2%</p>
    </div>
  </div>
  <h2 class="mb-section-title" data-numbered="false">Which channel grew?</h2>
  <div class="cards">
    <section class="mb-card">
      <h3>Net sales by week, EUR thousands</h3>
      <svg class="mb-trend" viewBox="0 0 640 200" role="img"
        aria-label="Net sales by week, this year and last">
        <path class="previous" d="M0 120 L640 90" />
        <path class="current" d="M0 110 L640 60" />
      </svg>
    </section>
    <section class="mb-card">
      <h3>Net sales by channel</h3>
      <div class="mb-table">
        <table>
          <thead><tr><th>Channel</th><th class="num">Net sales</th></tr></thead>
          <tbody>
            <tr><td>Web</td><td class="num" data-label="Net sales">298,100</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</main>
```

<<<<<<< HEAD
Draw a focus ring and a hover only on their state, never at rest. Filters
are outline chips; the accent fills only the one primary action.
Draw a tooltip on `var(--mb-tooltip-ground)` with `var(--mb-tooltip-ink)`;
the look's `components.tooltip.style` sets them.
=======
```css
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(22rem, 1fr));
  gap: var(--mb-density-gap);
}
```

A KPI figure is `title` size, not `display`: `display` is for one hero figure
a view leads with. Tiles fill their row and numbers never wrap; `mb-kpis`
does both. A table cell's `data-label` names its column on the card a row
becomes below 1024 pixels. A loading block is `mb-loading`, an empty one
`mb-empty` with one sentence and one action, a failed one `mb-error` with
the engine's error.

## A custom block

A custom block (`blocks/*.js`) does not get the kit block yet. Draw it in the
frame's `--anfra-` theme, and keep to the same rules: a label, a figure and
its change; one primary action; states only on their state.
>>>>>>> 96ca85e (Add the design kit's components and write them into reports)

## Writing on screen

A button starts with a verb and says what happens. An error sits next to its
cause and says how to fix it. An empty state says what is missing and offers
the next step. Column headings are short nouns. Sentence case everywhere.
