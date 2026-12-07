# Brand look: the settings a house style needs

On 7 December 2026 Martin saw the Privilee Metrics Book sign-in page and said:
"this is ugly and is not on brand". Privilee asked for its Metrics Book to
look like Privilee Analytics, the app its staff use today, "1-1 with the
current design or of course better". The previous brand pass set every key the
core had and listed what it could not express. This spec closes those gaps in
the core, generically, so any project can use them, and Privilee sets them in
its `brand:` block.

The reference is Privilee Analytics at 1440 by 900: its sign-in page, its
rail, its dashboard and its charts. Each gap below becomes one of three things:

- a **look key**: a new `brand:` setting, in the style of the existing
  `components:` options, held by the schema, by `mb check` with refusal codes
  and by `mb brand apply`;
- a **palette role**: a colour a palette names;
- a **core fix**: a bug, fixed for every project.

A project that sets none of the new keys looks exactly as before, except for
the core fixes.

## Decisions

- **D1 Gradients come from two palette roles.** The strip, the sign-in panel's
  glows and the sign-in mark tile need a brand gradient. A palette gains two
  optional roles, `gradient-start` and `gradient-end`, each a solid colour.
  Left out, each is the mode's `accent`, so a gradient drawn from them is the
  flat accent. They are decoration and no rule measures them. Only the split
  sign-in page sets text over them: its headline and line sit on the dark
  `surface` under the half-opacity glows, and that text is not measured over
  the glows. They are written to `palette.css` and not to a report's
  palette block, so no report changes and no report needs `mb fmt`.
- **D2 New keys are component options.** Each is a choice of a few words, a
  bounded whole number or a short line of text, never CSS. Choice and range
  refusals use the existing `brand.component`, `brand.radius` and
  `brand.shadow` codes; a contrast refusal uses `brand.contrast`; text uses the
  sign-in line's `sign_in_line_length` and `sign_in_line_control`. No new
  refusal code.
- **D3 Contrast rules hold.** Where Privilee's own value fails a core rule, the
  project keeps the closest value that passes, and this spec says so:
  - the Teal current line (`#7ec5c5`) is 1.96:1 on white, below the 3:1 for
    marks, so the light `current` stays `#589f9f`;
  - Deep Aegean (`#5489c1`) is 3.55:1 on the cream page, below 4.5:1 for
    text, so a section number in `previous` needs `#4277ae` in light mode and
    `#578cc4` in dark.
- **D4 The sign-in page keeps its policy.** The api's own pages still load
  nothing but the brand's files. The split layout is drawn by the core's
  `access.css`; the sign-in page links `/brand/look.css` for the fonts, and
  its policy gains `font-src` for `/brand/fonts/` only. The consent and device
  pages, where a person grants a client access, link no `look.css` and keep
  their policy without `font-src`: project font files never draw them.

## The gaps and what each becomes

| # | Gap | Becomes |
|---|---|---|
| 1 | Sign-in page: one centred card in system fonts | look key `components.sign_in`, and the brand fonts on the api's sign-in page (core fix) |
| 2 | Rail: small dense items, faint active tint, sentence-case headings, a wordmark that fills the rail | look keys `components.rail.active`, `.items`, `.logo_height`; headings follow `fonts.labels` (core fix) |
| 3 | No gradient strip across the top | look key `components.strip.style`, palette roles `gradient-start`, `gradient-end` |
| 4 | Section number in the numbers font and ink-muted; every dashboard section reads 01 | look keys `components.section_titles.number_font`, `.number_style`, `.number_colour`; the count (core fix) |
| 5 | KPI change as a full-width tinted bar; label not marked as a link to its definition | look keys `components.kpi_tiles.change`, `.label` |
| 6 | Thin chart line; duplicate y-axis labels after rounding | look key `components.charts.line`; distinct axis labels (core fix) |
| 7 | Tooltips on surface-raised | look key `components.charts.tooltip` |
| 8 | Neutral grey card shadow | `shadow.card: tinted` |
| 9 | Pill buttons and search need `radius.control`, which also rounds checkboxes | radius keys `button` and `field` |
| 10 | A display serif falls back to a sans | `fallback` on a font entry |
| 11 | The home sheet is white while dashboards show the page colour | core fix under `page.inset: none` |
| 12 | Filter chips with an icon, a label, a value and a count badge | not changed: see "Left out" |

### 1. Sign-in page

`components.sign_in`:

| Key | Values | Default |
|---|---|---|
| `layout` | `card` (today's centred column) or `split` | `card` |
| `eyebrow` | 1 to 40 characters | none |
| `headline` | 1 to 80 characters, at most one line break | none |
| `line` | 1 to 120 characters | none |

`split` draws two panels from 880 px wide, and the right panel alone below:

- **The brand panel**, left, always in the palette's dark roles: its `surface`
  with soft radial glows of `gradient-start` (top left) and `gradient-end`
  (bottom right), the strip across its top when `strip.style` is `gradient`,
  the dark logo at the rail's logo height, then the eyebrow in the display
  font in italic in the dark `accent`, the headline at 52 px in the display
  font in the dark `ink`, and the line in the dark `ink-secondary`. Each text
  sits on a pair the palette measures. A panel without eyebrow, headline and
  line shows the logo only.
- **The sign-in panel**, right, on the light `surface`: the mark at 52 px with
  a 14 px corner, "Sign in to <name>" at 27 px, the sign-in line as its lead,
  one pill button per provider, the "Admins manage sign-in access" note in a
  rounded box on `sunken`, then the development sign-in and the "No way to sign
  in is set up yet" notice, as today, and the support contact.

The consent and device pages keep the centred column and the system's type,
with their stylesheets and policy unchanged. The sign-in page alone loads the
brand's fonts: it links `/brand/look.css`, whose `@font-face` rules name only
`/brand/fonts/`, and its policy allows fonts from that folder alone.
`mb brand preview` draws its sign-in card in the same fonts.

Privilee's eyebrow is set in Juana italic in Teal (`#7ec5c5` on `#012533`,
8.13:1), its headline in white, its line at 74% white. The dark `ink` and
`ink-secondary` are the closest measured roles.

### 2. Rail

`components.rail` gains:

| Key | Values | Default | What it does |
|---|---|---|---|
| `active` | `tint` or `pill` | `tint` | `pill` fills the current item with `accent` and sets its text in `accent-ink`, a pair the palette measures at 4.5:1 |
| `items` | `regular` or `large` | `regular` | `large`: 16 px text, 44 px rows, 20 px icons |
| `logo_height` | 12 to 32 (px) | 24 | the logo's height; a wordmark keeps its width in proportion |

Group headings now take the label type (`fonts.labels`: font, case and
tracking), as KPI group labels do. With the default labels nothing changes.
Privilee sets `case: upper` and `tracking: 0.13`, in the dark `ink-muted`
(`#9fb3c8`, the dashboard's own heading colour).

### 3. Strip

`components.strip.style`: `none` (default) or `gradient`. `gradient` draws a
4 px band across the top of the app, from `gradient-start` on the left to
`gradient-end` on the right, above the rail and the page, and a 6 px band
across the top of the sign-in brand panel.

### 4. Section titles

`components.section_titles` gains:

| Key | Values | Default |
|---|---|---|
| `number_font` | `numbers` or `display` | `numbers` |
| `number_style` | `normal` or `italic` | `normal` |
| `number_colour` | `muted` (`ink-muted`) or `previous` | `muted` |

`previous` is the comparison line's colour, the brand's second colour in most
palettes. As the number is text, `mb check` measures `previous` on `page` and
on `surface` in each mode at 4.5:1 and refuses with `brand.contrast`, the
measured ratio and the nearest passing colour.

**Core fix.** A dashboard section is a size container for its tiles, and size
containment also contains counters, so every section's number restarted at
01. The container moves to the section's blocks, below the title.

### 5. KPI tiles

`components.kpi_tiles` gains:

| Key | Values | Default | What it does |
|---|---|---|---|
| `change` | `pill` or `inline` | `pill` | `inline`: an arrow and the signed change in `better` or `worse` on the surface, then "vs prior period" or "vs last year" in `ink-muted`; the change is the percentage where there is one, else the amount |
| `label` | `plain` or `dotted` | `plain` | `dotted`: a dotted underline under the label, which says the tile opens the metric's definition |

The tile is already a link to the metric. The full change stays in the hint a
person reads on hover and focus.

### 6 and 7. Charts

`components.charts`:

| Key | Values | Default | What it does |
|---|---|---|---|
| `line` | `regular` or `bold` | `regular` | `bold`: the current line at 2.5 px and the comparison at 1.5 px, dashed as before |
| `tooltip` | `raised` or `inverse` | `raised` | `inverse`: `ink` ground, `surface` text, no border, round corners; the pair is the palette's measured `ink` on `surface` |

The web charts read both from the `data-chart-line` and `data-chart-tooltip`
attributes the shell sets on `<html>` from `brand.json`, beside the palette's
colours.

**Core fix.** Compact y-axis labels rounded neighbouring ticks to the same text
("4K, 4K, 3K, 3K"). An axis label now keeps as many significant digits as its
tick has, so 3,500 reads 3.5K and two ticks never share a label.

### 8. Card shadow

`shadow.card` gains `tinted`: `0 2px 8px` in the light `ink` at 6%, and in dark
mode black at 30%. Privilee's ink is Night Blue, so this is its
`rgba(1,37,51,.06)`.

### 9. Buttons and fields

`radius` gains `button` (every `.button`) and `field` (text fields and the
rail's search), each 0 to 32 or `pill`. Left out, each is `control`, so
checkboxes, menu rows and options keep the control radius when a project makes
its buttons pills.

### 10. Display serif fallback

A `{family, files}` font entry takes `fallback`: `sans-serif` (default),
`serif` or `monospace`. `serif` ends the family list with `ui-serif, Georgia,
serif`, so Juana falls back to a serif while its file loads.

### 11. Home background

Under `page.inset: none` there is no sheet, so the home now shows the page
colour, as a dashboard does. Its cards stay on `surface`. Under the default
inset the home stays a sheet.

## Left out

- **Filter chip icons and count badges.** The core's chips are already pills
  with a label and a value. An icon per filter needs a declared icon per
  dimension, and a count needs a multi-value filter; both are page-definition
  work, not brand settings.
- **The "ANALYTICS" word beside the sign-in logo.** It is part of Privilee's
  logo artwork; a project that wants it draws it into `logo-dark.svg`.
- **Chart drawings outside the web app** (API SVG and PNG exports) keep the
  regular line and tooltip.

## Privilee's settings

```yaml
brand:
  fonts:
    text: {family: Niveau Grotesk, files: brand/fonts/niveau-grotesk-*}
    display: {family: Juana, files: brand/fonts/juana-*, fallback: serif}
    numbers: text
    labels: {font: text, case: upper, tracking: 0.13}
  radius: {card: 20, chip: pill, nav_item: 12, button: pill, field: pill}
  shadow: {card: tinted}
  components:
    rail: {style: dark, active: pill, items: large, logo_height: 14}
    page: {inset: none}
    strip: {style: gradient}
    section_titles: {numbered: true, number_font: display, number_style: italic, number_colour: previous}
    kpi_tiles: {layout: cards, change: inline, label: dotted}
    charts: {line: bold, tooltip: inverse}
    sign_in:
      layout: split
      eyebrow: Privilee Metrics
      headline: "One company.\nOne source of truth."
      line: Every team. Every metric. Live.
```

and in `palettes/privilee.yml`:

```yaml
light:
  previous: "#4277ae"        # Deep Aegean, darkened to 4.5:1 for section numbers
  gradient-start: "#5489c1"  # Aegean
  gradient-end: "#7ec5c5"    # Teal
dark:
  previous: "#578cc4"
  gradient-start: "#5489c1"
  gradient-end: "#7ec5c5"
```

## Tests

- CLI: each new key's choices, ranges and text in `test_look.py`; the
  section number contrast in `test_check.py`; `look.css` tokens for each key
  in `test_look_css.py`; the optional gradient roles in the palette tests.
- Web: `brand.test.ts` parses and applies each new component; the section
  count across dashboard sections in a browser test; distinct axis labels.
- API: `brand.json`'s sign-in settings are read and refused when malformed;
  the split page renders its panels and keeps the dev sign-in and the notice;
  the page policy allows fonts from `/brand/fonts/` only.
