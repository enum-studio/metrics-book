# Brand look: the settings a house style needs

A project whose staff already use another analytics app wants its Metrics Book
to have the same look: the same sign-in page, rail, dashboard and charts. Setting
every look key the core had still left gaps it could not express. This spec
closes those gaps in the core, generically, so any project can set them in its
`brand:` block.

Each gap below, on the sign-in page, the rail, the dashboard or the charts,
becomes one of three things:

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
  flat accent. They are decoration and no rule measures them. Only the
  sign-in page's brand panel sets text over them: its headline and line sit on the dark
  `surface` under the half-opacity glows, and that text is not measured over
  the glows. They are written to `palette.css` and not to a report's
  palette block, so no report changes and no report needs `mb fmt`.
- **D2 New keys are component options.** Each is a choice of a few words, a
  bounded whole number or a short line of text, never CSS. Choice and range
  refusals use the existing `brand.component`, `brand.radius` and
  `brand.shadow` codes; a contrast refusal uses `brand.contrast`; text uses the
  sign-in line's `sign_in_line_length` and `sign_in_line_control`. No new
  refusal code for a choice, a range or a text; the sign-in photo and video
  are files and have codes of their own (1b).
- **D3 Contrast rules hold.** Where a project's own value fails a core rule,
  the project keeps the closest value that passes. For example, with the
  palette in "Example settings":
  - a lime current line (`#a8cf45`) is 1.80:1 on white, below the 3:1
    for marks, so the light `current` stays `#7ca000`;
  - a plum (`#a3609a`) is 4.24:1 on the light page `#f8f9fa` and 3.76:1 on
    the dark surface `#191e22`, below 4.5:1 for text, so a section number in
    `previous` needs `#9e5c95` in light mode and `#b36faa` in dark.
- **D4 The access pages keep their policy.** The api's own pages still load
  nothing but the brand's files. The brand panel is drawn by the core's
  `access.css`. Every access page (sign-in, consent, device entry, review and
  answered) links `/brand/look.css` last, and their one policy names it in
  `style-src` and allows `font-src` for `/brand/fonts/` only, as core main
  already does. A sign-in photo is an image from `/brand/`, which `img-src`
  already allows; a sign-in video adds `media-src` for `/brand/` and nothing
  wider, only when the brand has one.
- **D5 The video's pause needs no script.** The access pages allow no script
  and keep it that way. WCAG 2.2.2 asks for a way to pause, stop or hide
  moving content that lasts over 5 seconds; a checkbox in the panel's corner,
  styled as a round pause button, hides the moving video and shows the still
  photo while it is checked. It is a native control, so it is reachable by
  keyboard and announced as "Pause the background video", checked or not.
  The trade-off: it hides rather than pauses, so the browser may go on
  decoding the hidden video, and the choice lasts for the page's life only
  (`autocomplete="off"`, nothing stored). The alternative, a small static
  script from the api's origin under `script-src`, would open the pages'
  first script door for a cosmetic control; it is left out.

## The gaps and what each becomes

| # | Gap | Becomes |
|---|---|---|
| 1 | Sign-in page: the core's picture, not the brand's message | look key `components.sign_in` |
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
| 13 | Sign-in panel: the project's own photo, and a hero video, behind the message | look keys `components.sign_in.image`, `.video`, `.position` (1b) |

### 1. Sign-in page

`components.sign_in`:

| Key | Values | Default |
|---|---|---|
| `eyebrow` | 1 to 40 characters | none |
| `headline` | 1 to 80 characters, at most one line break | none |
| `line` | 1 to 120 characters | none |

Core main's sign-in page (#120, #121) is already split for every project: the
mark and name top left, the form in a frameless column with pill buttons, the
development sign-in (a plain email form when no provider is set up, #137), the
sign-in line and support contact at its foot, and from 1024 px a picture
beside it, a person's agent over a rising chart. There is no layout to choose,
so a `layout` key is refused as an unknown key (`brand.look_key`).

**The corner.** A brand that sets a `logo` gets the logo alone top left, in
place of the mark and name: `alt` is the brand's name, since the logo now
carries it. It is `rail.logo_height` high (24 px by default), `width: auto`, at most 320 px wide, and its
`logo_dark` replaces it under a dark colour scheme (a `<picture>`, as the mark
does). A brand with no logo of its own keeps the mark and name: `mb build`
fills `paths.logo` with the core's logo then, so it also writes `own_logo`
(true only for a logo in the project's `brand/` folder) to `brand.json`, and
the api draws the logo in the corner only when `own_logo` is true. A
`brand.json` without the key reads as false. A page that joins the mark
to an OAuth client's icon shows the logo when there is one, else the name alone.
`mb brand preview` draws the same corner. The logo is served from `/brand/`
under the policy's `img-src`, which does not change.

A project that sets any of the three texts gets **the brand panel** in the
picture's place, from 1024 px wide and for an OAuth client's request too, in the
same rounded inset frame: always in the palette's dark roles, its `surface`
with soft radial glows of `gradient-start` (top left) and `gradient-end`
(bottom right), the strip across its top when `strip.style` is `gradient`,
the dark logo at the rail's logo height (else the brand's name), then the
eyebrow in the display font in italic in the dark `accent`, the headline at
52 px in the display font in the dark `ink`, and the line in the dark
`ink-secondary`. A project that sets none of them keeps the picture, and its
sign-in page is main's.

The consent and device pages keep the centred column. All access pages draw
in the brand's fonts: they link `/brand/look.css`, whose `@font-face` rules
name only `/brand/fonts/`, and their policy allows fonts from that folder
alone. `mb brand preview` draws its sign-in card in the same fonts.

The panel's three texts take no colours of their own: a house style that
colours its eyebrow, headline and line differently sets the dark `accent`,
`ink` and `ink-secondary`, which `mb check` measures on the dark `surface`.

### 1b. Sign-in photo and video

A project may want the photo or the short video from the top of its own
website beside the sign-in form. `components.sign_in` gains:

| Key | Values | Default |
|---|---|---|
| `image` | a JPEG, PNG or WebP directly under `brand/`, at most 1 MiB, 1200 x 800 to 4096 px a side | none |
| `video` | a silent MP4 (H.264) directly under `brand/`, at most 4 MiB and 30 s; only with `image` | none |
| `position` | `center`, `top`, `bottom`, `left`, `right`, or two whole percentages across then down | `center` |

- **Files.** Each names a plain file directly under `brand/`, in lower-case
  letters, digits, hyphens and underscores; any other path, a link, a folder
  or a logo's or social image's name is refused. The type is read from the
  first bytes (and an MP4's boxes), never trusted from the extension, which
  must agree. `mb build` bakes the photo as `sign-in.jpg`, `.png` or `.webp`
  and the video as `sign-in.mp4`, writes their paths into `brand.json` as
  `paths.sign_in_image` and `paths.sign_in_video`, and the focal point into
  `look.css` as `--sign-in-position`. The api serves each at that one path,
  refuses at start a file whose first bytes are another kind, holds the video
  to 4 MiB, and answers it in byte ranges for Safari. `mb brand apply` takes
  each as a path relative to its document, as for the logo, and copies it to
  `brand/sign-in.<ext>`.
- **Drawing.** A photo alone draws the panel. It fills the panel
  (`object-fit: cover`) at `position`, with an empty `alt`, absolutely placed
  in the panel's box, so nothing shifts. The palette's glows give way to an
  overlay of the dark `surface`: 55% under the logo at the top, 20% over the
  photo, and 85% behind the eyebrow, headline and line, which move to the
  panel's foot. That band is the text block's own background, from 160 px
  above the eyebrow to the panel's edges, so it holds however the headline
  wraps. The overlay uses the `surface` role with opacity and masks, so
  `access.css` still names no colour.
- **Video.** `<video muted autoplay loop playsinline preload="metadata">`
  with the photo as its poster, no controls, `aria-hidden` and out of the tab
  order. Its one `<source>` carries `media="(min-width: 1024px) and
  (prefers-reduced-motion: no-preference)"`, so below 1024 px, where the panel
  is hidden, and under reduced motion no source matches, the browser asks for
  no video, and the photo shows. The pause control is D5's checkbox; it is
  not drawn under reduced motion. A file with a sound track is refused
  rather than stripped, so what is served is what was
  reviewed.
- **Contrast.** `mb check` cannot measure text over a photo. It measures each
  text on the overlay's darkest stop over the photo's worst pixel, the dark
  `surface` at 85% over white and over black: the eyebrow (`accent`) and the
  line (`ink-secondary`) at 4.5:1, the 52 px headline (`ink`) at 3:1, as
  `brand.contrast`. The photo itself is not measured. The existing eyebrow
  check on the plain dark `surface` stays.
- **Refusal codes.** `brand.sign_in_image_missing`,
  `brand.sign_in_image_type`, `brand.sign_in_image_too_large` (bytes or
  pixels), `brand.sign_in_image_too_small`, `brand.sign_in_video_missing`,
  `brand.sign_in_video_type`, `brand.sign_in_video_audio`,
  `brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`,
  `brand.sign_in_video_without_image`; a bad focal point is
  `brand.component`.
- **Location.** Both are served to anyone as committed. A photo or video whose
  metadata gives a place (EXIF or XMP GPS, an MP4's `©xyz`, `loci` or Apple
  location key) is refused as `brand.media_metadata`, whose suggestion is
  `exiftool -all=` or `ffmpeg -map_metadata -1`. Other metadata passes.

The panel is 560 px wide at a 1024 px window and 816 px at 1440 px, so a
focal point such as `30% 60%` keeps the subject of a photo in view across that
range. A video that is a montage gets one focal point for all its shots, so
choose it for the still.

### 2. Rail

`components.rail` gains:

| Key | Values | Default | What it does |
|---|---|---|---|
| `active` | `tint` or `pill` | `tint` | `pill` fills the current item with `accent` and sets its text in `accent-ink`, a pair the palette measures at 4.5:1; the SPA draws it as `nav_item.style: filled` (#136) |
| `items` | `regular` or `large` | `regular` | `large`: 16 px text, 44 px rows, 20 px icons |
| `logo_height` | 12 to 32 (px) | 24 | the logo's height; a wordmark keeps its width in proportion |

Group headings now take the label type (`fonts.labels`: font, case and
tracking), as KPI group labels do. With the default labels nothing changes.
A project with upper-case headings sets `case: upper` and a `tracking` such
as `0.1`; the headings are drawn in `ink-muted`.

`fonts.labels` also takes an optional `kpi_case`, the case of KPI labels
and glow labels alone. It emits `--mb-label-case-kpi`; unset, those labels
follow `case`. This is kit 0.3.0.

### 3. Strip

`components.strip.style`: `none` (default) or `gradient`. `gradient` draws a
4 px band across the top of the app, from `gradient-start` on the left to
`gradient-end` on the right, above the rail and the page, and a 6 px band
across the top of the sign-in brand panel when it is drawn.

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
| `tooltip` | `raised` or `inverse` | `raised` | `inverse`: `ink` ground, `surface` text, no border, round corners; the pair is the palette's measured `ink` on `surface`. It turns the web charts' tooltips whatever the look's `tooltip.style` (#136) is, which also reaches reports and the KPI hint |

The web charts read both from the `data-chart-line` and `data-chart-tooltip`
attributes the shell sets on `<html>` from `brand.json`, beside the palette's
colours.

**Core fix.** Compact y-axis labels rounded neighbouring ticks to the same text
("4K, 4K, 3K, 3K"). An axis label now keeps as many significant digits as its
tick has, so 3,500 reads 3.5K and two ticks never share a label.

### 8. Card shadow

`shadow.card` gains `tinted`: `0 2px 8px` in the light `ink` at 6%, and in dark
mode black at 30%. A forest green ink of `#244a1c` gives `rgba(36,74,28,.06)`.
A report's look block and a custom block's frame hold no palette reference in
a shadow, so there `tinted` is the same shape in the kit's own ink tint.

### 9. Buttons and fields

`radius` gains `button` (every `.button`) and `field` (text fields and the
rail's search), each 0 to 32 or `pill`. Left out, each is `control`, so
checkboxes, menu rows and options keep the control radius when a project makes
its buttons pills.

### 10. Display serif fallback

A `{family, files}` font entry takes `fallback`: `sans-serif` (default),
`serif` or `monospace`. `serif` ends the family list with `ui-serif, Georgia,
serif`, so a display serif falls back to a serif while its file loads.

### 11. Home background

Under `page.inset: none` there is no sheet, so the home now shows the page
colour, as a dashboard does. Its cards stay on `surface`. Under the default
inset the home stays a sheet.

## Left out

- **Filter chip icons and count badges.** The core's chips are already pills
  with a label and a value. An icon per filter needs a declared icon per
  dimension, and a count needs a multi-value filter; both are page-definition
  work, not brand settings.
- **A word beside the sign-in logo.** A word set beside a logo is part of
  the logo's artwork; a project that wants it draws it into `logo-dark.svg`.
- **Chart drawings outside the web app** (API SVG and PNG exports) keep the
  regular line and tooltip.

## Example settings

```yaml
brand:
  fonts:
    text: {family: Acme Sans, files: brand/fonts/acme-sans-*}
    display: {family: Acme Serif, files: brand/fonts/acme-serif-*, fallback: serif}
    numbers: text
    labels: {font: text, case: upper, tracking: 0.1}
  radius: {card: 20, chip: pill, nav_item: 12, button: pill, field: pill}
  shadow: {card: tinted}
  components:
    rail: {style: dark, active: pill, items: large, logo_height: 20}
    page: {inset: none}
    strip: {style: gradient}
    section_titles: {numbered: true, number_font: display, number_style: italic, number_colour: previous}
    kpi_tiles: {layout: cards, change: inline, label: dotted}
    charts: {line: bold, tooltip: inverse}
    sign_in:
      eyebrow: Acme Metrics
      headline: "Numbers you trust.\nIn one place."
      line: For every team.
      image: brand/sign-in.jpg
      video: brand/sign-in.mp4
      position: "30% 60%"
```

with `brand/sign-in.jpg` and `brand/sign-in.mp4` in the project, not in the
core, and in the project's palette, `palettes/acme.yml`:

```yaml
extends: bottle
light:
  previous: "#9e5c95"        # plum, darkened to 4.5:1 for section numbers
  gradient-start: "#a3609a"  # plum
  gradient-end: "#a8cf45"    # lime
dark:
  previous: "#b36faa"        # plum, lightened to 4.5:1 for section numbers
  gradient-start: "#a3609a"
  gradient-end: "#a8cf45"
```

## Tests

- CLI: each new key's choices, ranges and text in `test_look.py`; the
  section number contrast in `test_check.py`; `look.css` tokens for each key
  in `test_look_css.py`; the optional gradient roles in the palette tests.
- Web: `brand.test.ts` parses and applies each new component; the section
  count across dashboard sections in a browser test; distinct axis labels.
- API: `brand.json`'s sign-in settings are read and refused when malformed;
  the panel replaces the picture only when a brand sets its text, and the
  page keeps the dev sign-in; every access page links
  `look.css` last and its policy allows fonts from `/brand/fonts/` only.
- Photo and video, CLI (`test_sign_in_media.py`): each refusal code, hostile
  paths, a link, the apply copy, the baked names, paths and focal point, and
  the contrast on the darkest stop, all on synthetic headers and boxes.
- Photo and video, api: the loader's paths, first bytes and limits
  (`load.test.ts`); the markup, `media-src` only with a video and byte ranges
  (`pages_security_test.ts`); in Chromium, the photo from `/brand/` at its
  focal point with no policy error, the video playing muted and looped from
  ranges, no video request under reduced motion or below 1024 px, the text on
  the 0.85 stop, and the pause by keyboard (`access-css_security_test.ts`),
  on a synthetic 64 x 36 JPEG and a two-second H.264 clip.
