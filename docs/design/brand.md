# Brand

An organisation running Metrics Book can make it look like its own: its name,
its logo, its icons, its colours, its typeface and how numbers read.
Everything else is the same in every installation. One command group, `mb
brand`, changes the brand. The brand lives in the project's git repository
like every other definition, so a change is reviewed in a pull request and
deployed by merging it.

## What a project can change, and what it cannot

The line follows what branded products already offer. [Okta's brand
settings](https://mobbin.com/screens/8737c147-e992-4323-9a11-bfd5cf02bd41) take
a logo, a square favicon up to 512 px, two colours and preview the sign-in
page. [Square](https://mobbin.com/screens/c864c7fe-748e-4875-ac5d-41dfb8cccce4)
takes a full logo, a small logo and one colour.
[Uvodo](https://mobbin.com/screens/e2fcd176-94f1-4705-9f87-96e6d87485ec) adds the
image shown when a link is shared. None of them let a customer restyle the
layout or the components.

| A project changes | Everyone gets the same |
|---|---|
| The product name | Layout, navigation and page structure |
| The full logo and the square mark, light and dark | Components and their states (focus, empty, error, loading) |
| The palette: a core palette or its own (`palettes.md`) | What each colour role means: `better` is always the good way |
| The typeface, from a pinned list or licensed files in `brand/fonts/`; display, numbers and label type (case, tracking) | The type scale and spacing scale |
| Corner radius for controls, cards, chips, nav items, buttons and text fields (0 to 32 px, or `pill` for chips, nav items, buttons and fields; a radius set wins over the app's round corners, and one left out keeps them: control and nav item 10 px, card 14 px, chip a pill, button and field the control's), card shadow (`none`, `soft`, `raised` or `tinted`), density (`compact` or `comfortable`), material (`solid` or `glass` on the floating layer) | The component set and its states |
| Named component variants: the rail, page inset, KPI tiles, segmented controls, the selected rail item `soft` or `filled`, tooltips `raised` or `inverse`, section titles, the strip, charts and the sign-in page ("Component variants", below) | Which components exist and where they sit |
| Light and dark, or one mode only (`modes`), and the mode a person sees first (`default_mode`) | The contrast and colour-blind checks, in each mode offered, and in dark for a rail set to `dark` or the sign-in panel under light only |
| Locale, currency and the first day of the week | Chart forms, legends and the one-axis rule |
| A sign-in line and a support contact | Interface icons: Lucide at one stroke weight |
| The image shown when a link is shared | The accessibility floors, which `mb check` enforces |

Two of the variants change a state rather than a shape. Each defaults to what
the app drew before it existed:
- `components.nav_item.style`: `soft` draws the selected rail item in `accent`
  on `nav-highlight`; `filled` draws the current page's row, a rail item or a
  tree row, on `accent` with `accent-ink` text and icon, a pair the palette
  rules hold to 4.5:1. The account row stays soft. Every other state is the
  same.
- `components.tooltip.style`: `raised` draws a tooltip on `surface-raised` with
  `ink` text, a `border` line and a shadow; `inverse` draws
  it on `ink` with `surface` text, which reads wherever `ink` reads on
  `surface`. The look block carries it as `--mb-tooltip-ground` and
  `--mb-tooltip-ink`, so a report's own chart tooltips follow it. The rail's
  label beside a collapsed icon is the rail's, not a tooltip, and keeps its look.

`material` is `solid` (default) or `glass`, Apple's word for it. Glass draws
frosted glass on what floats over content in the app: the filter bar once it
sticks, the phone top bar, menus, popovers, the command menu and `raised`
tooltips. The phone bar is glass under `rail.style: light` alone: a sidebar in the
brand's colour, the default, or a dark one has a solid bar in its own colour. Never content, so never a report or a custom block. A project picks
only the setting; `mb build` computes the ground's opacity per palette and
mode so `ink-muted` keeps 4.5:1 over every large area of one colour behind it:
`page`, `surface`, `sunken`, `accent` and the chart series. Not `ink`, whose
thin strokes the blur averages away. A palette that needs it solid warns
`brand.material.opaque` with the nearest `ink-muted` that passes (`kit.md`).
A visible change for every project: under `solid`, or with `material` unset,
the phone top bar is solid `surface`, the colour of the rail and of the menu it opens.
Only `glass` frosts it, and only over a light rail.

Two things are left out on purpose:
- **Custom script.** It would run with a signed-in person's session. Custom CSS is
  no part of the brand either: a project's own CSS lives in `styles.css` alone,
  under the rules of `mb help styles`, and reaches its pages and nothing else
  ([Page layouts](../specs/2026-12-18-page-layouts.md), L3). A colour, a font or a
  corner is one value for every page, so it stays a setting here.
- **Hiding where the product comes from.** The help menu always links to
  Metrics Book.

## The files

```
stack.yml
  brand:
    name: Acme Metrics         # default "Metrics Book"; 40 characters at most
    font: ibm-plex-sans        # default "inter"; one of the pinned list
    locale: da-DK              # default "en-GB"; a BCP 47 tag
    currency: DKK              # default "EUR"; ISO 4217
    week_starts: monday        # default "monday"
    time_zone: Europe/Copenhagen   # default "UTC"; an IANA name. The project's days end in it
    sign_in_line: Sign in with your Acme account.
    statement_footer: Confidential. Prepared for the named recipient only.   # printed on every page of an exported statement; 200 characters at most
    support: https://intranet.acme.example/data-help   # a URL or an email address
  palette: acme                # palettes.md

brand/
  logo.svg          # the full logo, landscape
  logo-dark.svg     # optional; the logo for dark mode
  mark.svg          # the square mark: top-left, favicon, app and connector icons
  mark-dark.svg     # optional
  social.png        # optional; 1200 x 630, shown when a link is shared
```

A project with no `brand:` and no `brand/` folder looks exactly like Metrics
Book: the core ships its own name, logo, mark and social image as the
defaults. The core's mark is the Metrics Book tile from
`packages/tokens/tile.svg`: a rounded square filled with the palette's `accent`,
the line mark drawn in its `accent-ink`. The tile brings its own ground, in
each mode: the light mark is drawn from the light palette's `accent`, and
`mark-dark.svg` from the dark palette's own `accent`, with the lines from
`tile_colours` of that mode. Where the accent is under 3:1 on that mode's
surface, the tile is that mode's `ink` with the lines in its `surface`. The
default palette, Bottle, gives a green tile, lighter in dark; the files on
disk are drawn in Harbor's colours. The
logo is that tile beside the name in the mode's `ink`, and
replacing either changes no project. A project that brings only `logo-dark` or
`mark-dark`, with no light file, keeps it as it is and shows the core's light
logo or mark, recoloured in its palette; nothing refuses. Each file may also be a PNG (`logo.png`, `mark.png`) where the
organisation has no vector logo.

## Icons, made from the mark

The project keeps one square mark. `mb build` makes every icon from it, so no
one hand-makes sixteen sizes and none of them drift.

The icons come from the project's own mark, else its own logo, else the core's
mark. Replacing only the logo (`mb brand logo`) therefore changes every tab too,
and a project never shows the Metrics Book mark beside its own name.

- **A project's own mark or logo** keeps its own colours, as its brand has them.
  It is drawn contained in the square, on the palette's light `surface`, at 80%
  of the side (94% at 16 px). A logo keeps its proportions, so a wide one fits
  its width and reads small. When the icons come from a logo wider than 2:1,
  `mb check` and `mb build` warn with `brand.icon_wide_logo`, the measured ratio
  and the fix: add a square mark with `mb brand mark <file>`. It is a warning,
  never a refusal.
- **The core's mark** is the tile: its shape in the palette's `accent-ink` on a
  filled square of its `accent`, drawn through an alpha mask. Mark and tile are
  at least 3:1 apart. A palette's `accent-ink` already passes 4.5:1 on its
  `accent`; where it would not, the tile draws the mark in white or black,
  whichever is further from the accent. The corner and the mark's share match
  `packages/tokens/tile.svg`, metricsbook.io's favicon: a radius of 6/32 of the
  side, and the mark framed from 7 to 25 of 32. At 16 px the mark is drawn
  larger, so the frame's lines fall on whole pixels.

Every icon comes from the light mode (the dark one for a project of dark mode
only), one drawing for light and dark tabs. A browser tab takes its colour from
the browser's theme or the site's tint, never from the page's
`prefers-color-scheme`, so an icon that swaps colour with the page can vanish
into a dark or coloured tab; each icon brings its own ground. iOS and Android cut
their own corners, so the touch and maskable icons are square, filled to the
edge.

| File | Size | Used by |
|---|---|---|
| `favicon.svg` | vector | browsers that take SVG; rounded |
| `favicon.ico` | 16, 32, 48 | every other browser; rounded |
| `apple-touch-icon.png` | 180 | iOS home screen; square, filled to the edge |
| `icon-192.png`, `icon-512.png` | 192, 512 | the web app manifest; rounded |
| `icon-maskable-512.png` | 512 | Android; square, the mark inside the 80% safe zone |
| `social.png` | 1200 x 630 | made from the logo on the palette's `page` when the project gives none |

metricsbook.io and the docs serve `packages/tokens/tile.svg` as their
`favicon.svg`, beside a `favicon.ico` and an `apple-touch-icon.png` that
`apps/cli/scripts/site_icons.py` draws from it with the same code; a test
refuses a copy that has drifted from the tile. The preview a shared link to
either shows, `apps/site/public/og.png` (1200 x 630), and the copy a person
uploads as GitHub's repository social preview, `og-github.png` (1280 x 640),
come from `apps/cli/scripts/site_social.py`: the tile, the name, the front
page's headline and a crop of the overview screenshot, in Inter. A test refuses
either when it differs from the script's output. The same script draws a
picture for each blog post, glossary term and comparison, from its film's still or its headline, into
`apps/site/public/og/`; a page without one shows `og.png`.

The connector uses them too. The MCP server's `serverInfo` carries the brand's
name as `title` and the icons in `icons`, as protocol 2025-11-25 allows, so
Claude and other clients show the organisation's own icon beside its tools.

## Component variants

Each variant is a choice of a few words, a bounded number or a short line of
text, never CSS. Left out, each is today's look.

| Key | Values (default first) | What changes |
|---|---|---|
| `rail.style` | `brand`, `light`, `dark` | `brand`: a deep sidebar in the palette's `accent`, with a faint tint of it round the white pages ("The sidebar", below). `light` and `dark`: the rail in the palette's light or dark roles. Its open team menu keeps the page's, so it is light on a dark rail |
| `rail.active` | `tint`, `pill` | `pill` fills the current row with `accent`, its text in `accent-ink`, as `nav_item.style: filled` does |
| `rail.items` | `regular`, `large` | `large`: 15 px text in 44 px rows, 20 px icons, the team menu and the collapsed rail included; sub pages and catalog folders have 14 px text in 36 px rows |
| `rail.logo_height` | 24, or 12 to 32 | the logo's height in px, in the menu and in the sign-in corner; a wordmark keeps its proportions. A stacked logo (your product name under your wordmark) works best at 28 to 32 |
| `page.inset` | `normal`, `none` | `none`: no sheet; every screen, such as the home, Goals and the guides, sits on the page colour |
| `kpi_tiles.layout` | `cards`, `joined` | separate cards or one joined strip |
| `kpi_tiles.change` | `pill`, `inline` | `inline`: the arrow and the signed change in `better` or `worse`, then "vs prior period" in `ink-muted` |
| `kpi_tiles.label` | `plain`, `dotted` | `dotted`: a dotted underline, as the tile opens the metric's definition |
| `kpi_tiles.text` | `regular`, `bold` | `bold`: the tile's name and change at weight 600 |
| `segmented.style` | `joined`, `pills` | |
| `segmented.selected` | `soft`, `filled` | `filled`: the chosen one on `accent` with `accent-ink` text, in either style |
| `section_titles.numbered` | `false`, `true` | 01, 02 down the page |
| `section_titles.rule` | `true`, `false` | `false`: no line from a section's title to the edge |
| `section_titles.number_font` | `numbers`, `display` | the number's family |
| `section_titles.number_style` | `normal`, `italic` | `italic` sets the number at the regular weight |
| `section_titles.number_colour` | `muted`, `previous` | `previous` must reach 4.5:1 on `page` and `surface` in each mode |
| `table.style` | `lines`, `card` | `card`: the card's corners and shadow, a `sunken` header, 44 px rows, cells in `ink`, the first column and the numbers at weight 600; a pivot keeps its grid |
| `strip.style` | `none`, `gradient` | a 4 px band of `gradient-start` to `gradient-end` across the top (palettes.md) |
| `charts.line` | `regular`, `bold` | `bold`: the current line at 2.5 px, the comparison at 1.5 px |
| `charts.tooltip` | `raised`, `inverse`, `dark` | `inverse`: a chart's tooltip in `surface` text on an `ink` ground with round corners, whatever `tooltip.style` is. `dark`: the same in light mode, and `ink` on `surface-raised` in dark mode, so it is dark in both |
| `sign_in.eyebrow` | 1 to 40 characters | the panel's eyebrow, in the display font, italic, in the dark `accent`, which must reach 4.5:1 on the dark `surface` |
| `sign_in.headline` | 1 to 80 characters, one line break at most | the panel's headline, 36 px in a narrow panel up to 52 px in a wide one, so two lines stay two lines |
| `sign_in.line` | 1 to 120 characters | the panel's line under the headline |
| `sign_in.image` | a JPEG, PNG or WebP directly under `brand/`, at most 1 MiB, 1200 x 800 to 4096 px a side | the panel's photo, filling it under a dark overlay |
| `sign_in.video` | a silent MP4 (H.264) directly under `brand/`, at most 4 MiB and 30 s; only with `image` | a loop over the photo, which is its poster |
| `sign_in.position` | `center` (default), `top`, `bottom`, `left`, `right`, or two whole percentages across then down, such as `30% 60%` | the photo's focal point, kept in view as the panel narrows |

### The sidebar

`rail.style: brand`, the default, draws the sidebar in a deep tone of the palette's
`accent` (`palettes.md`, The sidebar in the brand's colour). `mb build` resolves it:
`brand.json` holds `light` or `dark`, and `palette.css` the colours. A palette that names
its own `sidebar` keeps it, and a light one makes the rail light.

The sidebar shows the dark logo and mark, or the light files where there are no dark
ones. Each must reach 3:1 on the sidebar's ground and on its glow. A dark file is
measured as on a surface, by its median pixel. A light one was drawn for white, and can
be a coloured mark beside a near-black name: nine tenths of its pixels must reach it. With one mode only, light, the palette's dark roles must also resolve and pass,
as a mark the sidebar does not name takes them. Where either fails:

- the project left the style out: the sidebar keeps the palette's own colours, as
  before, and `mb check` and
  `mb brand check` warn with `brand.rail.logo` or `brand.rail.palette` and the fix;
- the project set `brand` itself: the same code refuses.

The core's own dark logo and mark take the sidebar's white in that image, wherever a
dark ground shows them. The icons keep the accent tile. `mb brand show` gives what is
set, whether the project set it, what is drawn and why.

`fonts.headings` takes `regular` (default) or `large`: the app's page titles at
34 px in place of 28 (from 640 px wide) and section titles at 19 px in place of
15, both at weight 500 in place of 600. A guide's title and a report's page
title stay as they are.

A font entry of the project's own files also takes `fallback`: `sans-serif`
(default), `serif` or `monospace`, the generic family the browser uses while the
file loads, so a display serif never falls back to a sans.

A brand that sets any of the sign-in eyebrow, headline and line draws its own
panel on the sign-in page in place of the core's picture, from 1024 px wide,
for an OAuth client's request too. The panel is in the palette's dark roles in both
modes: the dark `surface` with soft glows of the gradient roles, the strip when
`strip.style` is `gradient`, then the eyebrow, headline and line at its foot. The panel draws no logo and no name: the logo sits only in the column's corner. The column beside
it is the core's: its logo, or the mark and name, top left, "Sign in to <name>", the pill provider
buttons, the development sign-in, and the sign-in line and support contact at
its foot. A brand that sets none of them keeps the
picture. Choice and range refusals use `brand.component`, `brand.radius` and
`brand.shadow`; an unknown key, `layout` included, uses `brand.look_key`; texts
use `sign_in_line_length` and `sign_in_line_control_character`, which also
refuses Unicode format characters such as bidirectional controls; a contrast uses
`brand.contrast`.

### The statement footer

`statement_footer` is one line printed at the foot of every page of an exported
statement, with "Page X of N" at the other end. A page prints as a statement
when it holds a `statement` block and is exported to PDF. A brand without the
setting prints no footer line, only the page number. The text refuses an empty
value or one over 200 characters (`statement_footer_length`) and any control or
Unicode format character (`statement_footer_control_character`).

### The sign-in photo and video

`sign_in.image` puts a project photo behind the panel's text, and
`sign_in.video` a short silent loop over it. A photo alone draws the panel too.
Each names a file directly under `brand/`, in lower case, such as
`brand/sign-in.jpg`; `mb build` bakes it as `sign-in.jpg`, `.png`, `.webp` or
`sign-in.mp4`, whatever the project called it, and the api serves it at that
one path under `/brand/`. `mb brand apply` takes a path relative to its
document, as for the logo, and copies the file to `brand/sign-in.<ext>`.

- **The photo** is known by its first bytes, not its extension, which must
  agree. It is at most 1 MiB and 4096 px a side, and at least 1200 x 800 so
  it stays sharp beside the form at 1440 x 900. It fills the panel
  (`object-fit: cover`) at `position`, has an empty `alt`, and holds its box,
  so nothing moves as it loads.
- **The overlay** is drawn from the dark `surface`, never project CSS: 55% at
  the top under the logo, 20% over the photo, and 85% behind the eyebrow,
  headline and line, which sit at the panel's foot over that darkest stop.
  The palette's glows are not drawn over a photo.
- **The video** is an MP4 (its `ftyp` box) of H.264 with no sound track: mb
  strips nothing, so a file with sound is refused. It is at most 4 MiB and
  30 s. It plays muted, looped and inline with no controls, hidden from
  assistive technology, and the photo shows until it plays.
- **Location.** Both files are served to anyone as committed, and a phone
  writes where it was into each. A photo whose EXIF GPS block gives a latitude
  or longitude, or whose XMP holds a GPS key, and a video with a `©xyz` or
  `loci` box, an Apple location key or XMP GPS keys in its metadata, is
  refused as `brand.media_metadata`, with `exiftool -all=` or
  `ffmpeg -map_metadata -1` as the fix. Other metadata, such as an encoder's
  name or an orientation, passes: nearly every exported file has some.
- **Motion.** The video's source carries
  `media="(min-width: 1024px) and (prefers-reduced-motion: no-preference)"`,
  so below 1024 px, where the panel is hidden, and under reduced motion the
  browser asks for no video at all and shows the photo. A round pause button
  in the panel's corner hides the moving video and shows the still (WCAG
  2.2.2), by keyboard too, for as long as the page is open. The access pages
  run no script, so it is a checkbox styled as a button; nothing is stored.
  `pause_button: false` (default `true`; any other value is refused as
  `brand.component`) leaves the button out: the video loops, muted, and the
  panel meets 2.2.2 only for viewers who ask for reduced motion, who see the
  photo. `mb build` writes the key into brand.json only when it is false.
  `inset: none` (default `normal`; any other value is refused as
  `brand.component`) draws the panel edge to edge: the page splits in two equal
  halves from 1024 pixels, and the panel has no margin and square corners. It
  is written into brand.json only when it is `none`.
- **Contrast.** No rule can measure text over a photo, so `mb check` measures
  each text on the overlay's darkest stop over the photo's worst pixel: the
  dark `surface` at 85% over white and over black, whichever is worse. The
  eyebrow (`accent`) and the line (`ink-secondary`) need 4.5:1 and the 36 to 52 px
  headline (`ink`) 3:1, as `brand.contrast`. The photo itself is not
  measured; a bright photo is safe only because the text sits on that stop.

Refusal codes: `brand.sign_in_image_missing` (no such file, or a path that is
not a plain name directly under `brand/`), `brand.sign_in_image_type`,
`brand.sign_in_image_too_large` (bytes or pixels),
`brand.sign_in_image_too_small`, `brand.sign_in_video_missing`,
`brand.sign_in_video_type`, `brand.sign_in_video_audio`,
`brand.sign_in_video_too_large`, `brand.sign_in_video_too_long`,
`brand.sign_in_video_without_image` and `brand.media_metadata`. A focal point that is neither a keyword
nor two percentages is `brand.component`.

## Built for agents first

Most brands will be set by an agent working with a person: "make it look like
acme.example". So the files above are the interface, and an agent may edit
them directly. `mb brand` is a faster way to edit the same files, and `mb
check` guards both routes. For an agent, that means:

- **Nothing asks a question.** No prompt, no editor, no browser that must be
  closed. Every command finishes on its own and exits 0 or 1.
- **One call sets everything.** `mb brand apply brand.yml` takes the whole brand
  as one document: the `brand:` keys, file paths for the logo and the mark, and
  an accent. It applies all of it or none, so an agent never leaves a half-made
  brand. It is a patch: only the keys the document names change, and a key set to
  `null` returns to its default.
- **JSON in and out.** `--json` prints the result as one JSON document: what
  changed, every check with its measured number, and each derived value, such
  as the dark accent and its contrast.
- **Refusals an agent can act on.** Each refusal has a stable `code`, the
  `field`, the measured value, the rule, and a `suggestion` that would pass:
  the nearest passing colour, or the missing dark logo to add.
- **`--dry-run`** shows the files a command would write, as a diff, without
  writing them.
- **A preview the agent can see.** `mb brand preview --png <dir>` writes
  screenshots, light and dark, of the icons, the logo and mark and a swatch
  sheet of every colour role with its contrast; `mb kit preview --specimen`
  shoots every component and the sign-in page in the running app. The agent
  reads them to judge its own work, and shows them to the person.
- **Documented where agents look.** The project's `AGENTS.md` managed block
  says how to rebrand, in five lines with one example.

A person can run the same commands. Phase 8 may add a settings screen that
writes the same files through a pull request; it adds nothing the CLI lacks.

## `mb brand`

Every subcommand writes files in the project and nothing else. Each one prints
what it changed, takes `--json`, and refuses with the reason and the fix.

| Command | What it does |
|---|---|
| `mb brand show` | the brand as resolved, with each value's source (project or default) |
| `mb brand apply brand.yml` | sets the whole brand from one document, all or nothing |
| `mb brand check` | runs only the brand and palette checks, with suggestions |
| `mb brand name "Acme Metrics"` | sets the name |
| `mb brand logo acme.svg [--dark acme-dark.svg]` | checks and copies the full logo |
| `mb brand mark acme-mark.svg [--dark ...]` | checks and copies the square mark |
| `mb brand accent "#0b6e4f" [--dark "#3fb68b"]` | writes `palettes/<project>.yml` extending the current palette with this accent and `current`; without `--dark`, steps the colour lighter in OKLCH until it passes the dark checks; then runs the palette checks |
| `mb brand theme "#0b6e4f" [--neutral "#1b2a3a"] [--dark ...]` | writes `palettes/<project>.yml` with the grounds, text, accent and sequential ramp of both modes derived from one or two brand colours (docs/design/palettes.md, A theme from brand colours); refuses a result that breaks a palette rule with the nearest colour that passes |
| `mb brand palette fjord` | names a core or project palette |
| `mb brand font ibm-plex-sans` | sets the typeface; `mb brand font` lists the choices |
| `mb brand locale da-DK [--currency DKK] [--week-starts monday]` | sets how numbers read |
| `mb brand preview [--png <dir>]` | writes a page showing every icon at size, the logo and mark in each mode, the social image and a swatch sheet of every colour role by group, with its contrast where a rule holds it; with `--png`, screenshots of it in each mode instead of opening it. Components and the sign-in page are shot by `mb kit preview --specimen` |
| `mb brand reset [name\|logo\|mark\|accent\|font\|locale]` | returns that part, or all of it, to the default |

`accent` sets `accent` and `current` to the one colour in each mode, and
`accent-soft` to that colour mixed over the palette's `surface` at the share
Harbor's `accent-soft` is of Harbor's `accent`, so a selected state follows the
brand colour. Every other role stays as the palette it extends has it. It
refuses an accent that breaks a palette rule (its ink below 4.5:1, or `current`
below 3:1 on the surface) and offers the nearest colour that passes. The result
carries the light and dark accent, the derived `accent-soft`, and their
contrast. The file it writes is `palettes/<project name>.yml`, updated in place
by the next `accent`.

`reset accent` takes out only the roles `accent` wrote. The file is deleted
when nothing else is left in it, and only then does `stack.yml` name the
palette the file extended. `apply` takes `palette`, `accent` and `accent_dark`
beside the other keys, the palette first. `accent: null` is `reset accent`;
`palette: null` also names the default palette.

A project with no mark or logo of its own shows the core's tile and logo drawn
in the resolved palette's colours: the tile in each mode's own `accent`
with its `accent-ink` lines, the name in the mode's `ink`. An accent under 3:1
on its mode's surface gives an `ink` tile. That copy is
made each time the icons or the preview are, and is never written into the
project.

## Rules `mb check` applies

- **SVG** is read with an allowlist: shapes, paths, groups, gradients, clip
  paths, masks, `title` and `desc`, with presentation attributes only. Script,
  `foreignObject`, event handlers, `style` with `url()`, and any `href` that
  does not point inside the file are refused, and so are text (convert it to
  outlines), processing instructions and backslash escapes. Each value is held
  to a grammar: a paint is a colour, `none`, `currentColor` or one `url(#id)`
  of this file. A file has at most 100 `<use>` elements, nested three deep,
  none referring to itself, by `href`, `mask`, `clip-path`, `fill` or `stroke`.
  100 KB at most. What is stored is the checked tree written out again, never
  the file that came in; `mb check` fails on a file that is not that tree, and
  `mb fmt` rewrites it.
- **PNG** is decoded to prove it is one: 1 MB at most, at least 512 x 512 for a
  mark, at least 200 px tall for a logo.
- **The mark** is square, within 1%.
- **Contrast.** The mark and the logo must stand at least 3:1 against the
  palette's `surface` in their mode. It is measured at the file's median opaque
  pixel: the file is drawn 128 px wide, each pixel with alpha 230 or more is
  held against the surface with the palette core's contrast, and the pixel at
  the median of those ratios decides, rounded down to two places. A thin pale
  edge does not fail a logo whose body passes, and a logo whose body fails is
  not rescued by an edge. A logo that fails in dark mode needs `logo-dark`.
- **The name** is 1 to 40 characters, with no control characters.
- **The sign-in line** is 1 to 120 characters, with no control characters.
- **The support contact** is an https URL with a host and no user or
  password, or an email address of letters, digits and `._+-`, never `%`
  (rendered as a `mailto:` link), so a link carries no mail header and hides
  no host. It has no quote, angle bracket, backslash or whitespace.
- **The font** is one of the pinned list.
- **Locale and currency** are known tags.

## The typefaces

The web app and the sign-in, consent and device pages serve the font from their
own image: `mb build` copies the vendored woff2 files of each pinned face the
look draws into the brand image's `fonts/`, and `look.css` declares them at
`/brand/fonts/`. They are the latin and latin-ext subsets, upright, of the same
pinned version a report links; other scripts, and italics, fall back to the
system's face. The files and their licences live in the CLI's assets, so a
build needs no network for them. A report is a single file that
anfra serves, so it loads the font from a pinned CDN URL with an integrity
hash, as the reports do today. `mb fmt` writes that `<link>` between
`<!-- font -->` and `<!-- font end -->` markers, the same way it writes the
palette block, in the project's typeface (Inter for a template). The block
defines `--mb-font`, the text role's face, own or pinned; a report sets its body in `var(--mb-font)` and its charts
read the property, and names no typeface of its own. A project's own font files
reach a report through the same block, an `@font-face` for each at
`/brand/fonts/<file>`. The list is short on purpose: each typeface is checked at the
type scale, and in tables with tabular figures.

| Name | Why it is on the list |
|---|---|
| `inter` (default) | made for interfaces; tabular figures |
| `ibm-plex-sans` | a corporate look with real tabular figures |
| `source-sans-3` | narrow, so dense tables fit |
| `public-sans` | neutral, from the US government's design system |
| `atkinson-hyperlegible` | the most legible at small sizes |

## Where the brand shows

- **The web app:** the logo top-left (the mark when the sidebar is
  collapsed), the name in the title, the favicons and the manifest. The SPA
  reads `brand.json` and `palette.css`, which the api serves (Phase 8).
  A dark rail (`components.rail.style: dark`, or `brand`) keeps its dark colours when only
  light is offered: `palette.css` holds the light roles on `:root` and the
  palette's dark roles on `.dark`, which the rail sets on itself, with no
  `prefers-color-scheme` block, so the app as a whole never turns dark. The api
  paints the one offered mode on the page whatever a person stored, and the
  SPA shows it before `brand.json` arrives. The checks measure those dark roles,
  and the dark logo and mark on the dark surface, as for an offered dark mode.
- **One mode on the api's pages:** a brand that offers light only gives the
  sign-in, consent and device pages no `dark` class, so they stay light under a
  dark system setting, and show the light mark alone; a dark only brand shows
  its dark mark alone. The sign-in page's brand panel (`components.sign_in`)
  is `.dark.night` and keeps the palette's dark roles, the gradient's two ends
  included, under light only too: `palette.css` holds them on `.dark` and the
  checks measure them, as for a dark rail.
- **The api's own pages:** sign-in, consent and device approval carry the mark,
  the name, the sign-in line, the support contact and the favicons, in the
  palette's colours and the project's `look.css` fonts and radii. Sign-in is a
  split page: the logo alone top left when the project has a logo of its own
  (`rail.logo_height` high, 24 px by default; at most 320 wide; its dark
  variant in dark mode when both modes are offered), else the mark and name;
  the form with no frame and pill
  buttons, and from 1024 pixels a picture beside it: a person's agent
  answering a question about a metric, over a line rising past last year's on
  the brand's `accent-soft` to a marked today and a dotted plan. It is drawn
  from palette roles only, its words on measured pairs and no figure a person
  could take for their own data, so it follows any brand in both modes. A
  brand's own sign-in panel (`components.sign_in`, above) takes its place,
  over the brand's photo and video when it has them.
- **Reports:** they take the palette, typeface, locale and currency. The anfra
  viewer around them keeps anfra's own name and colours: anfra 0.13.3 has no
  setting for a viewer's name or logo (checked 2026-10-27, see "What anfra lets
  a brand change"). The report host supplies the number settings.
- **The connector:** the name and icons in `serverInfo`.
- **Shared links:** `social.png` and the name in the Open Graph tags.

## Reading and writing brand files safely

`mb brand` reads and writes only files in the project. It refuses a `brand/`
folder or file that is a symbolic link, writes each file to a new one beside it
and renames it into place, and refuses an output folder outside the project.
A logo or mark named on the command line may come from anywhere, since an
agent passes a downloaded file, but it must be a plain file under 1 MB, and the
result's `changed` says when it came from outside the project.

## Serving brand files safely

The api serves brand files from fixed paths named in the public-paths list.
Each response has its exact `Content-Type`, `X-Content-Type-Options: nosniff`
and `Content-Security-Policy: default-src 'none'; sandbox`, so an SVG opened
directly can run nothing and loads nothing. (The api's own policy has no
`style-src`, and a browser enforces both, so a `style-src` here would let
nothing in.) The SPA shows SVGs through
`<img>`, never inline.

`mb build` stages the brand for the api image: `brand.json`, `palette.css`, the
logo and the mark as the project gave them, and every icon made from the mark.
The api serves them at `/brand/<name>`, one public path for each name in
`apps/api/src/brand/paths.ts` and no prefix, from a map built at start. A
request is matched against the map and never joined onto a folder, so a file
planted next to the real ones is not served. The api's own pages draw the mark
and favicons from these paths (the favicon links are relative, since a browser
reads them from this site) and carry an `og:image` address that is absolute
under `PUBLIC_BASE_URL`, which a crawler reads from another site. The
connector's `serverInfo` carries the brand's name as `title` and `favicon.svg`,
`icon-192.png` and `icon-512.png` as `icons`, each an absolute URL under
`PUBLIC_BASE_URL`. `favicon.ico`, `favicon.svg` and `apple-touch-icon.png` also answer at
the root (`/favicon.ico` and so on), the same file and headers, because a
client that knows only the domain looks there: a browser, a favicon service,
and an AI assistant drawing a connector's tile before it is signed in, when
`serverInfo` is still behind the token. Only those three names; any other root
path stays behind the gate.

The sign-in photo and video are four more names in that map: `sign-in.jpg`,
`sign-in.png` and `sign-in.webp` for the photo and `sign-in.mp4` for the
video, each sent as its name's type and refused at start if its first bytes
are another kind. The video may be 4 MiB, every other file 1 MiB. It is
answered in byte ranges (`Accept-Ranges: bytes`, `206` with
`Content-Range`, `416` past its end), which Safari needs to play it. The
sign-in page's policy gains `media-src <PUBLIC_BASE_URL origin>/brand/` only
when the brand has a video; the photo is an image from `/brand/`, which the
policy already allows.

A support contact that is a URL must be `https:`; an email address becomes a
`mailto:` link. `mb check` and `mb build` refuse `http:` by the same rule
(`support_invalid`, with the `https:` address as the suggestion), `mb build`
before any image is built, and the api refuses to start on a `brand.json`
that holds anything else.

## What anfra lets a brand change

anfra 0.13.3 (the image inspected) has no setting for the viewer's name or logo.
Looked for in the image on 2026-10-27: `anfra serve` takes `--addr`,
`--no-apps`, `--no-mcp` and `--no-watch`; `.anfra/config.yml` holds the
publish destination (`org.url`); the `ANFRA_*` variables set paths, ports and
URLs; and the viewer's page title (`Data Apps`) and accent are compiled into
its embedded page. anfra's own `docs/usage/configs.md` was not at hand, so this
reads the binary and not the documentation. Recheck at the next anfra bump
(`docs/decisions/anfra.md`). Until then `mb build` sets nothing for anfra, and a
report takes its palette and typeface blocks. The report host applies the
number settings described below.

## Number delivery trace (18 November 2026)

`stage_brand` resolves the defaults and stack.yml into the image's
`brand/brand.json`, including locale and currency. The API serves that file
unchanged. Its loader keeps only page identity; the SPA parser keeps name
and paths. Neither retains the number settings. Catalog values and API SVG
and PNG use `@metrics-book/charts`, whose formatter selects en-US and EUR.
Operations costs have their own fixed USD format.

Reports are HTML definitions returned by the API, mounted by the SPA's anfra
0.18.0 SDK host in an opaque sandbox. The same host renders preview images.
The reports create Intl.NumberFormat instances with the browser locale and
EUR, including compact money and percent formats. The SDK has frame plugins
but no locale or currency setting. Report query values arrive as strings;
formatting must not convert decimal amounts to binary floats.

## Number display

The number settings now follow that same brand file into catalog values and
chart axes, tooltips and SVG/PNG exports. Defaults are en-GB and EUR. A
value keeps the currency named in its definition. The brand currency applies
only to money without a defined currency, written as `[$]` in metric formats.
Locale controls notation. Nothing converts amounts. Decimal strings go directly
to Intl.NumberFormat. The report host installs a frame plugin before a definition runs, applying the
locale to that frame's Intl.NumberFormat constructors while retaining each
report's currency, precision and compact notation. Money formatters without
a currency use the brand currency. The preview renderer uses the same
host and the definition response's brand settings. Operations costs remain fixed USD.
