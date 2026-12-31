# Palettes

A palette is every colour Metrics Book shows, by role, for light and dark
mode. The core ships five. Bottle is the default, and a project can pick
another or make its own in a few lines. One palette colours the whole product:
the web app (the metrics book, the semantic layer, the lineage graph, admin
settings) and every report. Nothing in either holds a colour of its own.

## Where the palette is used

One renderer turns the project's resolved palette into CSS custom properties,
one per role, prefixed `--mb-`. It has two outputs:

- **Reports.** Each report under `semantic/apps/` carries the properties in one
  marked block, which `mb fmt` writes (see "The block in a report"). A report
  is a single file that anfra serves, so the block has to live inside it.
- **The web app.** `mb build` writes the same properties to `palette.css` in the
  api image, and the api serves it to the SPA, which reads only `var(--mb-...)`.
  With both modes, light is on `:root`, dark on `.dark`, and dark again under
  `prefers-color-scheme: dark` until a person chooses. With one mode, that
  mode is on `:root` and nothing follows the system. With it come the colours of
  a sidebar in the brand's colour ("The sidebar in the brand's colour"). A dark rail under light
  only keeps its dark colours, and so does the sign-in page's brand panel: the
  palette's dark roles stay on `.dark`, which only the rail and the panel carry,
  and the palette rules check them as an offered mode's.
  The report block below is unchanged by it: reports offer the project's
  modes alone.
  The SPA arrives in Phase 8; it uses these roles and adds none without adding
  them here first. The lineage graph colours node kinds (source, staging,
  intermediate, mart, metric) with `cat-1` onwards, in that order, and edges
  with `chart-axis`.

Because both outputs come from one renderer, a project that changes its palette
changes the app and the reports together.

## Where it comes from

Nothing here is invented. Each decision is taken from a product that already
solved it, found on Mobbin on 2026-10-26:

- [Shopify Analytics](https://mobbin.com/screens/e78d70e8-0d91-445f-b0cc-0e4093b4f117)
  and [Square sales trends](https://mobbin.com/screens/58d188ea-93bc-4a43-b30f-7b8bb0355d29):
  one accent hue for the current period, the comparison period receding beside
  it, and neutral grey everywhere else. Harbor's blue `current` and grey
  `previous`.
- [Etsy shop stats](https://mobbin.com/screens/78b43364-a721-4dfe-a980-c96fa8a93c7a):
  near-black for this year and grey for last. Graphite.
- [Whop analytics](https://mobbin.com/screens/bb55ffb2-4fe1-4da8-a87e-85251e506943),
  [Mintlify analytics](https://mobbin.com/screens/03b084b9-d5ed-41be-a9ca-43445af854f2)
  and [Mixpanel boards](https://mobbin.com/screens/1a7d8d86-f0e8-456a-a60c-65c6eb13a252):
  a change as a small badge with an arrow and the signed value, green when it
  went the good way and red when it went the bad way. The `better` and `worse`
  roles.
- [Revolut Business analytics](https://mobbin.com/screens/54de3e8b-7efb-40a8-b743-9b385558fc6b)
  and [StackAI analytics](https://mobbin.com/screens/03fb91f0-89d0-45e6-ada1-34d533a3febf):
  dark mode on near-neutral surfaces, cards one step lighter than the page,
  hairline borders, and the accent stepped lighter rather than inverted.
  Harbor's dark column.
- [Stripe reporting](https://mobbin.com/screens/6e67d584-93ed-426b-908a-e467c2ab6a18):
  a second measure drawn as its own line in a second hue, never on a second
  axis.

The categorical order, the lightness bands and the separation thresholds are
the dataviz method's validated reference palette. The ui-ux-pro-max design
rules agree on the rest: a data-dense dashboard style, a blue primary with an
orange second colour, semantic tokens instead of raw hex in components, and
colour never carrying meaning alone.

## How a project changes its colours

`stack.yml` names the palette. With no `palette:` key the project uses Bottle.

```yaml
palette: fjord
```

To use its own colours, a project adds `palettes/<name>.yml` and names it.
The file extends a core palette and overrides only the roles it changes, so a
brand colour is three lines:

```yaml
# palettes/acme.yml
extends: bottle
light:
  accent: "#0b6e4f"
  current: "#0b6e4f"
dark:
  accent: "#3fb68b"
  current: "#3fb68b"
```

In a palette file the eight categorical colours are one list, `cat`, and the
seven sequential ones another, `seq`, so a file overrides a ramp whole and
never one slot of it; every other role is a key of its own. A project palette
may also set every role and extend nothing. A name resolves
to the project's `palettes/` folder first, then to the core's palettes.

Then `mb fmt` writes the palette into every report under `semantic/apps/`, and
`mb check` refuses a palette that fails the rules below. Each refusal names
the role, the mode and the number it missed, for example "light: worse is
4.21:1 on surface, below 4.5:1".

## A theme from brand colours

A brand usually has one colour, sometimes a second dark one. `mb brand theme`
makes every role a palette needs from them, in both modes, so an agent never
picks a page, text or dark-mode colour by hand. The method is Material Design
3's tonal palettes (material-color-utilities, scheme generation), placed in
OKLCH:

- Every role is a fixed tone, CIELAB L* from 0 to 100, of one of two
  palettes. The accent palette keeps the brand colour's hue and chroma. The
  neutral palette keeps a hue, the brand's or the `--neutral` colour's, and
  at most 0.02 OKLCH chroma, so the grounds and text greys only lean towards
  the brand. A saturated navy dark page cannot come out of it.
- Contrast follows tone, so one table gives every brand the same contrast.
  Light mode: page 98, cards 100, ink 10, secondary 32, muted 42, accent 40
  with white text. Dark mode: page 6, cards 10, ink 95, secondary 76, muted
  66, accent 80 with the page's colour as its text.
- The brand colour is the accent as it is where its text already reads on it
  at 4.5:1: white in light mode (and a tone of at least 10), the page in dark
  mode (and a tone of at most 88). Otherwise it moves to tone 40 or 80. A
  colour is moved to a tone by its OKLCH lightness at its own hue, and brought
  into sRGB by lowering chroma only, so the hue never shifts.
- The theme also sets the nav highlight, the current, previous and plan
  series and the sequential ramp. It checks the status trio (below) on the
  theme's own surface and reports its contrast, but writes none of the six
  roles: the resolver derives them when the palette is read. The breakdown colours stay the base palette's, already
  checked for colour-blind separation.

The result is written as `palettes/<project>.yml` extending the base palette,
then held to the rules below like any palette, and a failure is refused with
the nearest colour that passes. `mb help brand` is the same in the words an
agent reads.

## The roles

Every palette sets every role, in both modes. A value is `#rrggbb`, or
`#rrggbbaa` for the six roles that are a tint over what is behind them
(`border`, `input`, and the four `*-soft` roles may use either). A tint is
mixed over `surface` before its contrast is measured.

| Role | Used for |
|---|---|
| `page` | the page behind the cards |
| `surface` | cards, tables, chart areas |
| `surface-raised` | tooltips, menus |
| `sunken` | buttons, inputs, table headers |
| `ink` | text and figures |
| `ink-secondary` | secondary text |
| `ink-muted` | captions, axis labels, notes |
| `border` | card and table hairlines |
| `input` | input outlines |
| `accent` | buttons, focus rings, selected controls |
| `accent-ink` | text on `accent` |
| `accent-soft` | the lead tile's background |
| `nav-highlight` | the selected item in the rail; `ink` on it reaches 4.5:1 |
| `badge` | the count badge's ground |
| `badge-ink` | text on `badge`, 4.5:1 |
| `chart-text` | axis and legend text |
| `chart-grid` | gridlines |
| `chart-axis` | the baseline and axis line |
| `current` | the selected period, or the one series of a chart |
| `previous` | the same period a year earlier |
| `plan` | the plan or target line, drawn dotted |
| `cat-1` to `cat-8` | series of a breakdown, in this order and never cycled |
| `seq-1` to `seq-7` | a magnitude, from least to most (heatmaps, share bars) |
| `better`, `better-soft` | a change that went the good way: text, and its badge background |
| `worse`, `worse-soft` | a change that went the bad way |
| `warning`, `warning-soft` | a notice, such as figures that are not final yet |

Two more roles are optional, and only the app draws them:

| Role | Used for |
|---|---|
| `gradient-start`, `gradient-end` | the two ends of the brand gradient: the strip across the top (`components.strip`) and the glows of the sign-in page's brand panel. Each defaults to the mode's `accent`, so a palette that names neither draws a flat accent |

They are decoration and no rule measures them. Only the sign-in page's brand
panel sets text over them: its headline and line sit on the dark `surface`
under the glows, and that text is not measured over the glows. `mb brand
theme` derives neither and keeps the ones the project's palette names when it
writes the file again.
`palette.css` carries them; a report's palette block leaves them out, so adding
them changes no report.

Three roles are derived and no palette may name them:

| Role | Used for |
|---|---|
| `tone-bad`, `tone-watch`, `tone-fine` | the fill of a mark beside a value that is a state, where the project says so (`value_tones` in `semantic/metric_values.yml`) |

`better`, `warning` and `worse` share one lightness, so their text reads alike on
a card, and a reader who does not tell red from green sees one colour. The tones
take the hues of the palette's `worse` and `better` around one amber, each at a
lightness of its own (`status.tones`). Every pair keeps the distance the rules ask
of neighbouring categories, 15 in full sight and 8 under protan and deutan, and
each reads at 3:1 on `surface` in every palette the core ships; a brand's own
`surface` is not measured. A brand whose two hues cannot keep that distance
gets the core's red and green. The value's name always stands beside the mark.
`palette.css` and a `draw` script's frame carry them; a report's palette block
leaves them out.

### The sidebar in the brand's colour

By default the sidebar is a deep ground in the brand's own colour, with white pages
beside it (`components.rail.style: brand`, `brand.md`). Every colour on it is derived
from the mode's `accent` by one function, `metrics_book.palettes.brand_sidebar.derive`,
and no palette file holds one. Each is a fixed tone (CIELAB L*) at the accent's hue, so
one table gives every brand the same contrast. Orange, yellow and olive have a second
table, below.

| Role on the sidebar | Light mode | Dark mode |
|---|---|---|
| ground (`surface`) | tone 21.5 | tone 13 |
| glow, the lightest colour of the ground | tone 34 | tone 24 |
| what floats over it (`surface-raised`) | tone 28 | tone 20 |
| `ink`, `accent`, `badge` | white | white |
| `ink-secondary`, `ink-muted`, `input` | tones 93, 80, 68 | the same |
| a count on the current item | `ink-secondary` | the same |
| `accent-ink`, `badge-ink` | the ground | the ground |
| the current item, a field, a hairline | white at 14, 10 and 16 percent | the same |
| `better`, `warning`, `worse` | the status trio on the glow | the same |

- The ground keeps a share of the accent's chroma, up to a cap, so a loud red turns
  deep and never shouts. Bottle's is `#163a2c`. A grey brand gets a grey sidebar.
- Orange, yellow and olive have no good deep tone: it turns to a muddy brown. For an
  accent of hue 28 to 123 in OKLCH the ground is near black with a trace of the hue, tone 12 (8 in
  dark mode) under a glow of 22 (17), and the current item is filled with the brand's
  light colour, dark mode's `accent` or, where that is another brand's, the mode's own at
  tone 62 or more, with the ground as its text. The ground passes over
  within 10 degrees of either edge, so two close brands look alike, and the fill starts
  halfway. An accent close to grey keeps its grey sidebar, whatever its hue.
- The glow is a soft light in the top left and the bottom right corner. The app draws
  it, from one colour in `palette.css`. A bar over the page has none.
- The phone's and the tablet's top bar has the sidebar's colours in both modes, as the
  menu it opens does.
- Every pair of the sidebar's rules below holds on the ground and on the glow, for
  every accent, and the current item's text and icon on its fill. `apps/cli/tests/palettes/test_brand_sidebar.py` proves it over all hues,
  from black to white and from grey to full strength.
- In light mode the ground beside the white sheet takes a faint tint of the brand, tone
  95.5 (Bottle's is `#edf4f0`). The page's greys and status texts keep 4.5:1 on it: for
  a palette whose own greys would not, it is lighter, or left out. A dashboard and a page
  with no inset sit on `page`, as they always did.
- The core's own logo and mark are white on it. Your own logo is shown as it is, and
  checked (`brand.md`).
- Only the app draws it. A report, a print, an export and the sign-in page's panel keep
  their colours.

### The sidebar's own colours

A mode may also hold `sidebar`, the colours the sidebar draws with in that mode.
Then nothing is derived for it, and it has no glow. A dark one makes the rail a dark one
and a light one a light one, unless `components.rail.style` says otherwise.
Without it the sidebar takes the brand's colour, its mode's roles under
`components.rail.style: light`, or, under `dark`, the dark mode's in both modes: a change
to dark mode's cards then changes light mode's sidebar too. With it, neither mode borrows
from the other.

```yaml
dark:
  surface: "#1b2022"
  sidebar:
    surface: "#13232a"
    surface-raised: "#1f3139"
    sunken: "#1f3139"
    ink: "#f0eeea"
    ink-secondary: "#b9b7b2"
    ink-muted: "#9a9893"
    border: "#ffffff12"
    input: "#5f7a84"
    accent: "#7ec5c5"
    accent-ink: "#012533"
    accent-soft: "#1b2f2f"
    nav-highlight: "#1b2f2f"
    badge: "#ffae93"
    badge-ink: "#012533"
    selected: "#253a43"
    selected-ink: "#f0eeea"
```

- It is set in both modes or in neither, and names every role above but
  `selected` and `selected-ink`, which come together: the current item's ground
  and its text. Left out, `components.nav_item.style` draws the current item.
- In light mode the phone's top bar is drawn with the sidebar. In dark mode the
  bar belongs to the page.
- The sign-in page's brand panel is dark in both modes. It takes light mode's
  sidebar when that is a dark one, and dark mode's roles otherwise.
- The rules hold `ink`, `ink-secondary`, `ink-muted` and `accent` to 4.5:1 on the
  sidebar's `surface`, `accent-ink` on `accent`, `badge-ink` on `badge`, `ink` on
  `nav-highlight` and `selected-ink` on `selected` to 4.5:1, and `input` on
  `surface` and `accent` on `selected` to 3:1.
- A dark `sidebar` in light mode does not go with `components.rail.style: light`. The
  other roles on the sidebar follow the rail, so under a light one they are dark
  on dark. `mb check` and `mb brand check` warn with `palette.sidebar.rail`.
- Only the app draws it: a report's palette block leaves it out, and `mb brand
  theme` keeps it when it writes the file again.

`better` and `worse` always come with an arrow and a sign, never colour alone.
A metric whose direction is `neutral` (docs/design/ecommerce_template.md) gets
neither colour.

## The rules `mb check` applies

Contrast is the WCAG ratio. Separation is OKLab distance times 100, with
colour-blind vision simulated by Machado, Oliveira and Fernandes (2009) at
severity 1.0. These are the checks of the dataviz method the palettes were
built with; the Python implementation must give the same numbers on the Harbor
values below as that method's reference validator.

| Check | Rule, in each mode |
|---|---|
| Text | `ink`, `ink-secondary`, `ink-muted` at least 4.5:1 on `surface` and on `page`; `chart-text` 4.5:1 on `surface`; `accent-ink` 4.5:1 on `accent` |
| Change text | `better`, `worse`, `warning` at least 4.5:1 on `surface` and on their own `*-soft` |
| Marks | `current`, `previous`, `plan` at least 3:1 on `surface` |
| Categorical | `cat-1` to `cat-8`: OKLCH L within 0.43 to 0.77 (light) or 0.48 to 0.67 (dark); chroma at least 0.10; neighbouring slots at least 8 apart under protanopia and deuteranopia, and at least 15 apart in normal vision |
| Sequential | `seq-1` to `seq-7` strictly ordered in OKLCH lightness, light to dark in light mode and dark to light in dark mode |
| Inputs | `input` at least 3:1 on `surface` |
| Body text (warning) | `ink` at least 7:1 on `surface` |
| Dark grounds | in dark mode, `page`, `surface` and `surface-raised` each strictly lighter in OKLCH lightness than the one before |

The inputs, body text and dark grounds rules come from the design kit
(`docs/specs/2026-12-07-design-kit.md`, Compatibility). From project format
2 the inputs and dark grounds rules refuse like the others. Body text at 7:1
is an aim, so `mb check` and `mb brand theme` report it with
`severity: warning` and still pass. `mb upgrade` to format 2 moves a project
palette's `input` to the colour the refusal suggests and lists a dark
ordering for the agent to fix.

Categorical slots may sit below 3:1 on the surface: every chart that uses
them carries a legend, and a table or tooltip gives each value.

## The status trio

`better`, `warning` and `worse`, with their `-soft` grounds, are one family,
derived by one function, `metrics_book.palettes.status.trio`. It is derived on
the resolved palette's own surface: a core palette, a project palette that
extends one and sets its own surface, and `mb brand theme` all get a trio that
reads on their own surface. The core palette files do not carry the six roles.
The resolver fills any of them the chain does not set, after the chain is
merged, so a palette that sets one keeps its own value. No core status colour
is picked by hand: `apps/cli/tests/palettes/test_palette_rules.py` compares each
resolved core palette with the function, so a hand edit fails. When a status
text fails a rule, the suggestion is the trio's colour on that surface, so the
fix keeps the family.

Upgrade note: the status colours changed in every core palette and in every
palette that extends one. After upgrading, run `mb fmt` to refresh each
report's palette block (`palette.report.stale` names the reports that need
it).

- The anchor is the shared amber, `--load-warning` in `packages/tokens`:
  `#905f00` in light and `#f2be55` in dark.
- Light texts take the anchor's OKLCH lightness. Dark texts take L 0.78, not
  the amber's 0.83: at 0.83 the red holds so little chroma that it reads as
  salmon, and at 0.78 it reads as red while the amber stays close to the
  tokens' `#f2be55`. All three share one chroma, the most that all three hues
  hold in sRGB, up to the anchor's. Only the hue changes: green at 150
  degrees, the anchor's own amber (74 in light, 82 in dark) and red at 27.
  150 is a leaf green, clear of teal and of yellow-green. 27 is a red that
  reads as a loss, clear of the amber and of pink.
- The grounds do the same at the anchor ground's lightness and chroma
  (`#fcf0e0` and `#3a2c18`).
- Every text reads at 4.5:1 on its ground and on the surface. A ground that
  falls short moves towards the surface. Texts that fall short on a brand's
  surface move away from it together, so they stay one family.

In light mode every hue holds the amber's chroma, so the amber stays exactly
`#905f00`. In dark mode the three texts share chroma 0.128 at L 0.78, so the
amber is `#e0af4c` beside the tokens' `#f2be55`. On Bottle's dark surface the
texts read at 8.8:1 (`better`), 8.3:1 (`warning`) and 8.0:1 (`worse`). The test
bounds each trio's lightness and chroma spread at 0.02, texts and grounds, in
both modes.

| Role | Light | Dark |
|---|---|---|
| `better` | `#327c47` | `#77ce8b` |
| `better-soft` | `#e9f6eb` | `#203424` |
| `warning` | `#905f00` | `#e0af4c` |
| `warning-soft` | `#faf0e4` | `#382d17` |
| `worse` | `#a14e46` | `#ff968a` |
| `worse-soft` | `#ffedeb` | `#402724` |

`packages/tokens/tokens.css` is a look shared with another product, so it is
not edited here, and Bottle's tie to it is narrower. Bottle's grounds, lines,
text and accent still match the tokens role by role, and the trio's anchor is
the tokens' `--load-warning` in both modes. Bottle's `worse` no longer matches
`--out` (`#9a2f22` and `#d98a80`), and its dark `warning` is
`--load-warning` at lower chroma.

## Iris

A cool page ground separates the white surfaces in light mode. Deep navy
takes over in dark mode. Iris marks the current period and active controls.
Comparison marks use grey. Status colours carry the meaning of a change,
and categorical charts use Harbor's validated sequence.

| Role | Light | Dark |
|---|---|---|
| `page` | `#f8f9fa` | `#111416` |
| `surface` | `#ffffff` | `#191c2e` |
| `surface-raised` | `#fdfdff` | `#21253a` |
| `sunken` | `#edf0f8` | `#23273c` |
| `ink` | `#1a2035` | `#eef0fc` |
| `ink-secondary` | `#424960` | `#c5cae0` |
| `ink-muted` | `#596179` | `#a1aac6` |
| `border` | `#dce0ed` | `#323750` |
| `input` | `#797f96` | `#7983a4` |
| `accent` | `#5445bc` | `#b4a9ff` |
| `accent-ink` | `#ffffff` | `#111322` |
| `accent-soft` | `#e9e6fb` | `#30284e` |
| `nav-highlight` | `#e9e6fb` | `#30284e` |
| `badge` | `#5445bc` | `#b4a9ff` |
| `badge-ink` | `#ffffff` | `#111322` |
| `chart-text` | `#596179` | `#a1aac6` |
| `chart-grid` | `#dce0ed` | `#323750` |
| `chart-axis` | `#c4cadc` | `#4b5473` |
| `current` | `#5445bc` | `#b4a9ff` |
| `previous` | `#797f96` | `#7983a4` |
| `plan` | `#424960` | `#c5cae0` |
| `worse` | `#a14e46` | `#ff968a` |
| `better` | `#327c47` | `#77ce8b` |
| `warning` | `#905f00` | `#e0af4c` |
| `seq-1` to `seq-7` | `#e9e6fb` `#cbc3f5` `#b0a3eb` `#8979dc` `#6959cc` `#5445bc` `#3b2f8e` | `#30284e` `#463778` `#6150a9` `#806dd1` `#a08ced` `#b4a9ff` `#d6ccff` |

## Bottle (the default)

Martin picked Bottle from side-by-side renders of the flash and profit reports
on 2026-10-30. It uses neutral grounds and ink, with bottle green
for the current period, grey for the comparison and eight hues for breakdowns.

| Role | Light | Dark |
|---|---|---|
| `page` | `#f8f9fa` | `#111416` |
| `surface` | `#ffffff` | `#191e22` |
| `surface-raised` | `#ffffff` | `#21272b` |
| `sunken` | `#f1f3f4` | `#21272b` |
| `ink` | `#171b1e` | `#edf0f2` |
| `ink-secondary` | `#444d54` | `#b0bac1` |
| `ink-muted` | `#59636b` | `#99a4ac` |
| `border` | `#e4e7e9` | `#2d353b` |
| `input` | `#7d858a` | `#737e86` |
| `accent` | `#1f4a3a` | `#8fc1a6` |
| `accent-ink` | `#ffffff` | `#111416` |
| `accent-soft` | `#e5efe9` | `#21332b` |
| `nav-highlight` | `#e5efe9` | `#21332b` |
| `badge` | `#1f4a3a` | `#8fc1a6` |
| `badge-ink` | `#ffffff` | `#111416` |
| `chart-text` | `#59636b` | `#99a4ac` |
| `chart-grid` | `#e4e7e9` | `#2d353b` |
| `chart-axis` | `#cdd3d7` | `#3d484f` |
| `current` | `#2f6e55` | `#8fc1a6` |
| `previous` | `#94958f` | `#737e86` |
| `plan` | `#444d54` | `#b0bac1` |
| `cat-1` to `cat-8` | `#1d865a` `#d2983f` `#3d73b6` `#cc7044` `#7955a0` `#83963a` `#c66b89` `#4f509c` | `#339c6d` `#b57e26` `#4c88d3` `#cc7044` `#926abe` `#83963a` `#ca6e8c` `#6769bf` |
| `seq-1` to `seq-7` | `#cfeddc` `#a3d9bb` `#6fbe95` `#3f9a6f` `#277a55` `#1b5a3e` `#133f2b` | `#133f2b` `#1b5a3e` `#277a55` `#3f9a6f` `#6fbe95` `#a3d9bb` `#cfeddc` |
| `better` | `#327c47` | `#77ce8b` |
| `better-soft` | `#e9f6eb` | `#203424` |
| `worse` | `#a14e46` | `#ff968a` |
| `worse-soft` | `#ffedeb` | `#402724` |
| `warning` | `#905f00` | `#e0af4c` |
| `warning-soft` | `#faf0e4` | `#382d17` |

Supporting roles use the tokens' surface, lines, control edge and secondary ink.
The status colours are the status trio above, as in every core palette.
Dark sequential colours reverse the light ramp.
Dark `previous` uses the tokens' control grey.
Two supplied values needed the smallest passing 0.005 OKLCH lightness steps:
light `previous` moves from `#c4c5bf` (1.73:1 on white) to `#94958f` (3.01:1),
and dark `cat-2` from `#bd8630` (6.8 under protanopia) to `#b57e26` (8.2).
Every rule passes in both modes without changing a threshold.

## Harbor

Blue for the current period, grey for a year earlier, and the dataviz
method's validated eight-hue order for breakdowns.

| Role | Light | Dark |
|---|---|---|
| `page` | `#f4f5f7` | `#0e1013` |
| `surface` | `#ffffff` | `#171a1f` |
| `surface-raised` | `#ffffff` | `#1d2127` |
| `sunken` | `#eef0f3` | `#22262d` |
| `ink` | `#15171a` | `#eef0f3` |
| `ink-secondary` | `#3f444c` | `#c8cdd4` |
| `ink-muted` | `#5f6670` | `#9aa1ab` |
| `border` | `#15171a1a` | `#ffffff17` |
| `input` | `#949595` | `#63676b` |
| `accent` | `#256abf` | `#3987e5` |
| `accent-ink` | `#ffffff` | `#0e1013` |
| `accent-soft` | `#eaf2fc` | `#16263b` |
| `nav-highlight` | `#eaf2fc` | `#16263b` |
| `badge` | `#256abf` | `#3987e5` |
| `badge-ink` | `#ffffff` | `#0e1013` |
| `chart-text` | `#5f6670` | `#9aa1ab` |
| `chart-grid` | `#e6e8ec` | `#272b32` |
| `chart-axis` | `#c9cdd3` | `#3a3f47` |
| `current` | `#2a78d6` | `#3987e5` |
| `previous` | `#8a919b` | `#6b717b` |
| `plan` | `#3f444c` | `#c8cdd4` |
| `cat-1` to `cat-8` | `#2a78d6` `#eb6834` `#1baf7a` `#eda100` `#e87ba4` `#008300` `#6250d6` `#e34948` | `#3987e5` `#d95926` `#199e70` `#c98500` `#d55181` `#008300` `#9085e9` `#e66767` |
| `seq-1` to `seq-7` | `#cde2fb` `#9ec5f4` `#6da7ec` `#3987e5` `#256abf` `#184f95` `#0d366b` | `#16263b` `#184f95` `#256abf` `#3987e5` `#6da7ec` `#9ec5f4` `#cde2fb` |
| `better` | `#327c47` | `#77ce8b` |
| `better-soft` | `#e9f6eb` | `#203424` |
| `worse` | `#a14e46` | `#ff968a` |
| `worse-soft` | `#ffedeb` | `#402724` |
| `warning` | `#905f00` | `#e0af4c` |
| `warning-soft` | `#faf0e4` | `#382d17` |

## Fjord and Graphite

Fjord is Harbor with teal in place of blue. It differs only in these roles:

| Role | Light | Dark |
|---|---|---|
| `page` | `#f3f5f4` | `#0d1110` |
| `surface-raised` | `#ffffff` | `#1c2221` |
| `surface` | `#ffffff` | `#161b1a` |
| `sunken` | `#ecf0ef` | `#212827` |
| `input` | `#949595` | `#626867` |
| `ink` | `#121615` | `#edf1f0` |
| `ink-secondary` | `#3c4644` | `#c5cfcc` |
| `ink-muted`, `chart-text` | `#5a6461` | `#97a3a0` |
| `accent` | `#007a70` | `#14a89c` |
| `accent-ink` | `#ffffff` | `#0d1110` |
| `accent-soft` | `#e5f3f1` | `#10302c` |
| `nav-highlight` | `#e5f3f1` | `#10302c` |
| `badge` | `#007a70` | `#14a89c` |
| `badge-ink` | `#ffffff` | `#0d1110` |
| `chart-grid` | `#e5e9e8` | `#252c2b` |
| `chart-axis` | `#c6cecc` | `#38403e` |
| `current` | `#008a7e` | `#14a89c` |
| `previous` | `#879290` | `#68736f` |
| `plan` | `#3c4644` | `#c5cfcc` |
| `cat-1` to `cat-8` | `#008a7e` `#eb6834` `#2a78d6` `#eda100` `#e87ba4` `#008300` `#6250d6` `#e34948` | `#14a89c` `#d95926` `#3987e5` `#c98500` `#d55181` `#008300` `#9085e9` `#e66767` |
| `seq-1` to `seq-7` | `#cae7e2` `#96cfc6` `#5bb6ab` `#009e90` `#007f73` `#006157` `#00443d` | `#10302c` `#006157` `#007f73` `#009e90` `#5bb6ab` `#96cfc6` `#cae7e2` |

Graphite is Harbor with near-black for the current period and grey surfaces,
in the editorial look of print. It differs only in these roles:

| Role | Light | Dark |
|---|---|---|
| `page` | `#f4f4f3` | `#0f0f0f` |
| `surface` | `#ffffff` | `#191919` |
| `surface-raised` | `#ffffff` | `#202020` |
| `sunken` | `#efefee` | `#252525` |
| `input` | `#949595` | `#666666` |
| `ink` | `#141414` | `#f0f0ef` |
| `ink-secondary` | `#404040` | `#cfcfcd` |
| `ink-muted`, `chart-text` | `#616161` | `#a3a3a0` |
| `accent` | `#141414` | `#f0f0ef` |
| `accent-ink` | `#ffffff` | `#141414` |
| `accent-soft` | `#ececea` | `#2a2a2a` |
| `nav-highlight` | `#ececea` | `#2a2a2a` |
| `badge` | `#141414` | `#f0f0ef` |
| `badge-ink` | `#ffffff` | `#141414` |
| `chart-grid` | `#e8e8e6` | `#2a2a2a` |
| `chart-axis` | `#cacac7` | `#3d3d3d` |
| `current` | `#2b2b2b` | `#e8e8e6` |
| `previous` | `#8f8f8c` | `#6e6e6b` |
| `plan` | `#2a78d6` | `#3987e5` |
| `seq-1` to `seq-7` | `#dfdfdf` `#c1c1c1` `#a3a3a3` `#878787` `#6b6b6b` `#505050` `#373737` | `#2a2a2a` `#505050` `#6b6b6b` `#878787` `#a3a3a3` `#c1c1c1` `#dfdfdf` |

Both ramps keep Harbor's lightness steps (OKLCH L) and change only the hue,
teal for Fjord and none for Graphite; dark mode lists the same steps from the
dark end, with `accent-soft` as the first. All three palettes pass every rule
as written above. One value moved: `input` was a translucent line
(`#15171a33` light, `#ffffff29` dark) at about 1.5:1 to 1.65:1 on the
surface, below the kit's 3:1. It is now the nearest grey at each palette's
own hue that reaches 3:1, the colour `mb check` suggests: `#949595` in light
mode for all three (3.00:1), and in dark mode `#63676b` for Harbor (3.05:1),
`#626867` for Fjord (3.06:1) and `#666666` for Graphite (3.06:1). Where a
value later fails a rule, the implementer moves it the smallest step that
passes and records the change here.

## The block in a report

Each report's `<style>` holds exactly one block, written by `mb fmt` and never
by hand. It sets one custom property per role, prefixed `--mb-`, in the order
of the roles table, for light on `:root` and for dark on `.dark` (the reports
put `.dark` on `<html>` when the reader's system is dark):

```css
      /* palette harbor: written by mb fmt from the project's palette; change the palette, not this block */
      :root {
        --mb-page: #f4f5f7;
        --mb-surface: #ffffff;
        ...
      }
      .dark {
        --mb-page: #0e1013;
        ...
      }
      /* palette end */
```

The `...` stands for the rest of the roles, one line each, in table order:
`cat-1` to `cat-8` and `seq-1` to `seq-7` each get their own line.

Three uses the roles table leaves open, settled by the first restyle:

- Chart tooltips are drawn on `surface-raised`, with `ink` text and a
  `border` hairline.
- A share bar in a table is `seq-4` on a `sunken` track. Colouring each bar by
  its value would make small shares disappear.
- Line markers are solid circles in the line's own colour. ECharts' default
  hollow marker shows a white centre in dark mode.

Everything else in a report reaches a colour only through `var(--mb-...)` in
CSS, or by reading the property in script for the charts. No other colour
literal (`#...`, `rgb(...)`, `hsl(...)`, `oklch(...)`, or a named colour other
than `transparent` and `currentColor`) appears in a report. `mb check` refuses
a report that has one, or whose block differs from what `mb fmt` would write.

Report fixtures carry the default palette's block. The template lock hashes a
report with its palette block taken out, so a project that changes its palette
still passes `mb templates install --check`.
