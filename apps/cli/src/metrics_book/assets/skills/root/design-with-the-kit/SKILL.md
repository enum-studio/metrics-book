---
name: design-with-the-kit
description: Use before building or restyling a report, or anything else people see, so it is written in the project's --mb- tokens and checked as rendered images.
---

# Design with the kit

Read `mb help kit` first: the tokens, what each colour may colour and the
layouts. Then `mb help components`: the twelve components every report is
built from, each with its markup. Read [appearance](https://metricsbook.io/docs/guides/appearance/)
for the brand, and [report interactions](https://metricsbook.io/docs/concepts/report-interactions/)
for a report's filters and drill-downs. Custom blocks (`blocks/*.js`) get the
same `--mb-` tokens and kit block as reports, with `.dark` on the frame's
root in dark mode, so their HTML uses the same components.

1. Pick the layout before any markup. A report opens with the question as its
   title, then its filters, then the answer as one figure or table, then what
   explains it. A dashboard opens with its KPI row. Below 1024 pixels every
   block is full width and a table becomes a list, one block per row.
2. Use kit components first: `mb-pane`, `mb-card`, `mb-kpi`, `mb-table`,
   `mb-button` and the rest. They carry their states, focus ring, phone layout
   and dark mode, so you draw none of those. Run `mb kit components --json` and
   write each variant the project chose (`chosen`) as its data attribute, such
   as `data-layout="joined"`. A class says what an instance is (`primary`,
   `destructive`), a `data-` attribute how the look draws it, and native or ARIA
   attributes its state (`disabled`, `aria-pressed`). Text outside a component
   takes a `mb-type-*` text style.
3. Write your own CSS only for the layout around the components, and write
   every size, space, corner, shadow, face and colour in it as a `--mb-`
   token. `mb brand show --json` lists each one with its value in each mode.
   A literal such as `14px`, `#1f4a3a` or `border-radius: 6px` is a bug:
   the next brand change will not reach it.
4. Use each colour only for what it may colour: a ground as `background`,
   an ink as `color`, a chart role as SVG `fill` or `stroke`. The accent fills
   the one primary action of a view. `better` and `worse` always come with an
   arrow and a sign.
5. Never pick a colour, corner or face for the brand by hand. When the look is
   wrong, change it with `mb brand` and show the person (`mb help brand`).
6. Run `mb fmt`. It writes the palette, font, look and kit blocks into each
   report. Never edit inside those blocks.
7. Prove it in three layers, in this order, and say which ran:
   - **Files.** Run `mb kit check --json` and fix every refusal: from project
     format 2 every kit finding but `kit.variant.stale` refuses. Each names
     the file, the line, the selector and the token to use instead, or the
     composition rule (at most eight KPI tiles a row, one `mb-glow`, one
     `mb-button primary`); `kit.file.encoding` names a file to save as
     UTF-8. Then run `mb check` and fix every finding, warnings included.
   - **The render.** With the dev stack up (`mb dev up --json`), run
     `mb kit preview <page or report> --json`. It shoots 1920, 1280, 768 and
     375 pixels wide in each mode and refuses what it measures: contrast,
     text under 11 px, text that cannot grow to 200%, a chart with no label,
     a page that scrolls sideways, cut text, a target under 44 px at 375,
     more than eight series and console errors. Each finding has an
     `owner`: fix every `project` finding with its suggestion and run it
     again until it exits 0. `core` findings (severity info) are the app
     shell's to fix and never change the exit code; report them to the
     person instead.
   - **Eyes.** Read every PNG it lists before you call it done, and show
     them to the person: one primary action, the KPI row first, nothing
     scrolling sideways, numbers aligned, dark as readable as light.
   If you could not run a layer, such as the render without Docker, say so.

## A report built from the kit

A KPI row, a card with its trend and a table, and the one primary action. The
only CSS of the report's own is the grid around the cards.

```html
<main class="mb-pane" data-inset="normal">
  <h1>Web carried November while stores held level</h1>
  <button class="mb-button primary" type="button">Download CSV</button>
  <div class="mb-kpi-row" data-layout="cards">
    <div class="mb-kpi">
      <p class="mb-kpi-label">Net sales</p>
      <p class="mb-kpi-value">EUR 412,380</p>
      <p class="mb-change" data-outcome="better">↑ +6.2%</p>
    </div>
  </div>
  <h2 class="mb-section-title" data-numbered="false">Which channel grew?</h2>
  <div class="cards">
    <section class="mb-card">
      <h3>Net sales by week, EUR thousands</h3>
      <figure class="mb-trend">
        <svg viewBox="0 0 640 160" preserveAspectRatio="none" role="img">
          <path class="previous" d="M0 110 L640 80" />
          <path class="current" d="M0 100 L640 40" />
        </svg>
        <div class="mb-trend-axis"><span>1 Nov</span><span>30 Nov</span></div>
      </figure>
    </section>
    <section class="mb-card">
      <h3>Net sales by channel</h3>
      <div class="mb-table">
        <table>
          <thead><tr><th>Channel</th><th class="mb-table-num">Net sales</th></tr></thead>
          <tbody>
            <tr><td>Web</td><td class="mb-table-num" data-label="Net sales">298,100</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</main>
```
```css
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(22rem, 1fr));
  gap: var(--mb-density-gap);
}
```

A KPI figure is `title` size, not `display`: `display` is for one hero figure a
view leads with. Tiles fill their row and numbers never wrap; `mb-kpi-row` does
both. `data-outcome` on a change is `better` or `worse`: the metric's direction
applied to the change's sign, never the direction itself. A trend's labels go in
`mb-trend-axis` under the plot, so they stay readable on a phone. A table cell's
`data-label` names its column where a row becomes a block below 1024 pixels. A
loading block is `mb-loading`, an empty one `mb-empty` with one sentence and one
action, a failed one `mb-error` with the engine's error.

A custom block (`blocks/*.js`) gets the tokens and the kit block: its own
HTML uses the kit's classes, such as `mb-kpi-row` or `mb-table`, and draws
what the kit lacks in `--mb-` tokens to the same rules. Draw focus and hover only on
their state, never at rest, and a tooltip on `var(--mb-tooltip-ground)` with
`var(--mb-tooltip-ink)`, which the look's `components.tooltip.style` sets.

Never draw glass in a report or a custom block: `material: glass` frosts only
the app's floating layer, and its `--mb-material-*` tokens reach no report or
block. When a person asks for glass, set it and run `mb brand check`, which
warns `brand.material.opaque` with the role to change if the glass draws solid.

## Writing on screen

A button starts with a verb and says what happens. An error sits next to its
cause and says how to fix it. An empty state says what is missing and offers
the next step. Column headings are short nouns. Sentence case everywhere.
