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
- **D3 Contrast rules hold.** Where Privilee's own value fails a core rule, the
  project keeps the closest value that passes, and this spec says so:
  - the Teal current line (`#7ec5c5`) is 1.96:1 on white, below the 3:1 for
    marks, so the light `current` stays `#589f9f`;
  - Deep Aegean (`#5489c1`) is 3.55:1 on the cream page, below 4.5:1 for
    text, so a section number in `previous` needs `#4277ae` in light mode and
    `#578cc4` in dark.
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
| 13 | Sign-in panel: Privilee's own photo, and its hero video, behind the message | look keys `components.sign_in.image`, `.video`, `.position` (1b) |

### 1. Sign-in page

`components.sign_in`:

| Key | Values | Default |
|---|---|---|
| `eyebrow` | 1 to 40 characters | none |
| `headline` | 1 to 80 characters, at most one line break | none |
| `line` | 1 to 120 characters | none |

Core main's sign-in page (#120, #121) is already split for every project: the
mark and name top left, the form in a frameless column with pill buttons, the
development sign-in and the "No way to sign in is set up yet" notice, the
sign-in line and support contact at its foot, and from 1024 px a picture
beside it, a person's agent over a rising chart. There is no layout to choose,
so a `layout` key is refused as an unknown key (`brand.look_key`).

A project that sets any of the three texts gets **the brand panel** in the
picture's place, from 1024 px wide and for a client's request too, in the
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

Privilee's eyebrow is set in Juana italic in Teal (`#7ec5c5` on `#012533`,
8.13:1), its headline in white, its line at 74% white. The dark `ink` and
`ink-secondary` are the closest measured roles.

### 1b. Sign-in photo and video

On 7 December 2026 Martin asked for "the image at the top of
https://privilee.ae/" on the sign-in page, then "maybe we can even have the
video on the side on the login page". `components.sign_in` gains:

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
  not drawn under reduced motion. Privilee's file has no sound track; a file
  with one is refused rather than stripped, so what is served is what was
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

Privilee's photo is the still of two runners on the Palm promenade, 1900 x
1248, and its video the 6.2 s, 1280 x 840 cut of privilee.ae's hero. Its
focal point is `40% 50%`, which keeps both runners in view from a 560 px
panel (1024 px wide) to an 816 px one (1440 px). The video is a montage, so
the focal point suits the runners' shot and the still more than the others.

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
      eyebrow: Privilee Metrics
      headline: "One company.\nOne source of truth."
      line: Every team. Every metric. Live.
      image: brand/sign-in.jpg
      video: brand/sign-in.mp4
      position: "40% 50%"
```

with `brand/sign-in.jpg` and `brand/sign-in.mp4` in Privilee's project, not in
the core.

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
  the panel replaces the picture only when a brand sets its text, and the
  page keeps the dev sign-in and the notice; every access page links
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
