---
title: Brand your workspace
description: Set colours, logos, typography and theme defaults in your project and preview them before deployment.
---

Start at the root of your project repository. Run `mb brand show --json` to see which values come from your project and which come from the core. The ecommerce example inherits the product name "Metrics Book", the Bottle palette, Inter, the en-GB locale, EUR and a Monday week start.

## Try a different look

Save this as `brand.yml`. It gives the shop a teal palette, Danish number formatting and a compact layout. The keys in this input file start at the top level.

```yaml
name: North Shop
palette: fjord
locale: da-DK
currency: DKK
fonts:
  text: ibm-plex-sans
  numbers: text
density: compact
radius: { card: 10, chip: pill }
components:
  kpi_tiles: { layout: joined }
modes: [light, dark]
default_mode: system
```

```sh
mb brand apply brand.yml --dry-run --json
mb brand apply brand.yml --json
mb brand check --json
mb brand preview --png .metrics_book/state/brand --json
```

Open `.metrics_book/state/brand/preview.html` for the sign-in page, report header and icon sizes. Compare `preview-light.png` and `preview-dark.png` in the same directory. The preview uses installed fonts and may substitute a family. To check the served font and layout on your own pages, open the running project using the [local stack guide](/docs/guides/one-vm/).

The CLI merges the named settings into `brand:` in `stack.yml` and writes the palette name under the separate top-level `palette` key. You can edit those settings directly. In an apply document, set a key to `null` to remove its override. Review the changed project files and [rebuild the project images](/docs/deploy/) to publish the look. Project authors need write access to the project files. Each reader can choose a personal mode from those offered by the project.

## Choose colours and artwork

Choose a built-in palette with `mb brand palette fjord`. The supplied choices are `bottle`, `fjord`, `graphite`, `harbor` and `iris`. For a brand colour, run `mb brand accent "#0b6e4f" --dry-run --json`. This proposes a palette in `palettes/<project-name>.yml` with a matching current-series colour and a derived dark accent. Inspect the measured contrast and suggested correction if refused. Run the command without `--dry-run` to apply a passing colour. Supply `--dark` to check your own dark accent.

Use your own files in place of these example paths:

```sh
mb brand logo artwork/full.svg --dark artwork/full-dark.svg
mb brand mark artwork/square.svg --dark artwork/square-dark.svg
```

The full logo and square mark go under `brand/`. The mark supplies the favicon and app icons at build time; without a mark, your logo does, so replacing only the logo changes the browser tab too. Your mark or logo keeps its own colours on the palette's surface, in a filled square that reads on any browser tab. A logo wider than 2:1 is hard to read at 16 pixels, so `mb check` warns and suggests adding a square mark with `mb brand mark`. Use SVG with outlined lettering or PNG. A PNG mark needs at least 512 by 512 pixels and a PNG logo needs at least 200 pixels of height. Dark variants are optional when the same artwork passes contrast on both surfaces. For a link-sharing image, add `social: artwork/share.png` to the apply document with a 1200 by 630 PNG. Asset paths are relative to that document. The sign-in page shows your logo alone in its top-left corner, and its dark variant in dark mode, so use a logo that spells your product's name. Without a logo of your own, the corner shows your mark and name. Set `sign_in_line` for the sign-in message and `support` for the help contact (an HTTPS URL or email address). Both default to empty. Set `statement_footer` (200 characters at most, default empty) for the line printed on every page of an exported statement. A logo of your own also prints in the statement's masthead; without one it prints no logo.

## Set typography, shape and colour mode

- **Fonts.** Run `mb brand font` for the pinned families. Text defaults to Inter. Display, numbers and labels inherit the text family by default. `fonts.labels` takes `font`, `case` (`none` or `upper`) and `tracking`. `case` applies to every label, including rail group headings. To keep KPI tile and metric card labels in mixed case under upper-case headings, set `case: upper` and `kpi_case: none`; `kpi_case` takes the same values and, left out, KPI labels follow `case`. For your own licensed font, put files such as `north-sans-regular.woff2` and `north-sans-700.woff2` directly in `brand/fonts/`. Set `fonts.text` or `fonts.display` to `{ family: North Sans, files: "brand/fonts/north-sans-*.woff2" }`. Include an upright regular or 400 file. Use either the flat `font` setting or `fonts.text` for body text.
- **Corners and density.** The default radii in pixels are 5 for controls, chips and navigation items, and 7 for cards. Each accepts a whole number from 0 to 32. Chips and navigation items also accept `pill`. `radius.button` and `radius.field` round buttons and text fields, the rail's search included, without rounding checkboxes or menu rows; both follow `control` until you set them, and both accept `pill`. Card shadow defaults to `none` and accepts `soft`, `raised` or `tinted`, a soft shadow in your palette's ink. Density defaults to `comfortable`.
- **Headings.** `fonts.headings: large` sets the app's page titles at 34 px in place of 28 (from 640 px wide) and section titles at 19 px in place of 15, both a weight lighter. A guide's title and a report's page title stay as they are. The default is `regular`.
- **Display fallback.** A family of your own files takes `fallback: serif` (or `monospace`) so a display serif never shows in a sans while its file loads.
- **Component styles.** Under `components`, the defaults are a sidebar in your brand's colour, normal page inset, separate KPI cards, joined segmented controls, a soft selected rail item, raised tooltips and unnumbered section titles. The alternatives are `rail.style: light` or `dark`, `page.inset: none`, `kpi_tiles.layout: joined`, `segmented.style: pills`, `nav_item.style: filled` (the selected rail item on the accent), `tooltip.style: inverse` (tooltips on the ink colour) and `section_titles.numbered: true`. `kpi_tiles.text: bold` draws a tile's name and change bold, `segmented.selected: filled` puts the chosen one of a row of choices on the accent, `section_titles.rule: false` drops the line beside a section's title, and `table.style: card` gives tables the card's corners and shadow, taller rows and bold names and numbers; a pivot keeps its grid. Use nested YAML mappings as in the example above.
- **The sidebar.** It is a deep version of your palette's `accent`, with white pages beside it, in light and dark mode. Orange, yellow and olive have no good deep tone, so there the sidebar is near black and the current item is filled with your colour. Every text on it is readable for any brand colour, so there is nothing to tune. For a plain sidebar set `components: { rail: { style: light } }`, or `dark` for your palette's dark colours. To choose its colours yourself, name a `sidebar` in your palette. Your logo must be readable on it: the sidebar shows `brand/logo-dark` and `brand/mark-dark` when you have them. If any real part of your logo would vanish, such as a black name beside a coloured mark, or your palette has no dark colours, the sidebar keeps your palette's own colours and `mb check` tells you what to add. If you set `style: brand` yourself, that is refused. `mb brand show` says which sidebar you get and why. Reports, PDFs and exports do not change.
- **A house style.** The rail takes `active: pill` (the current item filled with your accent, as `nav_item.style: filled` draws it), `items: large` and `logo_height` (12 to 32 pixels), which sizes your logo in the menu and in the sign-in corner. A stacked logo (your product name under your wordmark) works best at 28 to 32 pixels. `strip: { style: gradient }` draws a thin band across the top, from the palette's `gradient-start` to `gradient-end`. Section numbers take `number_font: display`, `number_style: italic` and `number_colour: previous`, which must reach 4.5:1 on the page. KPI tiles take `change: inline` and `label: dotted`. Charts take `line: bold` and `tooltip: inverse`, which turns a chart's tooltips around whatever `tooltip.style` is. `tooltip: dark` keeps them dark in both modes.
- **Sign-in page.** The sign-in page shows the form beside a picture from 1024 pixels wide. `sign_in: { eyebrow, headline, line }` replaces the picture with your own panel, in your palette's dark colours, with the gradient strip. Your logo sits only in the page's corner; the panel holds the eyebrow, headline and line over the palette's dark colours or your photo. Set any of the three; leave all out to keep the picture. The headline may break once: write `"Numbers you trust.\nIn one place."`. Add `image: brand/sign-in.jpg` to set the text over your own photo: a JPEG, PNG or WebP of at least 1200 by 800 pixels and at most 1 MiB, darkened from your palette where the text sits. `position: "30% 60%"` (across, then down) or `top`, `bottom`, `left`, `right` keeps the subject in view as the panel narrows. `video: brand/sign-in.mp4` adds a silent looping MP4 (H.264, at most 4 MiB and 30 seconds) over the photo, which shows until it plays and instead of it for anyone who asks for reduced motion; a pause button sits in the corner, and `pause_button: false` leaves it out so the video simply loops. Without the button the panel meets WCAG 2.2.2 only for viewers who ask their system for reduced motion, and those viewers see the still photo. `inset: none` draws the panel edge to edge, the page split in half, instead of as an inset card. In an apply document both are paths relative to the document, and `mb brand apply` copies them into `brand/`. `mb check` measures the text against the darkened stop, not the photo itself.
- **Glass.** Set `material: glass` for frosted glass on what floats over the page in the app: the filter bar once it sticks, the phone top bar, menus, popovers, the command menu and tooltips. The phone top bar is glass only with `rail.style: light`: a sidebar in your brand's colour, the default, or a dark one keeps a solid bar in its own colour. The default is `solid`. The glass's opacity is computed from your palette so muted text stays readable over anything behind it; if your palette needs it fully opaque, `mb brand check` warns `brand.material.opaque` and names the colour to change. Reports and custom blocks are content and never draw glass. A visible change: under `solid`, or with `material` unset, the phone top bar is now solid in the sidebar's colour, where it was translucent with a blur before.
- **Colour mode.** By default both modes are available and the initial mode follows the system. To choose the initial mode, set `default_mode` to `light` or `dark`. To require a single mode, set `modes: [light]` or `modes: [dark]` and omit `default_mode`. A single-mode project hides the switch, and every reader sees that mode, including one who chose dark before the project went light only.
- **Dark parts under light only.** With `modes: [light]`, two parts still draw in the palette's `dark:` roles while the rest of the app stays light: a sidebar in your brand's colour or set to `dark`, and the sign-in panel (`sign_in` with a text or a photo). For the panel and a rail set to `dark`, `mb check` and `mb build` hold those dark roles to the same contrast rules as an offered dark mode, and measure `brand/logo-dark` and `brand/mark-dark` on the dark surface. The palette needs dark roles, from its own `dark:` section or through `extends`; without them `mb check` refuses `palette.role.missing` on `dark.<role>`.
