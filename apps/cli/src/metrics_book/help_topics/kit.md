# Design kit: the tokens every report is written in

Build what people see from the kit's components first
(`mb help components`), and write every size, space, corner, shadow, face
and colour of your own CSS as a `--mb-` token, never as a literal. The project's values
sit in two blocks `mb fmt` writes into each report: the palette block
(colours) and the look block (the rest). After them `mb fmt` writes the kit
block, the core's `kit.css`: the components, drawn only in those tokens.
Change the brand to change a value, never a block (`mb help brand`).
Custom blocks (`blocks/*.js`) get the same tokens and the kit block: the
host writes both into the block's frame, with `.dark` on its root in dark
mode, so a block's own HTML may use the kit's classes. A face from the project's own font files is drawn in the
`font` pin there too.

```bash
mb help components         # the thirteen components, their variants and markup
mb kit components --json   # the same, with the variant this project chose
mb brand show --json       # tokens: every --mb- token and its value, per mode
mb fmt                     # writes the palette, font, look and kit blocks
mb kit check --json        # every literal and misused colour, with the token to use
mb check                   # checks changed files and warns on the newer kit rules
mb brand preview --png .metrics_book/state/brand --json   # files and swatches
mb kit preview <page or report> --json   # the render: shots and measurements
mb kit preview --specimen --json         # every component and the sign-in page
```

Read the PNGs before you call a look done.

## The kit block

`mb fmt` writes it after the look block, between `/* kit <version>: ... */`
and `/* kit end */`, and replaces it when the core's kit changes. A missing,
doubled or stale kit block is a warning (`kit.block.missing`,
`kit.block.duplicate`, `kit.block.stale`) that `mb fmt` fixes; it never fails
a check. Only the core's exact block counts as one: anything else between
kit markers is the report's own CSS and is checked as such. The template
lock leaves all three blocks out.

## Prove it in three layers

Say which layers you ran when you report the work.

1. **Files**: `mb kit check` and `mb check`, no Docker. Literals,
   misused colours and compositions are checked below.
2. **The render**: `mb kit preview <page or report> --json`, on the local
   dev stack. It starts nothing: without a running stack it refuses
   `kit.preview.no_stack`; run `mb dev up --json` first. It runs the build
   chain as `mb dev run chain --wait` does, then shoots the page or report
   at 1920x1080, 1280x800, 768x1024 and 375x812 in each mode `brand.modes`
   offers, as the stored previews do (`--size` picks fewer). The job writes
   the PNGs and `measurements.json` to a volume of the dev stack, and the
   command copies them into
   `.metrics_book/state/kit-preview/<kind>-<target>/` and lists each PNG
   with its size and mode. A folder there that it cannot write refuses
   `kit.preview.failed` with the command that removes it. Each finding names the size, mode and CSS
   selector in `field`, and its `owner`:

   - `project`: what the project's files draw. A report, a custom block's
     frame, the text a page's YAML fills into a page block, and a prose
     block's links. These
     refuse (exit 1); fix each with its suggestion.
   - `core`: the app shell's own controls, links, tables and charts, such
     as a table's sort buttons or CSV link, a segmented control or a trend
     chart. They come
     with `severity: info`, leave the exit code alone, and are the core's to
     fix: report them, do not work around them.

   A run still going when the wait ends refuses `kit.preview.pending`; its
   suggestion waits for that same run with `--request <id>`. `--timeout`
   defaults to the job's 900 s, its 60 s wait for the api and a minute.

   | Code | Refuses | Suggestion |
   |---|---|---|
   | `kit.render.contrast` | text under 4.5:1 on what is behind it, 3:1 for large text (24 px, or 18.67 px at 700); a disabled control is skipped; the colours are named by role, never by hex | the text role that passes on that ground |
   | `kit.render.min_size` | visible text under 11 px, paragraph text under 12 px | `var(--mb-type-meta)` |
   | `kit.render.zoom` | overflow or cut text at 1280 with every px `--mb-type-*` and `--mb-leading-*` token doubled | the fixed `height`, `width` or `white-space: nowrap` that kept it from wrapping |
   | `kit.render.chart_label` | a chart (`data-mb-chart`, or an SVG or canvas of at least 120 by 80 outside a button and not `aria-hidden`) with no accessible name, or no visible summary or table; an SVG or canvas inside a `data-mb-chart` or `role="img"` element is that element's chart | `data-mb-chart` or `role="img"` with an `aria-label` on the element that holds the chart, and the one-line summary under its title |
   | `kit.render.overflow` | a page or frame wider than its window | the block that caused it |
   | `kit.render.clipped` | text cut off without an ellipsis | the component's truncation, or a wider block |
   | `kit.render.tap` | a control under 44 px at 375 | the kit component for it |
   | `kit.render.series` | a chart with more than eight line colours, or a `data-mb-series` over eight | the top seven and "Other", or `data-mb-series` |
   | `kit.render.error` | a console error or a refused request, redacted, or a frame the script could not measure | read the redacted line and the PNG, then fix the failing query or block; a frame not measured never passes: run it again |

   A chart's summary is a visible `figcaption`, an element with
   `data-mb-summary` in its figure or card, or visible text its
   `aria-describedby` names; an SVG `<desc>` does not count. A visible table
   of its values counts too. A link to a CSV does not. Series are the
   distinct colours of its lines; fills are never counted, so bars coloured
   one by one and a heatmap are not series. A chart that declares
   `data-mb-series` on its `data-mb-chart` element is not counted: the
   number it declares is checked instead.
3. **Eyes**: read every PNG yourself and show them to the person. Look for
   one primary action, the KPI row first, nothing scrolling sideways,
   numbers aligned in their column, and dark as readable as light.

## The specimen

`mb kit preview --specimen --json` shoots the kit's own sheet,
`/kit-preview`, and the api's sign-in page, `/sign-in`, through the same
job, sizes, modes, measurements, `--json` shape and exit codes as a page.
It takes no page or report: both together exit 2. The sheet draws every
component of `mb help components` in this project's look with fixed sample
text and no data, each hover, pressed, focus, disabled and selected state
beside its rest state. The sign-in page is opened as anyone opens it. PNGs
are `kit-<size>-<mode>.png` and `sign-in-<size>-<mode>.png` under
`.metrics_book/state/kit-preview/specimen/`; each PNG and finding names its
`page`. Every specimen finding is the core's, so it informs and leaves the
exit code alone: it shows what this look does to the core's components.

Run it after any change to the look, the palette or the fonts. Look for
the same things as on a page, and in particular: a primary button whose
label still reads on the accent in both modes, a focus ring you can see on
every ground, disabled controls that look disabled but stay legible, the
selected segment told apart without colour alone, table numbers aligned,
every control at least 44 px at 375, and the sign-in page's logo and
mark, title and buttons in this look. `mb brand preview` no longer draws
components; it draws the files and a swatch sheet of every colour role
by group, with a ratio and a pass or fail mark only where a rule holds
it: text at 4.5:1 on the grounds it sits on, graphics at 3:1.

## The tokens

| Group | Tokens | Set by the project |
|---|---|---|
| Colour | the palette's roles: `--mb-page`, `--mb-surface`, `--mb-ink`, `--mb-accent`, `--mb-better`, `--mb-cat-1` and the rest | yes, by `mb brand theme`, `accent` or `palette` |
| Type size | `--mb-type-title` 28px, `-heading` 20, `-body` 15, `-ui` 13, `-meta` 12, `-label` 11, `-display` (one hero figure, capped) | no |
| Line height | `--mb-leading-title` 36px, `-heading` 28, `-body` 22, `-ui` 18, `-meta` 16, `-label` 16, `-display` 1.1 | no |
| Face | `--mb-font-text`, `-display`, `-numbers`, `-labels`, `--mb-label-case`, `--mb-label-tracking`; `--mb-label-case-kpi` only when `fonts.labels.kpi_case` is set, read by `.mb-kpi-label` and `.mb-glow-label`, falling back to `--mb-label-case` | yes, by the look's `fonts` |
| Space | `--mb-space-1` to `--mb-space-8`, 4 to 32px in steps of 4 | no |
| Density | `--mb-density-row`, `-pad`, `-gap` | yes, `comfortable` or `compact` |
| Corner | `--mb-radius-control`, `-button`, `-card`, `-chip`, `-nav-item`, `-pane`, `-pill`, `-circle` | yes, by the look's `radius`, except pane, pill and circle |
| Shadow | `--mb-shadow-card`, `--mb-shadow-pane` | the card's, by the look's `shadow` |
| Measure | `--mb-read-max` 860px, the widest a line of text runs | no |
| State | `--mb-state-hover` 8%, `-pressed` 10%, `-dragged` 16%, `-disabled` 38%, `-disabled-container` 10% | no |
| Focus | `--mb-focus-width` 2px, `--mb-focus-offset` 2px, drawn in `accent` | no |
| Motion | `--mb-duration-short` 200ms, `-medium` 280ms, `--mb-ease`; both 0ms under reduced motion | no |
| Tooltip ground | `--mb-tooltip-ground`: a tooltip's background, `surface-raised`, or `ink` when inverse | yes, by the look's `components.tooltip.style` |
| Tooltip text | `--mb-tooltip-ink`: a tooltip's text, `ink`, or `surface` when inverse | yes, by the look's `components.tooltip.style` |
| Large headings | `--mb-type-section` 19px, `--mb-leading-section` 26px and `--mb-weight-heading` 500, read by `.mb-section-title`; `--mb-type-page` 34px, the app's page titles only | only with `fonts.headings: large` |
| Tile text | `--mb-weight-kpi` 600: a tile's name and change | only with `components.kpi_tiles.text: bold` |
| Tile tracking | `--mb-label-tracking-kpi` 0em: a tile's name in its own case | only with capital labels and `fonts.labels.kpi_case: none` |
| Chosen choice | `--mb-selected-ground`, `--mb-selected-ink`: the chosen one of a row of choices and its focus ring | only with `components.segmented.selected: filled` |
| Card table | `--mb-radius-table`, `--mb-shadow-table`, `--mb-table-head`, `-row` 44px, `-ink`, `-weight` 600, `-label` 400 | only with `components.table.style: card` |
| Section rule (the app only) | `--mb-section-rule` 0px: no line beside a section's title | only with `components.section_titles.rule: false` |
| Glass (the app only) | `--mb-material-ground`, `--mb-material-blur`, `--mb-material-edge` | drawn by the look's `material: glass`; the ground's opacity is computed per palette, over `page`, `surface`, `sunken`, `accent` and the chart series, never `ink` |

Glass is the app's floating layer, never content: the stuck filter bar, the
phone top bar, menus, popovers, the command menu and `raised` tooltips. The
phone bar of a sidebar in the brand's colour, the default, or of a dark rail is
solid. The three glass tokens reach the app through `look.css` alone. A report's look
block and a custom block's frame do not carry them, so a report or a block
never draws glass; `mb brand show --json` lists the opacity each mode keeps
under `material`, not under `tokens`.

A weight is 400, 500 or 600, the weights the kit draws in. Text is never
smaller than 11px, and only a label is that small.

Text drawn on an SVG chart takes a class, so a chart never picks its own
size, weight or face: `mb-chart-headline` (its one sentence),
`mb-chart-value` (the value on a mark), `mb-chart-label` (the name of a mark)
and `mb-chart-axis` (the ticks). Each sets its `fill` too. Draw the SVG at its
size on the screen, with its `viewBox` set from `clientWidth` and
`clientHeight` and again when a `ResizeObserver` fires: a fixed `viewBox` at
100% width makes the text grow with the window.

A state is the content's colour laid over its ground at that strength:

```css
.row:hover {
  background: color-mix(in srgb, var(--mb-ink) var(--mb-state-hover), var(--mb-surface));
}
.button:focus-visible {
  outline: var(--mb-focus-width) solid var(--mb-accent);
  outline-offset: var(--mb-focus-offset);
}
```

`--mb-font` in a report's font block is the text role's face, the
project's own or a pinned one. The font block also loads the project's own
font files, each as an `@font-face` at `/brand/fonts/<file>`, so
`--mb-font-text` and the other roles draw an own face in a report and a
custom block as in the app. A font block that differs from the one `mb fmt`
writes is a warning, `brand.font_block_faces`, never a failure, until
`mb fmt`.

Not yours to write: the core's own names (`--bg`, `--raised`, `--ink-2`,
`--accent-hover`, `--type-hero`). The core's `--raised` is not the palette's
`--mb-surface-raised`.

## If you know Material 3 or Apple's kits

Our names are kept where the two kits disagree: M3's title is smaller than its
headline, and HIG's headline is body-sized bold. A KPI value is
`--mb-type-title`, never display.

| You know it as | Here |
|---|---|
| M3 headline-medium; HIG Title 1 | `--mb-type-title` |
| M3 title-large; HIG Title 3 | `--mb-type-heading` |
| M3 body-medium or body-large; HIG Body or Subheadline | `--mb-type-body` |
| M3 label-large (button text); HIG Footnote | `--mb-type-ui` |
| M3 body-small; HIG Caption 1 | `--mb-type-meta` |
| M3 label-small; HIG Caption 2 | `--mb-type-label` |
| M3 display (a KPI value is `title`, not display) | `--mb-type-display`, one hero figure |
| M3 on-surface, on-surface-variant; HIG label, secondaryLabel, tertiaryLabel | `ink`, `ink-secondary`, `ink-muted` |
| M3 primary, on-primary, primary-container; HIG accentColor | `accent`, `accent-ink`, `accent-soft` |
| M3 outline-variant, outline; HIG separator | `border`, `input` |
| M3 surface-container-high; HIG elevated background | `surface-raised` |
| M3 error | `worse` |
| M3 filled button; HIG prominent, primary role | `mb-button primary` |
| M3 outlined button; SwiftUI `.bordered` | `mb-button` |
| HIG destructive role | `mb-button destructive` |
| M3 main pane (not a sheet, which is a modal in both kits) | `mb-pane`, with `--mb-radius-pane` and `--mb-shadow-pane` |
| M3 connected button group, segmented button; HIG segmented control | `mb-segmented` |
| M3 outlined cards in a row; SwiftUI `LazyVGrid` of `GroupBox`es | `mb-kpi-row` of `mb-kpi` tiles |
| material-web `md-typescale-*` classes; SwiftUI `.font(.title)` text styles (size, leading and weight) | `.mb-type-display`, `-title`, `-heading`, `-body`, `-ui`, `-meta`, `-label` |
| Swift Charts `AxisGridLine`, axis value labels | `.gridline` in `mb-trend`, labels in `mb-trend-axis` |
| M3 and HIG selected or pressed state; HIG `isEnabled` | `aria-pressed`, `aria-current`, `disabled`: state is never a class |
| M3 elevation level | `--mb-shadow-card` |
| M3 corner-full; SwiftUI Capsule | `--mb-radius-pill` |
| SwiftUI Circle | `--mb-radius-circle` |
| SwiftUI `.material` / `Material.regular`; Liquid Glass (M3 has no glass) | the look's `material: glass`, drawn through `--mb-material-ground`, `-blur` and `-edge` in the app only. Ours is the regular variant alone, and its opacity is computed per palette, not chosen |
| M3 motion duration short and medium | `--mb-duration-short`, `--mb-duration-medium` |
| M3 disabled container opacity | `--mb-state-disabled-container` |

## What each colour may colour

| Roles | Use as |
|---|---|
| `page`, `sunken`, `accent-soft`, `nav-highlight`, `badge`, `*-soft` | `background` |
| `surface`, `surface-raised` | `background`, and the SVG `stroke` that keeps a chart's text or mark clear of what is under it |
| `ink`, `ink-secondary`, `ink-muted` | `color`, `fill` of SVG text, and `border-top` or `border-bottom` for the rule above or under a total in a statement |
| `accent` | `background`, `color`, `outline`, `border`, `box-shadow` (a focus ring) |
| `accent-ink`, `badge-ink` | `color` |
| `border`, `input` | `border`, `outline`, `box-shadow` (an inset line), `background` (a divider) |
| `chart-text`, `chart-grid`, `chart-axis`, `current`, `previous`, `plan`, `cat-*` | SVG `fill` and `stroke` |
| `seq-*` | SVG `fill`, and `background` of a share bar |
| `better`, `worse`, `warning` | `color` |

The accent fills only the one primary action of a view. `better` and `worse`
always come with an arrow and a sign, never colour alone. Other borders
take `border` or `input`. `stop-color` counts as `fill`;
`text-decoration`, `text-decoration-color` and `caret-color` count as
`color`.

## What mb kit check finds

`mb kit check` reads every report (`semantic/apps/**/*.html`) and every
`blocks/*.js`: the CSS in `<style>`, in `style` attributes and in style
strings in script (`el.style.cssText`, `el.style.padding`, `setProperty`),
a stylesheet a script writes (`style.textContent`, `sheet.replaceSync`), and
the size, weight and face a script or a tag sets on a chart's text
(`{ "font-size": 12 }`, `setAttribute("font-size", 12)`,
`<text font-size="12">`).
It skips the blocks `mb fmt` writes. `mb kit check` refuses the findings
below except `kit.variant.stale`, which warns. `mb check` checks changed
files and also warns on other weights in the 400 to 700 range (such as
450 and 700) or `bold`. It warns on chart text attributes, stretched chart text, and findings
that depend on a stylesheet written in script. Both commands exit 0 for
warnings alone and 1 if any finding refuses. `mb upgrade` to project format 2 rewrites
a `font-size` or space literal that is exactly a type or space token, such
as `13px` to `var(--mb-type-ui)` (`rem` and `em` count at 16 px), and lists
every kit refusal it leaves and every file that is not UTF-8 for you to fix.

| Code | Refuses | Suggests |
|---|---|---|
| `kit.literal.size` | a `font-size`, or the size in a `font`, that is not a type token | the nearest, such as `var(--mb-type-ui)` for `14px` |
| `kit.literal.space` | a `margin`, `padding` or `gap` that is not a space or density token | the nearest space token |
| `kit.literal.radius` | a `border-radius` literal | the radius token of the nearest value |
| `kit.literal.shadow` | a `box-shadow` literal | `var(--mb-shadow-card)` |
| `kit.literal.font` | a `font-family` literal, or the family in a `font` | `var(--mb-font-text)`, or `-numbers` for figures |
| `kit.literal.weight` | a `font-weight`, or the weight in a `font`, that the kit does not draw: anything but 400, 500, 600 and `normal` | the nearest, such as 600 for `700` or `bold` |
| `kit.literal.focus` | `outline: none` or `0` with no `:focus-visible` rule of the same selector that draws one | the kit's focus ring on `<selector>:focus-visible` |
| `kit.literal.motion` | a duration that is not a motion token, or an easing written out, outside a scroll-driven animation | `var(--mb-duration-short)` and `var(--mb-ease)` |
| `kit.role.property` | a colour outside its row above, such as `color: var(--mb-cat-3)` | the role for that property, such as `var(--mb-ink)`, or where the role belongs, such as `use cat-1 in fill or stroke` |
| `kit.chart.stretched` | an SVG chart with text in it whose `viewBox` is fixed numbers, over 120 wide, at a width in percent: the text grows and shrinks with the window | a `viewBox` set from `clientWidth` and `clientHeight`, and again by a `ResizeObserver` |
| `kit.file.encoding` | a report, block or page that is not UTF-8, so none of the other checks reached it | save the file as UTF-8 |
| `kit.compose.kpi_row` | more than eight KPI tiles in one row of a dashboard page (`pages/**/*.yml`): the adjacent full-width `kpi_tiles` blocks of one section with no `draw` share a row, as the app merges them; a block with a `title` or a `hint` starts a new row, and one with a `class` stands in a row of its own. Alerts and records blocks are left out, as the app hides them from others. Names the block that brings the ninth; `value` is the row's tile count | move the blocks from the ninth tile on into a new section (a title is optional), since a row ends at a section boundary |
| `kit.compose.glow` | more than one `mb-glow` in a report, a custom block, or a page (the glows of each block it draws, counted each time it is drawn; the class in markup or in a script string, never a selector or `classList.contains`; a regex literal or a `${}` in a template string is not read); `value` is the count | keep the first glow |
| `kit.compose.primary` | more than one `mb-button primary` (both classes, any order) in one report or one block; `value` is the count | keep the first, drop `primary` from the rest |

These pass: `0`, `auto`, `none`, `inherit`, `initial`, `unset`, a
percentage, a token, and a negative token such as
`calc(-1 * var(--mb-space-2))`. Inside `calc()`, a token multiplied by a
quarter step (0.25, 0.5, 0.75) or by 2 to 5, or divided by 2 or 4, passes, such as
`calc(var(--mb-density-pad) * 0.75)` or `calc(var(--mb-space-1) / 2)`; other
factors reach sizes off the scale and refuse, and a type size is never scaled. A
sum of terms that pass passes too, such as
`calc(var(--mb-density-pad) - var(--mb-space-1))`; a length in the sum, as
in `calc(var(--mb-space-8) + 8px)`, still refuses. An easing left out
passes. Your own custom property carries what it is
set to: with `--primary: var(--mb-accent)`, `fill: var(--primary)` is
the accent as a fill. A shadow in `accent`, `border` or `input` is a
focus ring or an inset line, and a colour mixed in at a `--mb-state-`
strength is a state layer, also through your own property, as in
`color-mix(in srgb, var(--_ink) var(--mb-state-hover), var(--_ground))`;
neither refuses. A value built at run time,
such as `` `${pad}px` ``, is not read, nor is text on a canvas, and neither are the descriptors
of `@font-face` and `@page`. A rule that sets `animation-timeline` to
anything but `auto` runs on scroll, so its animation has no duration to
check, and so does any other rule for a selector that sets it, such as one
inside `@supports`. A length under 2px, such as the `-1px` overlap of
joined buttons, is a hairline and not spacing, so it passes. A value that is not in `px`, `em` or `rem`, such as `4mm` or a
`clamp()`, gets the scale as its suggestion, such as
`a var(--mb-space-N), N from 1 to 8`. A finding's `field` is the file,
the line and the selector.

The palette has three rules of the kit's own. Two refuse: `input` at
least 3:1 on `surface` (`palette.contrast.input`), and in dark mode
`page`, `surface` and `surface-raised` each lighter than the one before
(`palette.grounds.order`). `ink` at least 7:1 on `surface`
(`palette.contrast.ink`) is an aim, so it warns. `mb check` and
`mb brand theme` report all three. `mb upgrade` to project format 2 moves
your own palette's `input` to the colour the refusal suggests, and lists a
dark ordering for you to fix.

## Layout

Lay out by the window's width: 375, 768, 1024, 1280 and 1920 pixels. From
1024 a section is six columns; below 1024 every block is full width and a
table becomes a list, one block per row with a hairline between. A report opens with the question as its
title, then its filters, then the answer as one figure or table. A dashboard
opens with its KPI row.

A KPI tile is a `meta` label in `ink-secondary`, a `title` figure in
`--mb-font-numbers` with tabular figures, and its change in `meta` with an
arrow. Tiles fill their row (`repeat(auto-fit, minmax(14rem, 1fr))`) and
carry a hairline `border` with `--mb-shadow-card`. `display` is for one hero
figure only. A number never wraps.

## What a brand change may touch

Only `mb brand` and the look's settings change the brand. Pick colours only
with `mb brand theme` or `mb brand accent`, never a ground, text or dark-mode
colour by hand. See `mb help brand`.

## Where it comes from

The kit takes its rules from Material 3 and Apple's Human Interface
Guidelines where they agree: [Material 3](https://m3.material.io),
[Apple's Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines/).
