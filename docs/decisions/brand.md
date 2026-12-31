# What a project can change of the brand, and how

The spec is `docs/design/brand.md`. Each decision below says when it stops
being right.

## No custom script, and no CSS in the brand

**A project changes the brand through named settings and image files, never
through a stylesheet or a script.** A stylesheet there would step around the palette
checks (contrast, colour-blind separation) on every screen, the sign-in page too,
and a script would run with a signed-in person's session. A project's own CSS lives
in `styles.css`: `mb check` measures it in the project's palette, and it reaches the
project's pages alone (`docs/specs/2026-12-18-page-layouts.md`, L3). Every SVG is read with an allowlist
(`metrics_book.brand.svg`): shapes, paths, groups, gradients, clip paths,
masks, `title`, `desc`, and a `<use>` or gradient reference to an id inside the
file. `style` may not hold `url()`, and a DOCTYPE or an entity is refused
before the file is parsed, which closes XXE and entity expansion.

Stops being right when an organisation needs a look of the shell or the sign-in page
that the settings cannot express. Until then the answer to "can we change X" is a new
setting in the spec.

## The sidebar takes the brand's colour unless a project says otherwise

**`components.rail.style` is `brand` by default: a deep sidebar made from the palette's
`accent`, with white pages beside it.** A new project then looks like its owner's product
after one brand colour, where a grey sidebar looked like everyone's. The colours are
derived and never written into a palette file, so a changed accent changes the sidebar
(`docs/design/palettes.md`, The sidebar in the brand's colour).

- Existing projects get it at their next upgrade, since what a setting left out means is
  the core's to choose. No project can fail for it: where its own logo or palette cannot
  carry the colour, the sidebar keeps the palette's own colours and `mb check` warns. Only a project that
  writes `brand` itself is refused.
- `mb build` resolves it, and `brand.json` holds `light` or `dark` as before. So the api,
  the app and a project's own frontend know no third value.
- Orange, yellow and olive get a near-black sidebar with the current item in the brand's
  light colour: at those hues a deep tone is a muddy brown, which no owner of an orange
  or a yellow brand would call theirs.
- The glow is drawn by the app's CSS from one colour. A palette file holds colours, never
  a gradient.

Stops being right when projects set `style: light` more often than they keep the default,
or when a brand needs a sidebar in a colour that is not its accent and a palette's own
`sidebar` does not give it.

## Icons are generated from the mark, never supplied

**A project gives one square mark; `generate_icons` makes the favicon, the
touch icon, the manifest icons, the maskable icon and the social image.**
Sixteen hand-made sizes drift, and a maskable icon drawn by hand leaves the
Android safe zone. The mark goes through resvg (`resvg-py==0.5.0`, a wheel for
macOS arm64 and Linux x86_64 and arm64 with the renderer inside, so no system
library), pinned exactly so the same mark gives the same bytes on every
machine. The maskable mark is 56% of the icon: a square that fits the circle
of 80% Android keeps.

Stops being right when a brand needs an icon that is not the mark scaled, such
as a simplified glyph at 16 px. Then `mark-small.svg` joins the files and the
16 and 32 px icons read it.

## Reports load fonts from a pinned CDN; the app serves its own

**A report is one HTML file that anfra serves, so its font comes from a pinned
jsdelivr fontsource URL with an integrity hash; the web app serves the same
files from its own image.** The app can ship font files, the report cannot
carry them without growing every report by the size of a font. The URL names
the exact fontsource version and the hash fails a changed file, so the CDN can
serve the font but cannot change it. `mb fmt` writes the `<link>` between the
`<!-- font -->` markers.

Stops being right when anfra can serve static files next to a report: the
report then links the app's own font and the CDN goes.

## What mb brand reads, writes and stores

**It follows no link, writes by rename, and stores the checked tree.** A link in
`brand/` would make `apply` write into whatever it names, so a link is refused
at read and at write, and every write goes to a new file renamed over the old
one (a hard link is replaced, not written through). Each step is relative to a
folder descriptor opened from the project root with no link followed, and a file
is read from its open descriptor, so a link put in place after a check is not
followed either, and a file over its limit is never read.

A stored SVG is the checked tree written out again, never the bytes that came
in. `mb brand` stores it that way; a file put in `brand/` by hand must already
equal it, `mb check` fails on one that does not (`brand.svg.not_clean`, "run mb
fmt"), and `mb fmt` rewrites it, the way it writes the palette block. So a
comment, a CDATA section or an XML declaration cannot reach the api, and a
processing instruction, the way a stylesheet is attached, is refused. The core's
own placeholder note is a `<desc>` and not a comment, so the defaults are in that
form too. The screenshot folder must sit inside the project. `preview` and the
icon generator run the checks first, since resvg loads any file an `<image>`
names. Stops being right if a project's `brand/` is ever made by something other
than a reviewed commit, such as an upload.

## How the api serves the brand

The api serves the brand at fixed public paths under `/brand/`: the 17 names
in `apps/api/src/brand/paths.ts` (`brand.json`, `palette.css`, `look.css`, the
icons, the logo and mark in SVG and PNG) and up to 16 font paths
`/brand/fonts/<name>` from the checked `font_files` list. All come from a map
of names built at start, never from a folder join. A name the map does
not hold answers 401 like any other path outside the public list, so a
crafted path cannot reach a file. Every brand file goes out with its type
fixed by name, `nosniff` and `default-src 'none'; sandbox`, so an SVG opened
on its own runs no script on the api's origin. A font carries a SHA-256 ETag
and `Cache-Control: no-cache`: its name comes from the project, not from its
content, so an immutable lifetime would pin a replaced file. It carries
`Access-Control-Allow-Origin: null`, because the report frame has an opaque
origin and loads fonts by CORS. `null` does not name only the report frame:
every sandboxed or `data:` document on any site has the origin `null`, so it
admits no less than `*` would. That costs nothing, because the fonts are
public and need no credential. An app of `apps/<name>.yml` and a frontend of
`access/apps.yml` draw the look on an origin of their own, so a request from
exactly a declared one is answered with that origin instead, with `Vary: Origin`. The pages draw the mark only
through `<img>`, and their policy allows images from `<origin>/brand/` alone.

The brand reaches the api image through a named Docker build context that
holds only the staged brand folder, with no links in it. A support link is a
plain `https:` address with a host and no user, or a plain `mailto:` address
with no `?`, `#` or `%`. `mb check`, `mb build` and the api at start refuse
anything else, `mb check` and `mb build` through one rule.

The MCP `serverInfo` carries the brand's title and icons. The icon addresses
are built from the fixed names and `PUBLIC_BASE_URL`, because the SDK (1.32.2)
does not check them. anfra 0.13.3 has no setting for a viewer's name or logo,
so its own screens stay unbranded.

Stops being right: when anfra gains a branding setting (check at each anfra
bump), or when a brand file needs a type the fixed map does not have.

## Smaller decisions

- **A setting is checked in `mb check`, not in the JSON Schema.** The schema
  says `brand:` holds strings and nothing else; the check says what each value
  must be and what would pass. Two validators of the same rule would drift, and
  only the check can return a suggestion.
- **`locale` is well formed, not looked up.** The api formats with `Intl`,
  which accepts any well formed tag, so the check holds to the BCP 47 shape and
  suggests `da-DK` for `da_DK`. A currency is looked up in ISO 4217, because a
  typo there changes every figure. Stops being right when a typo in a locale
  costs a project more than a table does.
- **`mb brand apply` is a patch.** It changes the keys the document names and
  keeps the rest, so an agent that sets only the name does not lose the logo. A
  key set to `null` returns to its default, and `mb brand reset` does the same
  from the command line. Stops being right if agents turn out to expect a
  document to describe the whole brand.
- **A change is checked as a whole, then written.** Each command builds the
  brand it wants, checks that, and writes nothing when anything is refused.
  `--dry-run` is the same run without the write. The `brand:` block is written
  by the command, so comments inside it are not kept.
- **An SVG may not hold text.** An SVG shown through `<img>` cannot load a web
  font, so a logo with `<text>` draws in whatever fallback face the reader's
  machine has. `mb check` refuses `<text>` (code `brand.logo.text`: "convert
  text to outlines"). Stops being right if the api inlines brand SVGs, which
  the serving rules forbid.
- **The default mark is the filled tile, the site's green.** Martin chose the
  Enum Studio line mark on 1 December 2026 over six sketches of a new mark;
  on 7 December he asked for the app to show the green filled logo the site's
  header has had since 2 December. The shape stays, the square register with
  two rules, now inside a rounded square (`packages/tokens/tile.svg`) filled
  with the palette's `accent` with the lines in its `accent-ink`, as the icons
  draw it. The tile brings its own ground, so it is one drawing in light and
  dark (the light palette's accent), as the favicon, the icons and the site
  draw it; only the name takes the mode's `ink`. Where the light accent is
  under 3:1 against the light surface, the tile is the light `ink` with the
  lines in the light `surface`. No second green is added. The
  name beside it is outlines of Inter SemiBold (SIL OFL), made once with
  fontTools and kept as paths, so it does not depend on an installed font, and
  stays in the `ink`. Stops being right when Metrics Book gets a mark of its
  own shape.
- **An accent is one colour per mode, and the dark one is derived.** A person
  picks one brand colour; the dark accent is that colour stepped up in OKLCH
  lightness (0.005 at a time, hue and chroma kept) until the palette core's dark
  rules pass, so the hue stays the brand's. The rules are the core's
  (`palettes.rules.check`), not a copy, and a refusal's suggestion is the same
  search in either direction. `accent-soft` is derived with it, as a mix over
  `surface` at the alpha that turns Harbor's accent into Harbor's accent-soft
  (a least-squares fit over the channels, per mode), so no share is a constant
  in the code. Stops being right when a brand needs two unrelated accents; then
  the person writes the palette file.
- **The placeholder follows the palette and is never stored.** Replacing
  Harbor's `accent` and `ink` in the core's placeholder files when the icons or
  the preview are made keeps the project free of a coloured copy that would go
  stale on the next palette change. An accent with less than 3:1 on the
  surface is replaced by the ink, so the core's own mark never fails the
  contrast check a project's mark has to pass. Stops being right when the core has a real
  logo with colours that are not Harbor's roles.
- **`reset accent` removes keys, not the file.** The file may hold a person's
  other changes, so only the roles the accent wrote go, and the file goes when
  nothing is left.
- **The contrast of a mark is the median of what it draws.** The file is drawn
  at 128 px and each opaque pixel (alpha 230 or more) is held against the
  palette's `surface` with the core's contrast; the median decides. A mark with
  a thin pale outline passes if its body does. Stops being right if a logo with
  two equal parts, one of which vanishes, gets through.
- **The preview is an SVG scene, rasterised by resvg.** The page and the
  screenshots come from the same scene, so there is no browser to install and
  no second layout. Text names the configured text, display, number and label
  families, including the legacy `font` setting. The HTML page and PNG resolve
  those names from installed fonts and may use a fallback; neither loads the
  project's font files or downloads pinned fonts. PNG text uses system fonts:
  with none installed, the screenshots show shapes without words. This preview
  shows the scene's font settings, not proof of the selected font's glyphs.

## The look is settings, fonts are named files, one mode is allowed

Spec: `docs/specs/2026-11-24-pages-blocks-actions.md`, "The look". The `brand:`
block gains `modes`, `default_mode`, `fonts`, `radius`, `shadow`, `density` and
`components`. The schema holds their shape and `mb check` holds each value to
its rule with a suggestion, as for the older keys (the line above that says the
schema allows strings only is now true of the flat keys). `mb brand apply`
merges a nested key by key and a `null` inside it returns that key to its
default. Defaults equal today's look and live in `brand.DEFAULTS` and
`brand.LOOK`.

- **A font file is known by its first bytes and named for what it holds.** The
  file is a font when it starts with `wOF2`, `wOFF`, `00 01 00 00` or `true`,
  or `OTTO`, and its extension agrees. Family, weight and style come from the
  name, `<family-slug>-<weight>[-italic].<ext>`, with weight 100 to 900,
  `regular` or `bold`. Reading the name table would need a parser per format,
  and WOFF2 compresses its tables with Brotli, which needs a decoder the core
  does not ship; the name costs a person one rename and needs no dependency. A
  family needs a `400` or `regular` upright file. Files are read the brand
  way: from `brand/fonts/` only, no link followed, size checked from the open
  descriptor, at most 2 MiB a file and 16 files, the count checked before any
  file is read. Stops being right when a licensed font cannot be renamed, or
  when the core ships a font parser for another reason.
- **Chart series stay `cat-1` to `cat-8` with `current`, `previous` and
  `plan`.** The palette gains `nav-highlight`, `badge` and `badge-ink` only. A
  later change that wants series for a page must use these; a second set would
  split what a chart colour means. `badge-ink` on `badge` and `ink` on
  `nav-highlight` meet text contrast 4.5, in each offered mode. A project
  palette that does not extend a core palette and lacks a new role is refused
  with the role named and a passing value found from its own `accent-soft`,
  `accent` and `accent-ink`.
- **One mode only is a palette of one mode.** With `modes: [light]` the palette
  resolves, is checked and is rendered for light alone (as `:root`), and a dark
  logo or mark is neither required nor contrast-checked; `[dark]` is the same
  the other way round. `default_mode` is refused unless both modes are offered.
  Three parts are drawn dark under `[light]` all the same, a rail set to `dark`, the
  sign-in brand panel (`components.sign_in` with a text or a photo) and a sidebar in the
  brand's colour: for them `palette.css` keeps the dark roles under `.dark`. For the first
  two those roles, with a dark logo or mark on the rail, are checked. The brand's sidebar
  falls back to the palette's own colours where they do not pass, unless the project sets it itself;
  the panel draws no logo, which sits only in the sign-in page's corner.
  Stops being right if a project needs to show a mode it did not offer, such as
  a dark export of a light-only product.
