---
name: design-with-the-kit
description: Use before building or restyling a report, or anything else people see, so it is written in the project's --mb- tokens and checked as rendered images.
---

# Design with the kit

Read `mb help kit` first: the tokens, what each colour may colour and the
layouts. Read [appearance](https://metricsbook.io/docs/guides/appearance/)
for the brand, and [report interactions](https://metricsbook.io/docs/concepts/report-interactions/)
for a report's filters and drill-downs. Custom blocks (`blocks/*.js`) do not
get the `--mb-` tokens yet; there, keep to the frame's `--anfra-` theme.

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
6. Run `mb check` and fix every finding, warnings included.
7. Render it and read the images at 375, 768, 1280 and 1920 pixels, in light
   and in dark, before you call it done. Show the person the PNGs.

## A report's style

```css
.answer {
  font: 600 var(--mb-type-display) / var(--mb-leading-display) var(--mb-font-numbers);
  color: var(--mb-ink);
}
.card {
  background: var(--mb-surface);
  border-radius: var(--mb-radius-card);
  box-shadow: var(--mb-shadow-card);
  padding: var(--mb-density-pad);
}
.label {
  font: 500 var(--mb-type-label) / var(--mb-leading-label) var(--mb-font-labels);
  text-transform: var(--mb-label-case);
  letter-spacing: var(--mb-label-tracking);
  color: var(--mb-ink-muted);
}
.filter:focus-visible {
  outline: var(--mb-focus-width) solid var(--mb-accent);
  outline-offset: var(--mb-focus-offset);
}
.row:hover {
  background: color-mix(in srgb, var(--mb-ink) var(--mb-state-hover), var(--mb-surface));
  transition: background var(--mb-motion-short) var(--mb-ease);
}
```

## Writing on screen

A button starts with a verb and says what happens. An error sits next to its
cause and says how to fix it. An empty state says what is missing and offers
the next step. Column headings are short nouns. Sentence case everywhere.
