# The design kit

A project's agent writes every report and custom block in one vocabulary of
`--mb-` tokens, and the project's brand sets their values. This file records
what the kit holds, where each value comes from, and the sources of its
rules. The design and its delivery order: `docs/specs/2026-12-07-design-kit.md`.
What an agent reads: `mb help kit` and the skill `design-with-the-kit`.

## What exists now

- **The vocabulary.** `apps/cli/src/metrics_book/brand/tokens.py` resolves
  every look token from the project's settings over `LOOK`
  (`brand/__init__.py`). The palette's 42 colour roles stay in the palette
  (`docs/design/palettes.md`).
- **`look.css`**, the SPA's stylesheet of the look, carries the `--mb-` names
  beside its own unprefixed ones, in one `:root` rule. The sign-in, consent
  and device pages load it before a session exists, so it sets tokens and
  changes no selector's rule. The SPA takes the kit's static stylesheet,
  with its dark shadows and reduced motion, in step 5b.
- **The look block.** `mb fmt` writes it into each report after the palette
  block, between `/* look <palette>: ... */` and `/* look end */`. A missing,
  doubled or stale block is a warning (`kit.look.missing`,
  `kit.look.duplicate`, `kit.look.stale`), never a refusal, so a core
  upgrade that changes a token does not fail a project. The template lock
  strips it with the palette block.
- **The font block** loads every pinned face the look names and the
  project's own font files. A block that differs from the one `mb fmt` writes
  is a warning (`brand.font_block_faces`), never a failure, until `mb fmt`
  rewrites it.
- **Custom blocks** get the same tokens. `mb build` writes them into
  brand.json as `kit`, with the pinned font stylesheets, and the host writes
  them into each block's frame: the first mode on `:root`, what dark changes
  under `.dark`, which the bridge sets on the frame's root, and motion stilled
  under reduced motion. Then it writes the kit block, the core's `kit.css`,
  so a block's own HTML may use the kit's classes. `look.ts` holds each name,
  value and link to one rule, holds `kit.css` to load and run nothing, and a
  kit it refuses fails that block alone.
- **`mb brand show --json`** returns `tokens`: every `--mb-` token with its
  value in each mode the project offers.
- **The file checks** of K6 layer 1, in `apps/cli/src/metrics_book/kit/`:
  `css.py` reads the declarations of a report or a `blocks/*.js`
  (`<style>`, `style` attributes, style strings and stylesheets in script)
  and skips the blocks `mb fmt` writes; `drawn.py` reads what a chart sets
  outside CSS, the size, weight and face of its text as attributes and a
  `viewBox` that stretches it (`kit.chart.stretched`; see
  [the sample step chart before and after](../assets/specs/2026-12-07-design-kit/chart-text.png)); `checks.py` finds `kit.literal.size`, `.space`,
  `.radius`, `.shadow`, `.font`, `.weight`, `.focus`, `.motion` and
  `kit.role.property`. `compose.py` adds `kit.compose.kpi_row` (more than
  eight KPI tiles in one row of a dashboard page, counted as
  `sectionRows` in `apps/web/src/pages/content.tsx` merges them),
  `kit.compose.glow` (more than one `mb-glow` in a report, or across the
  blocks a page draws, each counted every time it is drawn) and
  `kit.compose.primary` (more than one `mb-button primary`) in one report or
  block. `mb kit check` checks the whole project. Every finding refuses
  except `kit.variant.stale`, which warns. `mb check` checks the changed
  reports, blocks and pages. Weights of 400, 500 and 600 pass. Other CSS
  weights from 400 to 700, such as 650, and `bold` warn, as do chart text attributes,
  stretched chart text, and findings that depend on a script-written
  stylesheet. Warnings alone leave the exit at 0. Existing refusals such
  as literal padding and `kit.file.encoding` still exit 1. `mb upgrade`
  rewrites an exact type-size or space literal to its token and lists the
  rest and every file that is not UTF-8. `kit/properties.json` is the one list of
  properties each literal check reads; `apps/web/src/look_tokens.test.ts`
  reads it too and holds the SPA to the codes under `spa` (radius, shadow
  and font today), so a code joins the SPA's rule as the SPA moves onto
  the kit.
  `ink`, `ink-secondary` and `ink-muted` may also colour a `border-top` or
  `border-bottom`: the rule above or under a total in a statement, as
  finance tools draw it. Every other border stays `border` or `input`.
  `stop-color` joins the `fill` family, and `text-decoration`,
  `text-decoration-color` and `caret-color` the `color` family. A
  scroll-driven animation (`animation-timeline` other than `auto`) is not
  a motion literal, and the `font` shorthand is read for its size,
  weight and family.
- **The render** of K6 layer 2: `mb kit preview <page or report>`
  (`apps/cli/src/metrics_book/kit/preview.py`) runs the dev stack's chain,
  then the `kit_preview` job (`stack/runner/.../jobs/kit_preview.py`). The
  job shoots with the stored previews' renderer and account, at the four
  sizes of `kit/render.py` in each mode, runs the core's measuring script
  (`metrics_book_runner/kit_measure.js`) in every frame after the page
  settles, and at 1280 again with the px type and leading tokens doubled.
  The script returns facts; `kit/render.py` decides the nine
  `kit.render.*` findings with the palette core's contrast and names
  colours by role. The job writes PNGs and `measurements.json` to a volume
  only the dev overlay mounts, and `mb` copies them into the project's
  `.metrics_book/state/kit-preview/`.
  `mb shell preview` is the same job for the navigation, with its own rules
  (`docs/specs/2026-12-23-parts-and-templates.md`, D8).
  Each finding has an owner, read from where its element sits: the
  project's (a report, a custom block's frame, a page block's own text)
  refuse; the core's (the shell's controls, links, tables and charts) are listed
  as information and leave the exit code alone. They are not part of
  `mb check`. The measuring script runs in an isolated world in each
  frame, so a report's own script cannot patch what it reads.
- **The specimen** of K7: `mb kit preview --specimen` shoots `/kit-preview`
  (`apps/web/src/pages/kit-specimen.tsx`, in the page preview's build), every
  K3 component in the project's look with each state beside its rest state
  and fixed sample text, and the api's `/sign-in`, through the same job,
  sizes and modes. The sign-in is opened at `PUBLIC_BASE_URL`, the origin
  its unchanged content policy names, and the renderer reads that one
  origin's requests from the api. Its findings are the core's. `mb brand preview` draws
  only files and numbers: the icons, the logo and mark in each mode, the
  social image and a swatch sheet of every role by group, with a ratio and
  a pass or fail mark only where a rule holds it (text 4.5:1, graphics 3:1). Every render loads a project's own font
  files from `/brand/fonts/`, by GET and as a font only. A report's font
  block and a custom block's frame name each own file there as an
  `@font-face` at its root-relative address.
- **The kit's palette rules** in `mb check`, `mb brand check` and
  `mb brand theme`: `input` at 3:1 on `surface` and lighter raised grounds in
  dark mode refuse from project format 2 (`palettes/rules.py`, `check`);
  `ink` at 7:1 on `surface` warns (`warnings`).
  Harbor, Fjord and Graphite's `input` moved to pass
  (`docs/design/palettes.md`).
- **Rail items and tooltips.** The look's `components.nav_item.style` draws
  the current page's row in the rail `soft` or `filled`, and `components.tooltip.style`
  draws tooltips, the charts' among them, `raised` or `inverse` through
  `--mb-tooltip-ground` and `--mb-tooltip-ink`.
- **The components.** `packages/kit/kit.css` draws the twelve components of
  K3 in `--mb-` tokens only, at the app's sizes: the KPI tile's label,
  value and change, the table's tinted header, the button, the segmented
  control and the pane take the SPA's sizes. Below 1024, and in a column
  narrower than 56rem, the app draws a card per row for a list whose rows
  are read one by one: a row with a long text, a note or actions. A list
  whose rows are compared down their columns is a matrix (`DataTable` with
  `matrix`, `data-matrix.css`): it stays a table at every width, its first
  column held at the left edge while the rest scrolls inside its own frame.
  A page's `table` block and a trend's table are a matrix that does not
  scroll: they name the columns that give way (`give`), and the last of them
  are hidden until the rest fit (`fit-columns.ts`). Below 640 px they are a
  card per row, with every value. Their View large dialog
  (`blocks/large-view.tsx`) shows every column. The kit draws a table as a divided list,
  because the kit's table sits inside a card, where a card per row would
  nest borders. Its column labels have empty alternative text, so a
  screen reader does not hear a label twice. KPI tiles wrap at 14rem or
  more and share each row's width, so a row never ends in an empty slot,
  and four tiles are one row or two pairs. A KPI value is semibold, as
  Apple's Health and Stocks draw their figures, and a change, pill or
  not, is as wide as its text. A trend's labels
  are HTML under a plot that stretches, so they stay 11px, and a panel
  keeps its own height beside a taller card. The names follow Material 3
  and Apple (K3's variant rule): `mb-pane`, `mb-kpi-row`, `data-outcome`
  on a change, `.gridline`, `mb-button primary` and `destructive`, and the
  `.mb-type-*` text styles. A variant the look sets is a data attribute
  named as the setting (`data-layout`, `data-style`, `data-inset`,
  `data-numbered`), and `mb kit check` warns `kit.variant.stale` where a
  report's differs from the look. A
  variant a token carries, such as the card's corner, needs no markup.
  States mix the content over its ground at the state tokens, focus is the
  ring on `:focus-visible` only, the shimmer holds still under reduced
  motion, and more contrast draws `ink-muted` as `ink-secondary` and
  `border` as `input`. Minified it is 12,227 bytes of its 12,288-byte budget,
  which `packages/kit/kit.test.ts` holds, with no `url()`, `@import` or
  literal where a token belongs.
- **The manifest.** `packages/kit/components.yml` gives each component its
  class, use, variants, do, don't and markup. A script writes
  `mb help components` from it, and `mb kit components --json` returns it
  with the variant the project chose.
- **The kit block.** `mb fmt` writes `kit.css` into each report after the
  look block, between `/* kit <version>: ... */` and `/* kit end */`, as
  prettier lays it out inside a `<style>` (each line of `kit.css` fits 74
  columns), so `mb fmt`'s prettier pass leaves it alone. A missing, doubled
  or stale block is a warning (`kit.block.missing`, `kit.block.duplicate`,
  `kit.block.stale`). Only this core's exact block, or one an earlier core
  wrote (none yet), counts: other text between kit markers is the report's
  own CSS, scanned and locked. The CLI carries copies of `kit.css` and the
  manifest in `metrics_book/assets/kit`, which `sync_assets.py` keeps equal
  to `packages/kit`.
- **The core's report fixtures.** The eight reports under
  `stack/testkit/fixtures/reports/ecommerce` draw their KPI tiles, changes,
  section titles and segmented controls with the kit and write every size,
  space and corner as a token. `test_kit_checks.py` holds them to no
  finding, so the core's examples pass the checks they teach. Their cards,
  tables, buttons and states are the kit's too; only the date inputs are
  still Basecoat, and the charts are ECharts, in tokens.
- **Beside the app.** `apps/web/src/shell/kit-browser.test.ts` draws each
  component the SPA has beside the SPA's own, with the same tokens, and
  holds the pixel difference to what step 5a measured. Step 5b moves the
  built-in blocks onto the kit and brings each to zero, or names what
  remains: a dashboard's section title runs a rule to the edge, and a
  guide's takes the heading size.
- **Glass.** The look's `material: glass` frosts the app's floating layer:
  the stuck filter bar, the phone top bar, menus, popovers, the command menu
  and the `raised` KPI hint (`apps/web/src/shell/material.css`). The phone bar of a
  sidebar in the brand's colour, the default, or of a dark rail is solid. The ground
  is `surface` (in dark `surface-raised`) as a `color-mix` with transparency,
  under `blur(20px) saturate(1.6)`, with the hairline in `border` and a
  lighter top rim. `brand/material.py` computes the opacity per palette and
  mode, so `ink-muted` keeps 4.5:1 over every role behind it as a large area
  of one colour (`page`, `surface`, `sunken`, `accent` and the chart series;
  not `ink`, whose strokes the blur averages away); a palette that needs 100
  percent warns `brand.material.opaque` with the nearest `ink-muted` that
  passes. Glass is never content:
  `--mb-material-ground`, `-blur` and `-edge` reach the app through
  `look.css` alone, and neither a report's look block nor a custom block's
  frame carries them. ECharts tooltips stay solid: they draw in rich text on
  the canvas, which no backdrop filter reaches. Under reduced transparency,
  without `backdrop-filter`, or under more contrast (with an `input` edge),
  the glass is solid `surface-raised`.

## What moved on screen in step 5b, batch 1

The app's KPI tiles, change, notice and section titles now draw from
`kit.css`, so the app and every report draw the same figures. Each change,
before and after, with the review shot that shows it
(`before-` and `after-<page>-<mode>-<width>.png`, kept with the pull
request, not in the repository):

| Change | Before | After | Shot |
|---|---|---|---|
| Notice | grey `sunken` ground, `ink` text | `warning-soft` ground, `warning` text | `report-light-1280` |
| Report hero value | up to `type-display` | up to 1.3 times `type-title`, as the dashboard's hero | `report-light-1280` |
| Inline change's figure | weight 600 | weight 400, coloured by its outcome | `report-light-1280` |
| Pill | weight 500, corner `radius-pill`, dropped in a narrow tile | weight 400, corner `radius-chip`, kept in a narrow tile, as wide as its text | `dashboard-light-375` |
| Tile padding | the density padding | 0.75 of the density padding | `dashboard-light-1280` |
| KPI value | weight 400 in a report; line height 1.5 in a report, 1.12 on a dashboard | weight 600 everywhere; K1's title line height | `report-light-1280`, `dashboard-light-1280` |
| KPI label | dashboard: `type-ui` at weight 500 | `type-meta` at 400, as a report's | `dashboard-light-1280` |
| Digits | open and tabular in the app, tabular only in a report file's kit tiles | open and tabular (`"ss01", "tnum"`) on every value and change, the kit's too | `report-light-1280` |
| Guide section title | `type-heading`, line height 1.3, a 16 px gap below | the kit's `mb-type-heading`: a 28 px line, a 12 px gap below | `guide-light-1280` (not shot; measured in `kit-browser.test.ts`) |
| Dashboard hero tile | its own padding; two tiles wide only in a container of 48rem or more; its value tracked tight | the kit tile's padding; two tiles wide at every width, a whole row on a phone; the value at normal tracking | `dashboard-light-1280`, `dashboard-light-375` |
| Rows | a report's grid: two columns from 640, an empty slot beside an odd last tile | rows that each fill their width; four tiles one row or two pairs; a dashboard keeps its own tile width, so four sit in one row from 768 | `dashboard-light-1280`, `report-light-375` |
| Odd count of tiles | a report's lead took the row only from 640 to 1023, in a copy in each report; a dashboard stretched its last tile, so three tiles at 375 ended in one wide tile | `mb-kpi-row` gives the first tile the row at every width, counting only `mb-kpi` children, and the four under a lead of five pair up; a dashboard leads with its first tile by its metric count | `dashboard-light-375`, `report-light-768` (measured in `kit-browser.test.ts`) |
| Report focus ring | a hand-written 2 px ring in Basecoat's `--ring` | the kit's ring: `--mb-focus-width` in the accent at `--mb-focus-offset` | `report-light-1280` (not shot) |
| Report list tables | Basecoat's `table`, scrolling sideways at 375 under a sticky first column | the kit's `mb-table`: columns from 1024, a divided list below it, each value beside its column's name, nothing scrolling sideways | `flash-light-375`, `merchandising-light-1280` |
| Report CSV and other buttons | Basecoat's `btn`; the CSV row as muted text without a border, pulled into the card's edge | the kit's `mb-button`, bordered, the CSV row in the card's own gap | `flash-light-1280` |
| Report cards | Basecoat's `card`: 24 px padding, no shadow | the kit's `mb-card`: the density padding and `--mb-shadow-card`; the filter bar is a card too | `profit-light-1280` |
| Report loading, empty and error | Basecoat's `skeleton`, a plain `empty` line and its `alert` | the kit's `mb-loading`, `mb-empty` and `mb-error`, the engine's error in `code` | not shot |
| Two exceptions | | retention's cohort grid is a matrix and keeps its columns, scrolling inside its own card as a spreadsheet does; profit's by-period statement keeps one period at a time on a phone; both are drawn with the kit's table tokens: a rounded frame, a sunken header, tabular figures | `retention-light-375`, `profit-light-375` |

## Where the values come from

The values no project changes come from `@enum-studio/tokens`
(`packages/tokens/tokens.css`), the look shared with Power BI Metrics Book:
the type sizes, the spacing steps, the measure, the pane's corner and
shadow, the pill and the circle. `apps/cli/tests/brand/test_tokens.py` holds
`tokens.py` to the same numbers, so a value changes in one place.

The defaults a project may change are the app's round corners: control and
nav item 10px, card 14px, chip a pill. A report has the corners of the app
it opens in.

## Two decisions in step 2

**A report draws a project's own font files from `/brand/fonts/`.** Step 2
drew them in the `font` pin, since a report is written before it is
deployed. Step 6 names each file as an `@font-face` at the root-relative
`/brand/fonts/<file>`, in a report's font block and a custom block's frame
alike, so `brand.font_report_fallback` is gone. The address itself never
loads in the frame: the anfra SDK writes a content policy of its own into
every frame, and its `font-src` is a fixed list of CDNs and `data:`. So the
app reads each file the document names, at most 16, and writes it in place of
its address as a `data:` font before the frame draws
(`apps/web/src/reports/fonts.ts`). Both policies already allow `data:` fonts,
so neither is widened, and the frame asks the api for nothing. A file that
does not load leaves its address, and in a person's browser the text draws in
the next face of the stack; the renderer fails the preview instead, as for any
refused request. The report file in git keeps the address. A font block written before
is a warning, `brand.font_block_faces`.

**The look block is written only from a look that passes its rules.** The
block sits inside the report's `<style>`, from settings anyone with a commit
can set. `mb fmt` runs the look's own rules first, and the renderer refuses
any radius that is not a whole number or `pill`, and any density, shadow or
label case it does not know, so no project text reaches the CSS.

**Only the kit's shapes count as a look block.** The colour scan and the
template lock skip text between look markers only when a parser reads it as
a block the kit writes (`palettes/render.py`, `look_shaped`): both markers
whole, with nothing in the note that could end a `<style>`; `:root`, `.dark`
and the reduced-motion rule, in their nesting; `--mb-` declarations that are
not palette roles. A shadow's value is layers of offsets and one rgb colour
each; any other value holds only numbers, a quoted face, the kit's few words
and `clamp`, `calc`, `cubic-bezier` or `var`. No comment, `url(`, `src(` or
`image(` anywhere. Markers wrapped around a report's own CSS hide nothing,
and a stale block, after a brand change or a core upgrade, even one with
tokens this core lacks, stays a warning that `mb fmt` fixes.
`apps/cli/tests/brand/look_block_security_test.py` proves all three.

## Names from Material 3 and Apple's kits

Where a token has a counterpart in Material 3 or Apple's kits, it takes that
name: `--mb-duration-*`, `--mb-radius-circle`, `--mb-state-disabled-container`
and the `pane` tokens. Where the two kits disagree, ours stay: M3's title is
smaller than its headline, HIG's headline is body-sized bold, and a KPI value
is `--mb-type-title`, never display. The crosswalk, with the type scale, the
palette roles and the buttons, is in `mb help kit`.

## The core's own screens

The core follows Material's canonical layouts, though they are not the kit's:

- **List and detail.** An entity table opens its entity page.
- **Supporting pane.** The metric sheet and the assistant sit beside the
  page at about 30% when the window is wide enough, and cover it when it is
  not.
- **Feed.** Area and metric cards flow in an auto-filling grid with a
  minimum card width, never a fixed column count.

## Sources

Read on 7 December 2026.

| Rule | Source |
|---|---|
| Each size has its own line height | [Material 3 type scale tokens](https://github.com/material-components/material-web/tree/main/tokens/versions/v0_192), [Apple, typography](https://developer.apple.com/design/human-interface-guidelines/typography) |
| No text below 11, body no smaller than 12 | [Apple, typography](https://developer.apple.com/design/human-interface-guidelines/typography), [Android, accessibility](https://developer.android.com/guide/topics/ui/accessibility/apps) |
| Text grows to 200% without clipping | [Apple, accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [WCAG 1.4.4](https://www.w3.org/WAI/WCAG22/Understanding/resize-text) |
| 4.5:1 for text, 3:1 for large text and a control's edge | [WCAG 1.4.3](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum), [WCAG 1.4.11](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast) |
| Primary text aims at 7:1 | [Apple, dark mode](https://developer.apple.com/design/human-interface-guidelines/dark-mode) |
| A raised thing is lighter in dark mode | [Apple, dark mode](https://developer.apple.com/design/human-interface-guidelines/dark-mode), Material's surface container tokens |
| Hover 8%, pressed 10%, dragged 16%; disabled 38% and its container 10% | [Material state layer tokens, material-web latest](https://github.com/material-components/material-web/tree/main/tokens/versions/latest/sass) (`pressed.state-layer-opacity`, `disabled-container-opacity`; the older v0_192 set had 12%) |
| Focus is a visible ring on keyboard focus | Material's focus ring tokens (material-web, above) |
| A higher-contrast variant | [Apple, color](https://developer.apple.com/design/human-interface-guidelines/color) |
| Colour never carries meaning alone | [Apple, color](https://developer.apple.com/design/human-interface-guidelines/color), [Apple, accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility) |
| Glass only on controls that float over content | [Apple, materials](https://developer.apple.com/design/human-interface-guidelines/materials) |
| Lay out by the window's width | [Apple, layout](https://developer.apple.com/design/human-interface-guidelines/layout), [Android, window size classes](https://developer.android.com/develop/ui/compose/layouts/adaptive/use-window-size-classes) |
| A target of at least 44 by 44 | [Apple, buttons](https://developer.apple.com/design/human-interface-guidelines/buttons), [WCAG 2.5.5](https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced) |
| One or two prominent buttons, never the destructive one | [Apple, buttons](https://developer.apple.com/design/human-interface-guidelines/buttons) |
| Motion can be skipped | [Apple, motion](https://developer.apple.com/design/human-interface-guidelines/motion) |
| A placeholder at once, then the content | [Apple, loading](https://developer.apple.com/design/human-interface-guidelines/loading) |
| Bars from zero, few ticks, units in the title, a text alternative | [Apple, charting data](https://developer.apple.com/design/human-interface-guidelines/charting-data), [Apple, charts](https://developer.apple.com/design/human-interface-guidelines/charts) |
| Buttons start with a verb; errors say how to fix them; one case | [Apple, writing](https://developer.apple.com/design/human-interface-guidelines/writing) |
| Column headings are short nouns | [Apple, lists and tables](https://developer.apple.com/design/human-interface-guidelines/lists-and-tables) |
