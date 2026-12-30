# Brand colours: one theme for light and dark

Ask the person for one brand colour, and a second only if the brand has one
it wants in the greys (often a navy or a charcoal). Then let `mb brand theme`
make every colour from them. Do not pick a page, surface, text or dark-mode
colour by hand: a hand-picked dark theme is where a brand goes wrong, such as
a pale accent on a saturated navy page.

```bash
mb brand theme "#0b6e4f" --dry-run --json
mb brand theme "#0b6e4f" --neutral "#1b2a3a" --json
mb brand preview --png .metrics_book/state/brand --json
```

In a document for `mb brand apply`, `components.sign_in.image` and `.video` are
paths relative to the document, copied to `brand/sign-in.*`; in stack.yml they
are `brand/` paths. Both are served to anyone as committed, so a photo or video
whose metadata gives a place (EXIF or XMP GPS, an MP4's `©xyz`, `loci` or
Apple location key) is refused as `brand.media_metadata`; remove it with
`exiftool -all= brand/sign-in.jpg` or
`ffmpeg -i in.mp4 -map_metadata -1 -an -c:v copy out.mp4`.

Read both PNGs before you call the brand done. Then check the running app
(`mb help preview`).

## How the theme is made

`mb brand theme` follows Material Design 3's tonal palettes, placed in OKLCH.
Every role is a fixed tone (CIELAB L*, 0 black to 100 white) of one of two
palettes:

- The accent palette keeps the brand colour's hue and chroma: the buttons,
  the selected item, focus, the current series and the sequential ramp.
- The neutral palette keeps a hue and almost no chroma (at most 0.02 OKLCH):
  the page, cards, borders and every text grey. A `--neutral` colour gives
  its hue only, so the greys lean towards it and never become it.

| Role | Light tone | Dark tone |
|---|---|---|
| page, surface | 98, 100 | 6, 10 |
| ink, secondary, muted | 10, 32, 42 | 95, 76, 66 |
| border, input | 91, 55 | 22, 52 |
| accent | the brand colour if white reads on it at 4.5:1, else tone 40 | the brand colour if the page reads on it at 4.5:1, else tone 80 |
| accent text | white | the page |
| accent-soft, nav highlight | 93 | 22 |

Contrast follows tone, so the table gives every brand the same contrast: a
tone 40 accent carries white text at 4.5:1 or more, and a tone 80 accent
carries the dark page's colour. A dark-mode accent is lighter than the
light-mode one, at the same hue and as much chroma as sRGB holds there: lighter
and still clearly the brand, never washed out.

The theme also sets the current, previous and plan series (tones of the
accent and of the greys) and the sequential ramp. It does not write the
status colours (better, warning and worse, with their soft grounds): the
palette resolver derives them on read, on the palette's own surface, by the
core's one rule (the shared amber's lightness and chroma, a green and a red
at the same, every text at 4.5:1 on its ground and the surface). The theme
checks the colours the project will get and reports their contrast. The breakdown colours stay the base palette's, which are already
checked for colour-blind separation.

## The proof

The result is held to the palette rules in both modes (`mb brand check`):
every text grey 4.5:1 on the page and on cards, the accent's text 4.5:1 on
the accent, the accent 3:1 on cards, the ink 4.5:1 on the nav highlight.
`--json` reports each accent's tone, whether the brand colour was used as it
is, and the measured contrast of each pair.

A refusal of a colour you gave names the argument as its `field` (`primary`
or `--dark`), the colour as its `value`, the `rule` it broke and a
`suggestion`: the nearest colour at the same hue that passes. Offer it to the
person, or run again without `--dark` and let the theme derive it.

## Changing it later

Run `mb brand theme` again: it writes `palettes/<project>.yml` whole, keeping
only what the theme does not derive: the `gradient-start` and `gradient-end` the
file names (the strip and the sign-in panel's glows) and each mode's `sidebar`,
the sidebar's own colours (docs/design/palettes.md). To set
only the accent over a core palette, use `mb brand accent`. To go back to the
core's colours, `mb brand palette bottle`.

## The sidebar

The app's sidebar is a deep version of the palette's `accent`, with a soft glow
and white pages beside it. Nothing has to be set: its colours are derived in both
modes, and every text on it holds 4.5:1 for any brand colour. Orange, yellow and
olive have no good deep tone: there the sidebar is near black and the current item is
filled with the accent of dark mode.
`components.rail.style`:

- `brand` (default): the brand's colour. A palette that names its own `sidebar`
  keeps it.
- `light`, `dark`: the palette's light or dark roles.

```bash
mb brand show --json   # "rail": what is set, by whom, what is drawn, and why
printf 'components:\n  rail: {style: light}\n' > look.yml
mb brand apply look.yml --dry-run --json
```

The sidebar shows `brand/logo-dark` and `brand/mark-dark`, or the light files
where there are none. Where one would read under 3:1 on it (`brand.rail.logo`; for a
light file, over a tenth of it), or a light-only palette has no dark roles that pass
(`brand.rail.palette`), the sidebar keeps the palette's own colours, and `mb check` and
`mb brand check` warn with the fix. A project that
sets `style: brand` itself is refused instead. Add the dark file with
`mb brand logo <file> --dark <file>`.

## The selected rail item and tooltips

Two look settings draw the brand's colours in a state, and both leave the app
as it is until set:

- `components.nav_item.style`: `soft` (default) or `filled`, the selected
  rail item on `accent` with `accent-ink` text.
- `components.tooltip.style`: `raised` (default) or `inverse`, tooltips on
  `ink` with `surface` text. Reports read it as `--mb-tooltip-ground` and
  `--mb-tooltip-ink` (`mb help kit`).

```bash
printf 'components:\n  nav_item: {style: filled}\n  tooltip: {style: inverse}\n' > look.yml
mb brand apply look.yml --dry-run --json
```

Another value is refused as `brand.component`, with the values that pass.

## Headings, tiles, choices and tables

Five look settings change how much something stands out. Each leaves the app
and reports as they are until set:

- `fonts.headings`: `regular` (default) or `large`, the app's page titles at
  34 px in place of 28 (from 640 px wide) and section titles at 19 px in place
  of 15. A guide's title and a report's page title stay as they are.
- `components.kpi_tiles.text`: `regular` (default) or `bold`, a tile's name
  and change.
- `components.segmented.selected`: `soft` (default) or `filled`, the chosen
  one of a row of choices on `accent` with `accent-ink` text.
- `components.section_titles.rule`: `true` (default) or `false`, the line
  beside a section's title.
- `components.table.style`: `lines` (default) or `card`, the card's corners
  and shadow, taller rows, bold names and numbers. A pivot keeps its grid.

```bash
printf 'fonts: {headings: large}\ncomponents:\n  table: {style: card}\n' > look.yml
mb brand apply look.yml --dry-run --json
```

## Glass on the floating layer

`material`: `solid` (default) or `glass`, Apple's word (SwiftUI
`.material`). Glass draws frosted glass, the regular material, on what floats
over content: the filter bar once it sticks, the phone top bar, menus,
popovers, the command menu and `raised` tooltips. The phone top bar is glass
only with `rail.style: light`: a sidebar in the brand's colour, the default, or
a dark one has a solid bar in its own colour. Never a pane, a card, a
table, a chart, the rail, a report or a custom block. A menu opened from a
glass surface is solid: only the outermost floating thing is glass.

You choose only glass or solid. `mb build` computes the ground's opacity for
the palette in each mode: the lowest of 72, 80, 88 and 100 percent at which
`ink-muted` keeps 4.5:1 on the glass over every role that can sit behind it
as a large area of one colour: `page`, `surface`, `sunken`, `accent` and the
chart series. Not `ink`: text is thin strokes, which the blur averages away.
A palette that needs 100 percent draws solid glass, and `mb brand check` warns
`brand.material.opaque` on `ink-muted`, with the role that forced it, the
contrast at 88 percent and the nearest `ink-muted` that passes. `mb brand show --json`
returns each mode's `percent`, `forced_by` and least `contrast` under
`material`. Readers who ask their system for less transparency or more
contrast see it solid.

```bash
printf 'material: glass\n' > look.yml
mb brand apply look.yml --dry-run --json
```

Another value is refused as `brand.material`, with the values that pass.

Sources: [Material color utilities](https://github.com/material-foundation/material-color-utilities),
[Material 3 color roles](https://m3.material.io/styles/color/roles),
[OKLCH in CSS](https://www.w3.org/TR/css-color-4/#ok-lab),
[WCAG contrast](https://www.w3.org/TR/WCAG22/#contrast-minimum).
