---
name: design-with-the-kit
description: Use before building or restyling a report, or anything else people see, so it is written in the project's --mb- tokens and checked as rendered images.
---

# Design with the kit

Read `mb help kit` first: the tokens, what each colour may colour and the
layouts. Read [appearance](https://metricsbook.io/docs/guides/appearance/)
for the brand, and [report interactions](https://metricsbook.io/docs/concepts/report-interactions/)
for a report's filters and drill-downs. Custom blocks (`blocks/*.js`) get the
same `--mb-` tokens as reports, with `.dark` on the frame's root in dark mode.

1. Pick the layout before any markup. A report opens with the question as its
   title, then its filters, then the answer as one figure or table, then what
   explains it. A dashboard opens with its KPI row. Below 1024 pixels every
   block is full width and a table becomes one card per row.
2. Write every size, space, corner, shadow, face and colour as a `--mb-`
   token. `mb brand show --json` lists each one with its value in each mode.
   A literal such as `14px`, `#1f4a3a` or `border-radius: 6px` is a bug:
   the next brand change will not reach it.
3. Use each colour only for what it may colour: a ground as `background`,
   an ink as `color`, a chart role as SVG `fill` or `stroke`. The accent fills
   the one primary action of a view. `better` and `worse` always come with an
   arrow and a sign.
4. Never pick a colour, corner or face for the brand by hand. When the look
   is wrong, change the brand with `mb brand` and show the person
   (`mb help brand`).
5. Run `mb fmt`. It writes the palette, font and look blocks into each
   report. Never edit inside those blocks.
6. Run `mb kit check --json` and fix every warning: each names the file,
   the line, the selector and the token to use instead. Then run
   `mb check` and fix every finding, warnings included.
7. Render it and read the images at 375, 768, 1280 and 1920 pixels, in light
   and in dark, before you call it done. Show the person the PNGs.

## A report's style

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

```html
<div class="tile">
  <div class="tile-label">Net sales</div>
  <div class="tile-value">EUR 412,380</div>
  <div class="change better">↑ +EUR 24,050 (+6.2%) better</div>
</div>
```

Draw a focus ring and a hover only on their state, never at rest. Filters
are outline chips; the accent fills only the one primary action.
Draw a tooltip on `var(--mb-tooltip-ground)` with `var(--mb-tooltip-ink)`;
the look's `components.tooltip.style` sets them.

Never draw glass in a report or a custom block. The look's `material: glass`
frosts only the app's floating layer; its `--mb-material-*` tokens are not
in a report's look block or a block's frame. When a person asks for glass,
set `material: glass` and run `mb brand check`: a palette whose glass draws
solid warns `brand.material.opaque` with the role to change.

## Writing on screen

A button starts with a verb and says what happens. An error sits next to its
cause and says how to fix it. An empty state says what is missing and offers
the next step. Column headings are short nouns. Sentence case everywhere.
