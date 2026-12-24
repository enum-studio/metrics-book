# Design kit, 7 December 2026

Status: draft, reviewed four times and revised. No code yet. Builds on
enum-studio/metrics-book#120 (`mb brand theme`, the split sign-in page,
`mb help brand` and `mb help preview`) and enum-studio/metrics-book#121 (the
agent card in the sign-in picture), both merged.

Give the agent that sets up and changes a project what Material Design and
Apple's design kits give a builder: named tokens, a small set of components,
rules for putting them together, and a way to prove the result. Scale it
down to what a project's agent builds: a brand change, a page, a report and
a custom block. An agent that follows the kit makes screens that look like
Metrics Book in the project's brand. A check tells it when it did not.

## What Martin asked for

Agents that set up and change a project should have guidance like a design
system SDK, so what they make looks good and consistent. Inspired by Material
and Apple's kits, but far smaller.

## What success means

- An agent building a report or a custom block writes class names and token
  names, never a colour, a size, a radius or a font.
- An agent proves its work three ways before it calls the work done: files
  (`mb check`, no Docker), a render (`mb kit preview`, on the local stack)
  and its own eyes (PNGs it reads).
- Every proof that fails says what to write instead: a refusal with a stable
  `code`, the `field`, the measured value, the rule and a `suggestion`.
- The kit is one source. The SPA's built-in blocks, the reports and the custom
  blocks draw the same components from the same stylesheet, so they cannot
  drift apart.
- An agent learns all of it from `mb help kit`, `mb help components` and one
  bundled skill, at the core version the project pins.

## What exists

The look is already mostly declared. What is missing is a vocabulary for the
places an agent writes free-hand, and proof that covers them.

| Piece | What it gives | Where |
|---|---|---|
| `@enum-studio/tokens` | Six type sizes, the 4 px space scale, two sets of radii (square and round), shadows, shell widths, Inter and IBM Plex Mono, the core's own colours | `packages/tokens` |
| Palettes | 42 colour roles in light and dark, five core palettes, a project's own, the contrast and colour-blind rules | `docs/design/palettes.md`, `apps/cli/src/metrics_book/palettes/rules.py` |
| `mb brand theme` | Every role from one or two brand colours, by Material 3 tonal palettes placed in OKLCH | `docs/design/palettes.md` |
| The look | Fonts, radii, card shadow, density and named variants, as settings; `mb build` writes `look.css` with unprefixed names (`--font-text`, `--radius-control`, `--density-gap`) that the SPA reads. Its defaults (`LOOK` in `brand/__init__.py`) are the square radii, while the SPA draws the round ones | `docs/design/brand.md`, `apps/cli/src/metrics_book/brand/look_css.py` |
| `mb brand show` | The resolved brand and look settings, each with its source | `apps/cli/src/metrics_book/commands/brand.py` |
| Pages and blocks | The built-in blocks a page is made of, declared in YAML; `mb blocks list` | `docs/specs/2026-11-24-pages-blocks-actions.md` |
| The SPA's guard | `look_tokens.test.ts` refuses colour, radius, shadow and font literals in `apps/web` | `apps/web/src/look_tokens.test.ts` |
| The report guard | `mb check` refuses a colour literal in a report (`palette.report.colour`) | `docs/design/palettes.md`, "The block in a report" |
| The site's style | One white page, one grey panel colour, glow panels for a lead picture, sheets | `apps/site/src/styles/site.css`, `apps/site/AGENTS.md` |
| Previews | `mb brand preview --png`, a resvg drawing. `mb page preview` and `mb reports preview` download what a stack's renderer stored after its build chain, at 1280 by 800, from a deployment or with `--url` from the dev stack | `apps/cli/src/metrics_book/brand/preview.py`, `docs/decisions/pages.md` |

Five gaps follow from that table.

1. **Three names for one look.** `tokens.css` names colours `--bg`, `--ink-2`,
   `--line`, `--raised`. The palette names them `--mb-page`,
   `--mb-ink-secondary`, `--mb-border`, `--mb-sunken`. `look.css` names its
   values without a prefix. Worse, `--raised` in the tokens is the grey
   `#f1f3f4`, which the palette calls `sunken`, while the palette's
   `surface-raised` is white. An agent reading all three guesses wrong.
2. **Reports have colours but no scale.** A report gets the palette block and
   the font block (`--mb-font`), and nothing for type size, space, radius,
   density or shadow. So every report picks its own, and nothing refuses
   `font-size: 14px`. A project's `radius` and `density` settings never reach
   a report.
3. **Custom blocks have almost nothing.** The report host passes a custom
   block's frame 10 colour tokens through `Anfra.theme`, as `--anfra-*`
   properties (`apps/web/src/reports/host.ts`); anfra keeps a fixed set of
   names there and no more (`docs/decisions/reports.md`). No chart role, no
   `better` or `worse`, no font, no scale. A custom block cannot follow the
   brand today.
4. **No proof of a local edit at the widths that matter.** An agent can render
   its edit on the dev stack (`mb dev run chain --wait`, then `mb page preview
   --url <dev url>`), but only at 1280 by 800, in one image per mode, and with
   no measurement. Phones and tablets are checked only by hand, as
   `mb help preview` describes.
5. **The brand preview drifts.** `mb brand preview` draws its sign-in card by
   hand in resvg. Since #120 and #121 the real sign-in page is split: the mark
   and name top left, a frameless form with pill buttons, and from 1024 pixels
   a picture on `accent-soft` of a trend rising past last year's, with an
   agent card answering a question about it. The preview still draws a framed
   card with the logo, a heading and a control-radius "Continue" button. Any
   component drawn twice will drift again.

## How Material and Apple's kits are built, and what we take

Material 3 splits a kit into foundations (colour roles, a type scale, a shape
scale, elevation, motion), around 30 components with states, and layouts by
window size class. Apple's Human Interface Guidelines split it into
foundations, patterns and components. Apple ships design resources that use
the same names as the code. Both give each colour a role, never a hue. Both
document each component with when to use it and when not to.

We take the shape and leave the size:

| | Material 3 | Metrics Book kit |
|---|---|---|
| Colour | roles from tonal palettes | 42 roles from tonal palettes (`mb brand theme`), already built |
| Type | 15 styles | 6 sizes and one display size |
| Shape | a 7-step corner scale (10 in M3 Expressive) | 4 radii a project sets, the pane, the pill and the circle |
| Elevation | 6 levels | 2 shadows |
| Components | about 30 | 12 |
| Layouts | 5 window size classes | 5 page layouts, checked at 4 widths |
| Proof | design review | `mb check`, `mb kit preview`, PNGs |

What we take on purpose: roles, not hues; one name for one thing in design
and code; each component documented with its use, its variants and what not
to do. What we leave out: a design-tool library and per-page theming. Agents
read files, not a design tool.

## What we take from Material and Apple

Material and Apple's guidelines are the work of large design teams over many
years. Where they agree, or where one settles something we have not, we take
the rule rather than invent our own. Each rule below lands somewhere: a token
(K1), a component's behaviour (K3), a layout (K4), a check (K6), the guidance
in `mb help components` and the skill (K9), or, for the core's own screens,
`docs/design/kit.md`. A rule that lands nowhere is not taken.

Sources, read on 7 December 2026: Apple's Human Interface Guidelines (pages
named below, under `developer.apple.com/design/human-interface-guidelines/`);
Material 3's token values in material-web (`tokens/versions/v0_192`,
Apache-2.0), because the m3.material.io pages do not render without a
browser; and Android's developer guides for Material's layout and
accessibility rules. `docs/design/kit.md` keeps the full list with links.

### Type

| Rule | From | Lands in |
|---|---|---|
| Each size has its own line height: a title sits tighter, small text looser | Material's type scale (body 14/20, 12/16; label 11/16); Apple's text styles (body 17/22, footnote 13/18, caption 12/16) | K1: `--mb-leading-*`, one per size: title 36, heading 28, body 22, ui 18, meta 16, label 16, display 1.1 |
| Small text is never set in thin weights | Apple, typography | K1: the kit's weights, 400, 500 and 600 (a project's reports and blocks; the app also uses 550, 650 and 700); K6: `kit.literal.weight` |
| Small text gets more tracking, large text less | Material's scale (+0.5 px on its 11 and 12 px labels, +0.4 px on its 12 px body); Apple's tracking table | Inter's optical-size axis already does this, so the kit sets no tracking while the face is Inter; only a label in capitals takes `--mb-label-tracking`. A project face without an optical-size axis gets `--mb-label-tracking` on `meta` and `label` sizes too |
| Nothing smaller than 11; body text no smaller than 12 | Apple (11 pt minimum); Android (12 sp body minimum) | K1 already: `label` 11 is for labels only. K6: `kit.render.min_size` |
| Text can grow to 200% and the layout still works, wrapping or stacking rather than clipping | Apple, accessibility and layout; WCAG 1.4.4 | K6: `kit.render.zoom` |
| Large text needs 3:1, everything else 4.5:1 | WCAG, whose large text is 18 pt or 14 pt bold (24 px, 18.67 px bold); Apple and Android apply the same split at their own sizes | K6: the threshold `kit.render.contrast` uses, in WCAG's figures |

### Colour, surfaces and states

| Rule | From | Lands in |
|---|---|---|
| A control's edge reaches 3:1 against its ground, as text does 4.5:1 | Material's `outline` role; Android, non-text contrast | A new palette rule, a warning until the next major (Compatibility): `input` at least 3:1 on `surface`. Harbor, Fjord and Graphite tint their `input` and measure 1.53 to 1.65:1 today; Bottle and Iris pass. Step 3 moves those three to the nearest passing value |
| Primary text aims higher than the minimum, 7:1 | Apple, dark mode | A new palette rule, a warning for good, since Apple frames 7:1 as an aim: `ink` at least 7:1 on `surface`. Every core palette passes (14.7 to 18.4) |
| In dark mode a raised thing is lighter, not shadowed: shadows vanish on dark grounds | Material's surface containers (tone 4 to 22 in dark); Apple, dark mode | A new palette rule, a warning until the next major: in dark mode `page`, `surface` and `surface-raised` grow strictly lighter, as every core palette already does. K3: in dark mode a menu, and a tooltip of the `raised` style, sit on `surface-raised` with a hairline border and no shadow |
| Hover, pressed and dragged are a layer of the content's colour over the ground, at fixed strengths | Material's state layers: 8%, 10% and 16% (material-web's latest tokens) | K1: `--mb-state-hover`, `-pressed`, `-dragged`. K3: each component mixes its own content role over its own ground, so every brand gets states that read, with no state colour to pick |
| Disabled is the content at 38% and its container at 10%; disabled text is exempt from contrast | Material's buttons; WCAG | K1: `--mb-state-disabled`, `-disabled-container`. K6: the contrast check skips disabled controls |
| Focus is a visible ring on keyboard focus only, never removed | Material's focus ring, on `:focus-visible` (3 px there) | K1: `--mb-focus-width` 2 px, the app's ring today, and `--mb-focus-offset` 2 px, in `accent`. K6: `kit.literal.focus` |
| A tooltip can be the inverse of the page | Material's plain tooltip on `inverse-surface` | K8's `components.tooltip.style: inverse`, an option beside today's `raised` |
| Offer a higher-contrast variant | Apple, colour and dark mode | K3: under `prefers-contrast: more`, `kit.css` draws `ink-muted` as `ink-secondary` and `border` as `input` |
| Colour marks status or the primary action, and never carries meaning alone | Apple, colour and accessibility | Already in the roles: `better` and `worse` come with an arrow and a sign |
| Glass is for controls that float over content, never for content; the regular, frosted variant wherever there is text; colour on the primary action's background only | Apple, Materials and Liquid Glass colour | K10: the look setting `material: glass`, on the floating layer only |

### Layout and interaction

| Rule | From | Lands in |
|---|---|---|
| Lay out by the window's width, never by the device | Apple, layout; Material's window size classes (600, 840, 1200 and 1600 dp) | K4. Our four checked widths fall one in each of Material's compact (375), medium (768), large (1280) and extra-large (1920) classes; the 1024 switch sits inside expanded |
| The most important content sits top left | Apple, layout | K4: a dashboard opens with its KPI row; a report opens with its answer |
| A list and its detail: one pane when narrow, side by side when wide; supporting content takes about 30% beside the main 70% | Material's canonical layouts, list-detail and supporting pane | The core's screens, recorded in `docs/design/kit.md` (K4): an entity table opens the entity page; the metric sheet and the assistant sit beside the page at about 30% when the window is wide enough, and cover it when it is not |
| Equal items flow in a grid of a minimum width | Material's feed layout (180 dp in its sample) | The core's screens, recorded in `docs/design/kit.md` (K4): area and metric cards flow in an auto-filling grid with a minimum card width, never a fixed column count |
| A target is at least 44 by 44 | Apple (44 pt); Material and Android ask 48 dp | K6: `kit.render.tap` at 44 px, the tokens' `--tap` and WCAG's AAA figure. We keep 44 rather than 48, so a dense table row still fits a phone |
| One or two prominent buttons per view; the preferred one marked by style, not size; never the destructive one | Apple, buttons | K3: one `primary`; a destructive action is a plain button with a word, in `worse` text, and asks before it acts |
| A custom control has a pressed state | Apple, buttons | K3: every kit control has hover, pressed, focus and disabled |
| Motion has a purpose, can be skipped, and becomes a fade or nothing under reduced motion | Apple, motion and accessibility | K1: two durations and one easing, as Material keeps a short set of each; the values are the app's most used today, 200 and 280 ms with `cubic-bezier(0.2, 0.8, 0.2, 1)`, within Material's short and medium steps (50 to 400 ms). Under `prefers-reduced-motion` both are 0 and the shimmer stops. K6: `kit.literal.motion` |
| Show a placeholder at once, then the content; keep people working while it loads | Apple, loading | K3: the shimmer takes the size of what it stands for, so nothing jumps when the data arrives |

### Charts

Apple's guidance on charting data is the most useful single source for us,
because a data app is mostly charts and tables. Material has no current
equivalent.

| Rule | From | Lands in |
|---|---|---|
| A bar compares categories or sums per period; a line shows change over time; a point shows outliers and clusters | Apple, charting data | K3: the Trend is a line; `mb help components` says when a report or custom block draws bars |
| A bar starts at zero; a line may not | Apple, charts | K3 and the components topic |
| Ticks fall on familiar steps (0, 5, 10), few gridlines, light labels | Apple, charts | K3: horizontal gridlines only, in `chart-grid`, about five. ECharts, which `@metrics-book/charts` draws with, already rounds a value axis to such steps; step 5 sets its `splitNumber` to at most 5 |
| Units go in the title, axis labels stay short, the chart's edge aligns with the content above it | Apple, charts | K3 and the components topic |
| The key number never needs a hover; a tooltip only adds detail | Apple, charting data | K3: a KPI tile and a report's answer show their value; K4: a report's answer is a figure, not a chart to explore |
| A chart has a title, a one-line summary and an accessible name; its values can be read as text | Apple, charting data | K6: `kit.render.chart_label` refuses a chart without an accessible name and a text alternative (its summary or its table) |
| Related charts keep one type and one colour per meaning | Apple, charting data | Already in the roles: `current` is the current period on every chart of a page |
| Stacked segments are separated by a gap, so colour is not the only edge | Apple, charting data | K3: a 1 px `surface` gap between stacked segments |
| Values are written without ambiguity: "6 June", not "6/6" | Apple, charting data | The locale formatter already does this for figures and dates; the components topic says it for words |

### Writing

| Rule | From | Lands in |
|---|---|---|
| A button starts with a verb and says what happens; never "Click here" | Apple, writing | The components topic and the skill, with examples |
| An error sits next to its cause, blames no one and says how to fix it | Apple, writing | Already the shape of every refusal; the components topic gives a report's errors the same shape |
| An empty state says what is missing and offers the next step | Apple, writing | K3: the empty state is one sentence and one action |
| Column headings are short nouns with no closing punctuation | Apple, lists and tables | The components topic |
| One case everywhere | Apple, writing, which asks for one style used consistently | Our choice is sentence case, as the core's own screens use; the components topic says so |

### What we do not take, and why

- **Material's 48 dp target.** We keep 44 px (above).
- **Material's 15 type styles and its expressive shapes.** Six sizes and a
  display size cover a data app; more would be more ways to be inconsistent.
- **A focus state layer.** A ring shows on every ground and in both modes; a
  12% layer does not on a pale brand.
- **Colour from the wallpaper, haptics and sound.** Not for a data app.
- **Apple's Dynamic Type settings.** The browser's text size is the web's
  version. `kit.render.zoom` checks what it asks of a layout by doubling the
  type tokens.
- **Alternating row colours in wide tables.** Hairlines and a sticky header
  do the same job without a second grey; revisit if a wide table proves hard
  to read.
- **SF Symbols.** We use Lucide at one stroke weight, and take Apple's rule
  for it: an outline icon in lists and beside text, a filled one only for the
  selected state.
- **Liquid Glass's refraction and its clear variant.** Bending the light at
  a glass edge needs an SVG displacement filter that only Chromium applies
  to a backdrop, and costs a frame on every scroll. The clear variant is for
  controls over photos and video, which a data app does not have. We take
  the frosted, regular variant (K10).
- **A glass rail.** Apple puts sidebars on glass because content scrolls
  under them. Our rail is a column beside the content, so glass there would
  show nothing behind it.

## Decisions

### K1. One vocabulary for everything a project's agent writes

**Every token an agent writes is `--mb-<name>`.** The tokens package keeps its
own names for the core, and a project never sees them. The kit adds the scale
and look tokens to the `--mb-` set the palette already uses:

| Group | Tokens | Changed by the project |
|---|---|---|
| Colour | the 42 palette roles: `--mb-page`, `--mb-surface`, `--mb-ink`, `--mb-accent`, `--mb-better`, `--mb-cat-1`, and so on | yes, by `mb brand theme`, `accent` or `palette` |
| Type size | `--mb-type-title` 28, `-heading` 20, `-body` 15, `-ui` 13, `-meta` 12, `-label` 11, `-display` (one hero figure, capped) | no |
| Type face | `--mb-font-text`, `-display`, `-numbers`, `-labels`, `--mb-label-case`, `--mb-label-case-kpi`, `--mb-label-tracking` | yes, by the look's `fonts` |
| Space | `--mb-space-1` to `--mb-space-8`, 4 to 32 px on the 4 px grid | no |
| Density | `--mb-density-row`, `-pad`, `-gap` | yes, `compact` or `comfortable` |
| Shape | `--mb-radius-control`, `-button`, `-card`, `-chip`, `-nav-item`, `-pane`, `-pill`, `-circle` (a circle) | yes, by the look's `radius`, except pane, pill and circle |
| Elevation | `--mb-shadow-card`, `--mb-shadow-pane` | the card's, by the look's `shadow` |
| Measure | `--mb-read-max`, the widest a line of text runs (860 px) | no |
| Line height | `--mb-leading-title` 36, `-heading` 28, `-body` 22, `-ui` 18, `-meta` 16, `-label` 16, `-display` 1.1 | no |
| Weight | a number from 400 to 700; the app uses 400, 500, 550, 600, 650 and 700 | no |
| State | `--mb-state-hover` 8%, `-pressed` 10%, `-dragged` 16%, `-disabled` 38%, `-disabled-container` 10% | no |
| Focus | `--mb-focus-width` 2 px, `--mb-focus-offset` 2 px, drawn in `accent` | no |
| Motion | `--mb-duration-short` 200 ms, `-medium` 280 ms, `--mb-ease` `cubic-bezier(0.2, 0.8, 0.2, 1)`; all 0 under `prefers-reduced-motion` | no |

The radii a project leaves unset take the app's round corners: control and
nav item 10 px, card 14 px, pane 18 px and chip a pill. This holds in
reports as well as in the SPA, so a report has the corners of the app it
opens in. `LOOK` in `brand/__init__.py` moves to these values, so
`mb brand show`, `look.css` and the look block have one source of defaults.
`look.css` still writes only the radii a project sets, so the SPA draws
nothing new. A report has whatever corners its own CSS gives it until it
uses the tokens.

The breakpoints are rules, not tokens, because CSS cannot read a custom
property in a media query: 375, 768, 1024, 1280 and 1920 pixels. Below 1024 a
page's blocks stack full width, and tables become cards.

`--mb-font` in today's reports stays as it is: the face of `brand.font`,
which the font block loads. Removing it would mean rewriting every report
for no gain. When the look's `fonts.text` is that same pin, `--mb-font-text`
and `--mb-font` name one face.

Not for agents: the tokens package's own names (`--bg`, `--raised`,
`--ink-2`, `--out`, `--load-warning`), the states a component computes for
itself (`--accent-hover`, `--select`, `--scrim`) and the site's sizes
(`--type-hero`, `--type-section`). `mb help kit` lists the `--mb-` set. It
says in one line that the tokens' `--raised` is not the palette's
`surface-raised`.

**Each colour role has the properties it may set.** This is what a role
means, written so a check can read it:

| Roles | May be used in CSS as |
|---|---|
| `page`, `surface`, `surface-raised`, `sunken`, `accent-soft`, `nav-highlight`, `badge`, `*-soft` | `background` |
| `ink`, `ink-secondary`, `ink-muted` | `color`, `fill` of SVG text, and `border-top` or `border-bottom` (the rule above or under a total in a statement) |
| `accent` | `background`, `color`, `outline`, `border`, `box-shadow` (a focus ring) |
| `accent-ink`, `badge-ink` | `color` |
| `border`, `input` | `border`, `outline`, `box-shadow` (an inset line), `background` (a divider) |
| `chart-text`, `chart-grid`, `chart-axis`, `current`, `previous`, `plan`, `cat-*` | SVG `fill` and `stroke` |
| `seq-*` | SVG `fill`, and `background` of a share bar |
| `better`, `worse`, `warning` | `color` |

The check reads CSS declarations only: in `<style>`, in `style` attributes
and in style strings in script. A custom property set to a role, such as
`--primary: var(--mb-accent)`, carries that role to where it is used. A role
named at run time in script (`` `--mb-${role}` ``) or handed to a chart
library is not checked; the render's contrast check (K6) covers it. A role
used outside its row is flagged (K6), as a warning until the next major
version (Compatibility). Text in `cat-3` or a page in `accent`
makes a brand look wrong, and the palette rules cannot see it, because each
pair they measure is the right one.

Some meanings are rules a check cannot read: the accent fills only the one
primary action of a view, and `better` and `worse` always come with an arrow
and a sign. `mb help components` and the skill state them, and the render
shows them.

### K2. Two blocks: the project's values, and the kit's components

**The values a project resolves are one block of `--mb-` properties; the
components are one static stylesheet, `kit.css`.** The values change with the
brand. The components never do: a project changes a component only through
the values and the named variants.

- **The look block** holds every token of K1 except the colours, which stay
  in the palette block: type, faces, space, density, radii, shadows and the
  measure, with the project's settings laid over `LOOK`. The values that
  differ by mode, the shadows, get a `.dark` rule as the palette's do. One
  renderer writes it, the one that writes `look.css` today. `look.css` gains
  the same `--mb-` names beside its current ones, so the SPA and the kit read
  one set. The current unprefixed names stay, for the SPA's own CSS.
- **The font block** loads every face the look names, not only `brand.font`:
  each pinned face from its CDN pin, as today. A project's own font files
  sit under the api's `/brand/fonts/`, which the report frame's policy
  already allows. How a report, written before deployment, names that
  absolute address is proved in Chromium in step 6, with the render. Until it is, a face from
  the project's own files falls back to the text pin in reports and custom
  blocks, and `mb check` says so as a warning.
- **`kit.css`** holds the components of K3, written only in `--mb-` tokens.
  It lives in `packages/kit`, the Metrics Book half of the look.
  `@enum-studio/tokens` stays the half shared with Power BI Metrics Book, and
  the type, space and shadow values of the look block come from there, so a
  value changes in one place. `kit.css` holds no `url()` at all.

Both reach each surface the way the palette already does:

- **The SPA** imports `kit.css`. Each built-in block moves onto the kit's
  classes, one component at a time. A browser test proves each move: the
  block renders the same before and after, within a pixel tolerance the test
  records. A component is in the kit only once the SPA draws it from there.
- **Reports** get two more marked blocks, written by `mb fmt` beside the
  palette block: the look block, then the kit block. A report is one file
  that anfra serves, so the blocks have to live inside it. A missing or stale
  look or kit block is a warning with `mb fmt` as the suggestion, never a
  refusal: the kit block is the core's, so a core upgrade makes it stale in
  every project, and `mb upgrade` runs `mb fmt` to bring it level. The
  template lock
  hashes a report with all three blocks taken out, so a project that changes
  its look still passes `mb templates install --check`. Budget: 14 KB
  minified for the kit block; a test refuses more. It was 12 KB until kit
  0.4.0, whose Status chip needed about 160 bytes more than the 36 left
  (conditional formats, 9 December 2026), and 12.5 KB until kit 0.6.0, whose
  four classes for a chart's text need about 450 bytes more than the 21 left
  (16 December 2026), and 13.5 KB until kit 0.8.0, whose drawing-name class
  needed about 250 bytes more than the 10 left (21 December 2026). Every
  class in the sheet was checked first and each is drawn by something, so the
  room came from raising the budget once, by half a kilobyte, not from cutting a component.
- **Custom blocks** get them from the host. The host already writes the
  frame's document (`blockDefinition`), so it writes the palette, font, look
  and kit blocks into it. anfra writes that document into a nested sandboxed
  frame, so the host cannot touch its root. The theme goes through the
  bridge's `apply` (`apps/web/src/pages/blocks/custom/bridge.ts`), which
  already sets the frame's `color-scheme` and now also sets `.dark` on its
  root. The frame runs under the `/report-frame` policy, and under
  `/report-preview-frame` when the renderer shoots it. Both already let fonts
  load from the project's `/brand/fonts/` and the pinned CDN, so the font
  block works there as it does in a report. The sandbox, the opaque origin
  and the content policy do not change.

Nothing else moves. Custom CSS and custom script in the brand stay out
(`docs/design/brand.md`).

### K3. Thirteen components

Each component is a class and its variants. The variants a project chooses
are the look's settings, so a project changes a component by a setting,
never by CSS. Each has one rule to follow and one to avoid. `mb help
components` gives each the same, with its markup.

| Component | Class | Use for | Variants (look setting) | Do | Don't |
|---|---|---|---|---|---|
| Pane | `mb-pane` | the page's main area, one per view (M3's main pane; a sheet is a modal in both kits) | page `inset` | put sections inside it | nest a pane in a pane |
| Card | `mb-card` | one chart, one table, one tile | radius `card`, shadow `card` | one subject per card, its title inside it | put a card inside a card |
| Panel | `mb-panel` | a quiet area inside a card or a page, such as filters or a note | none | use the one grey (`sunken`), no border | give it a border or a second grey |
| Glow | `mb-glow` | the one lead picture of a reading page: the accent's soft tint fading into the surface | none | a label, the one hero figure, its change, then its trend | a second figure or a table on it, or two glows on a page |
| KPI tile | `mb-kpi` in a `mb-kpi-row` | one metric: value, change, optional sparkline | `kpi_tiles` `joined` or `cards`; `change` (K8) | the value in the numbers face, the change beside it | colour the value |
| Change | `mb-change` | a change against the comparison | radius `chip` | an arrow, a sign and the value; `data-outcome` `better` or `worse`, the metric's direction applied to the change's sign | colour alone; colour a metric whose direction is `neutral` |
| Status | `mb-status` | a value its metric's format names a status for, such as Watch (`docs/specs/2026-12-09-conditional-formats.md`) | radius `chip` | the formatted value as its text; `data-status` `better`, `warning` or `worse`, from the `[status:...]` tag of the section the value shows through; the change's outcome colours on the pill's shape | a status the format does not name; colour without the word |
| Trend | `mb-trend` | a metric over time | none | `current` solid, `previous` grey, `plan` dotted, `gridline`, one axis; labels as HTML in `mb-trend-axis` | a second axis; more than eight series |
| Table | `mb-table` | rows of an entity or a breakdown | density | numbers right-aligned in tabular figures, a `sunken` header, a divided list below 1024 | scroll sideways on a phone; colour a whole row |
| Notice | `mb-notice` | one sentence about the data: not final, missing, late | none | `warning` text on `warning-soft`, with a word, not only an icon | use it for marketing or success messages |
| Button | `mb-button`, `mb-button primary`, `mb-button destructive` | an action | radius `button` (K8) | one primary action per view, in `accent`; `destructive` is the plain button in `worse` text (HIG's destructive role) | two primary buttons; a button styled as a link; a filled red button |
| Segmented | `mb-segmented` | two to five views of the same thing | `segmented` `joined` or `pills` | short labels, one selected | use it to move between pages |
| Section title | `mb-section-title` | a section's name | `section_titles` numbered | a claim or a question as the title | a label over a single card |

The variant rule follows Material 3 and Apple's kits. A class says what an
instance is (`mb-button`, `primary`, `destructive`). A `data-` attribute
named as the look setting says how the project draws it (`data-layout`,
`data-style`, `data-inset`, `data-numbered`); one that differs from the look
is the warning `kit.variant.stale`. Native and ARIA attributes carry state
(`disabled`, `aria-pressed`, `aria-current`, `aria-busy`). A part class
carries its component's name (`mb-kpi-label`, `mb-trend-axis`), except the
trend's `current`, `previous` and `plan`, which repeat the palette's roles,
and `gridline`, Swift Charts' word. Text outside a component takes a text
style, `.mb-type-display` to `.mb-type-label`: size, line height, weight and
face from the tokens, as material-web's `md-typescale-*` classes.

States belong to each component, not to the agent's work. An agent never
draws its own.

- **Hover, pressed, dragged and disabled** mix the component's content role
  over its ground at the state tokens' strengths.
- **Focus** is the ring of K1, on `:focus-visible` only.
- **Empty** is one sentence on what is missing and one action.
- **Loading** is the shimmer, the size of what it stands for; it holds still
  under `prefers-reduced-motion`.
- **Error** is the engine's error, redacted as
  `docs/decisions/query_results.md` says, next to the block it belongs to.

Under `prefers-contrast: more`, `kit.css` draws `ink-muted` as
`ink-secondary` and `border` as `input`. In dark mode a menu, and a tooltip
of the `raised` style, sit on `surface-raised` with a hairline border and no
shadow. Charts follow the chart
rules of "What we take from Material and Apple"; `mb help components` gives
each with an example.

Not in the kit: the shell (rail, filter bar, command menu), the sign-in,
consent and device pages, and the catalog screens. They are the core's and
the same in every project. They change only through the look's settings.

### K4. Five layouts

A layout is an order of components. A page declares it in YAML; a report
follows the same order by hand.

| Layout | Order, top down | Built from |
|---|---|---|
| Dashboard | one row of KPI tiles, then a trend, then a table; further sections below, each with a title | `kind: dashboard` |
| Entity page | the entity's name and facts, its KPI tiles, its records and notes, its history | `pages/<group>/[entity].yml` |
| Reading page | prose, then the figure it explains; one glow at most, for the lead picture | `kind: guide` |
| Report | the question as the title, the filters, the answer as one figure or table, then what explains it | an HTML report |
| Statement | one entity on paper: name, period, figures in tables, no interaction | the `statement` block |

From 1024 pixels a section is a grid of six columns: `full` spans six,
`half` three and `third` two, and blocks wrap to the next row. Adjacent
full-width KPI blocks of a dashboard section share one row, unless one has
its own drawing. Below 1024 every block is
full width. Text never runs wider than `--mb-read-max`.

The core's own screens follow Material's canonical layouts, though they are
not the kit's (K3): an entity table opens its entity page, as list and
detail; the metric sheet and the assistant sit beside the page at about 30%
when the window is wide enough and cover it when it is not, as a supporting
pane; and area and metric cards flow in an auto-filling grid with a minimum
card width, never a fixed column count, as a feed. `docs/design/kit.md`
records them for the people who change those screens.

### K5. What a brand change may touch

The kit does not widen the brand. A project's agent changes the brand only
through `mb brand` and the look's settings (`docs/design/brand.md`). It picks
colours only through `mb brand theme` or `mb brand accent` (`mb help brand`),
and never writes a ground, text or dark-mode colour by hand. `mb help kit`
says this in three lines and links to `mb help brand`.

### K6. Proof in three layers

An agent proves its work in this order and reports which layers it ran.

**1. Files: `mb check`, no Docker.** Runs on every report, every
`blocks/*.js` and every page file.

| Code | Refuses | Suggestion |
|---|---|---|
| `palette.report.colour` (exists) | a colour literal | the role whose value is nearest in the mode |
| `kit.literal.size` | a `font-size` that is not a type token | the nearest type token, such as `var(--mb-type-ui)` for `14px` |
| `kit.literal.space` | a `margin`, `padding` or `gap` that is not a space or density token | the nearest space token |
| `kit.literal.radius` | a `border-radius` literal | the radius token of the nearest value |
| `kit.literal.shadow` | a `box-shadow` literal | `var(--mb-shadow-card)` |
| `kit.literal.font` | a `font-family` literal | `var(--mb-font-text)`, or `-numbers` for figures |
| `kit.literal.weight` | a `font-weight` other than 400, 500, 600 and `normal` (since 16 December 2026; before, 400 to 700 passed) | the nearest of the three |
| `kit.chart.stretched` | an SVG chart with text whose fixed `viewBox` is drawn at a width in percent (since 16 December 2026) | a `viewBox` set from the drawn size |
| `kit.literal.focus` | `outline: none` or `0` in a rule whose selector has no `:focus-visible` rule (the same selector with `:focus` or nothing replaced by `:focus-visible`) that draws an outline | the kit's focus ring, `outline: var(--mb-focus-width) solid var(--mb-accent)` on `<selector>:focus-visible` |
| `kit.literal.motion` | a `transition` or `animation` duration that is not a motion token, or an easing that is neither a token nor left out (left out, the browser's `ease` applies and passes) | `var(--mb-duration-short)` and `var(--mb-ease)` |
| `kit.role.property` | a role outside its row in K1, such as `color: var(--mb-cat-3)` | the role for that property, such as `var(--mb-ink)` |
| `kit.compose.kpi_row` | more than eight KPI tiles in one row of a dashboard, counting together the adjacent full-width KPI blocks of a section that draw no custom drawing, as the SPA merges them | move the blocks from the ninth tile on into a new section (a title is optional), since a row ends at a section boundary |
| `kit.compose.glow` | more than one `mb-glow` in a page or report | the first glow kept |
| `kit.compose.primary` | more than one `mb-button primary` in one report or block | the first kept, the rest plain |

The literal checks allow `0`, `auto`, `none`, `inherit`, `initial`,
`unset`, a token, a negative token (`calc(-1 * var(--mb-space-2))`) and
percentages. A font size in `em` is refused like one in `px`. They share
one list of properties with `look_tokens.test.ts`, so the SPA and a project are held to
the same rule. A refusal's `field` is the file, the line and the selector.
The page schema already bounds what it can: a block's width is `full`,
`half` or `third`, and one KPI block names at most eight metrics.

The explicit `mb kit check` refuses the chart and type findings in the
table. For compatibility, `mb check` warns on other CSS weights from 400
to 700 (such as 650) and `bold`, size, weight and face attributes
on chart text, stretched chart text, and findings from script-written
stylesheets. Each warning carries the same code and suggestion. Warnings
alone exit 0. Existing refusals, including a CSS weight of 300, exit 1.

**2. The render: `mb kit preview <page or report>`, on the local stack.** It
runs the dev stack's build chain for the project as it is on disk, the way
`mb dev run chain --wait` does. Then it requests a `kit_preview` job through
the route `mb dev run` uses, and waits for it. The job shoots the page or
report at 1920 by 1080, 1280 by 800, 768 by 1024 and 375 by 812, in each mode
`brand.modes` offers, and measures what files cannot show:

| Code | Refuses | Measured | Suggestion |
|---|---|---|---|
| `kit.render.contrast` | a text node under 4.5:1 on what is behind it, or under 3:1 for large text (24 px, or 18.67 px at 700); a disabled control is skipped | the ratio, as the palette core measures it | the role that passes on that ground, such as `ink-secondary` for `ink-muted` on `accent-soft` |
| `kit.render.min_size` | visible text under 11 px, or text in a paragraph under 12 px | the size | `var(--mb-type-meta)` |
| `kit.render.zoom` | overflow or clipped text at 1280 with every px token of `--mb-type-*` and `--mb-leading-*` doubled by the measuring script (the unitless display line height stays); a px literal escapes the pass, and `kit.literal.size` flags it | the extra or hidden pixels | the element and the property that kept it from wrapping, such as a fixed `height` or `white-space: nowrap` |
| `kit.render.chart_label` | a chart with no accessible name, or with neither a visible summary nor a visible table of its values; a chart is a kit chart (`data-mb-chart`) or an SVG or canvas of at least 120 by 80 px outside a button and not marked `aria-hidden`, so an icon or a decorative picture never counts, and a link to download a CSV is not a text alternative | the chart's selector | `role="img"`, an `aria-label` and the one-line summary under its title |
| `kit.render.overflow` | a page wider than the window | the extra pixels, at which width | the block that caused it |
| `kit.render.clipped` | text cut off by its box without an ellipsis | the hidden pixels | the component's own truncation, or a wider block |
| `kit.render.tap` | a control under 44 px at 375 | its size | the kit component for it |
| `kit.render.series` | a chart that drew more than eight series | the count | the top seven, with the rest grouped as "Other" |
| `kit.render.error` | a console error or a refused request | the message, redacted | none: fix the cause |

The `kit_preview` job uses the renderer that shoots reports and pages
(`jobs/report_previews.py`), as the same audience role, so a local render
matches a deployed one at 1280. It differs from the stored previews in three
ways. It takes one of the four sizes above, a fixed list. It runs a
measuring script of the core's after the page settles. It writes its PNGs
and measurements to a volume of the dev stack, not to Postgres, and `mb`
copies them into the project's `.metrics_book/state/kit-preview/`. The job
writes no folder of the host: Docker on Linux makes a missing bind mount
source root's, which the job's uid cannot write, and the job's own 0600
files would not be the host user's to read. Stored previews stay one 1280
by 800 image per mode, with their check unchanged, so a deployment's build
chain costs no more.

A text node's colour is matched back to the role whose value it is, so a
refusal names a role and never a hex. `mb kit preview` starts nothing
itself: without a running stack it refuses with `kit.preview.no_stack` and
`mb dev up --json` as the suggestion. `--json` lists every PNG with its size
and mode, and every measurement.

**3. Eyes.** The agent reads the PNGs before it says the work looks right,
and shows them to the person. `mb help preview` already asks for this. The
kit adds what to look for: one primary action, the KPI row first, nothing
scrolling sideways, numbers aligned, dark mode as readable as light.

### K7. The brand preview shows real components

**`mb brand preview` keeps drawing what is a file, and stops drawing
components.** It keeps the icons at their sizes, the logo and the mark in
each mode, the social image and a swatch sheet of every role with its
measured contrast. These are files and numbers, need no stack and stay a
resvg drawing. The sign-in card and the report header leave it.

Components are shot instead, by `mb kit preview --specimen`:

- **`/kit-preview`**, a page of the SPA's preview entry, shows every K3
  component in the project's look, with fixed sample text and no data.
- **`/sign-in`** is shot as its own URL. The api renders it and forbids
  framing, so it cannot sit inside the specimen page.

A component is then drawn once, so a preview cannot fall behind it again.

Until that lands, the first step redraws the resvg sign-in card as the split
page. It shows the mark and name top left, the frameless form with a pill
button, and beside it the picture on `accent-soft`: the trend and the agent
card. This closes the drift #120 and #121 left.

### K8. Five new look settings

Each is a look setting like the others: `mb check` holds it to its values.
Each defaults to what every surface draws today, so `mb upgrade` needs no
migration and no project changes until it sets one.

| Setting | Values | What it draws |
|---|---|---|
| `radius.button` | 0 to 32 px, or `pill` | buttons only, through a `--mb-radius-button` token. Unset, a button takes the control radius in the app and a pill on the sign-in, consent and device pages, as today. Set, every button follows it, those pages included. `radius.control` keeps its range, because it also shapes menus, dropdowns and table frames, where a pill would draw a stadium |
| `components.nav_item.style` | `soft` (today) or `filled` | the selected rail item on `nav-highlight`, or on `accent` with `accent-ink` text, a pair the palette rules already hold to 4.5:1 |
| `components.kpi_tiles.change` | `badge` (today) or `line` | the change as a pill beside the value, or as one line under it, with the arrow and the sign either way. The exact drawing of `line` is settled on a prototype before step 7 |
| `material` | `solid` (today) or `glass` | the floating layer: the stuck filter bar, the phone top bar, menus, popovers, the command menu and `raised` tooltips, on frosted glass. K10 says where, how and how it is proved |
| `components.tooltip.style` | `raised` (today) or `inverse` | a tooltip on `surface-raised`, or on `ink` with `surface` text, which passes 4.5:1 wherever `ink` does on `surface`. The look block carries it as `--mb-tooltip-ground` and `--mb-tooltip-ink`, so a report's chart tooltips can follow it |

Three change the shape of the look's settings. `radius` gains a `button`
key beside `control`, `card`, `chip` and `nav_item`. `VARIANTS` in
`brand/look.py` holds one key per component today; `kpi_tiles` gains a
second key, `change`, beside `layout`. `nav_item` and `tooltip` are new
component keys. `material` is a new top-level key. `mb brand check` and the
schema follow.

### K9. How the kit ships

The kit reaches an agent at the core version the project pins, through the
routes agents already read:

- **`mb help kit`**: the vocabulary (K1), the role table, the layouts (K4),
  the three proof layers (K6) and what a brand change may touch (K5). The
  first screen is enough to start.
- **`mb help components`**: each K3 component with its markup, variants, do
  and don't. A script writes it from the kit's manifest,
  `packages/kit/components.yml`. A test refuses a topic that differs from
  what the script writes.
- **`mb brand show --json`** gains `tokens`: every `--mb-` token with its
  resolved value in each mode for this project. It already returns the look
  settings and the variants chosen, so no new command is needed for this.
- **`mb kit components --json`**: every component with its class, variants,
  the project's chosen variant and its markup. The machine form of
  `mb help components`, as `mb blocks list` is for blocks.
- **`mb kit check`**: the file checks of K6 alone, the way `mb brand check`
  runs the brand's. `mb check` runs them too.
- **`mb kit preview`**: the render of K6, and `--specimen` (K7).
- **The bundled skill `design-with-the-kit`** in
  `apps/cli/src/metrics_book/assets/skills/root/`, installed by `mb skills
  sync`. It says when to read which topic and gives the order of work: pick a
  layout, use kit components, write tokens, run the three proofs, show the
  PNGs. It has two worked examples, a report and a custom block.
  `build-report` links to it at its palette step.
- **The project's `AGENTS.md` managed block** gains one line: building
  anything people see starts with `mb help kit`.
- **The docs**: `docs/design/kit.md` is the design record, beside `brand.md`
  and `palettes.md`. The public docs get a reference page written from the
  same manifest.

Each step of the delivery updates the topic and the skill as it lands, so an
agent never reads about a command its core lacks.

### K10. Glass on the floating layer, as a look setting

Apple's rule, from its Materials page: glass is a layer for controls and
navigation that float above the content, so content shows through as it
scrolls; never glass in the content layer, and sparingly. A project turns it
on with `material: glass`. Unset, every surface stays solid, as today.

**Where.** Only what floats over content that moves under it: the filter bar
once it sticks, the phone top bar, menus and popovers, the command menu, and
tooltips of the `raised` style. Never a sheet, a card, a panel, a table, a
chart or the rail, and never in a report or a custom block: those are
content. The phone top bar is frosted today (`bg-page/90` with a blur in
`apps/web/src/shell/nav.tsx`); `solid` makes it solid, and `glass` brings
it into line with the others.

**How.** The regular variant, built in CSS. The ground is `surface` (in dark
mode `surface-raised`, so it stays lighter than what it floats over) mixed
with transparency, under `backdrop-filter: blur(20px) saturate(1.6)`, with a
1 px hairline in `border` and a lighter top edge. Text and icons on it are
the usual roles; no colour comes from the glass. The app carries it as
`--mb-material-ground`, `--mb-material-blur` and `--mb-material-edge` in
`look.css`, never in a report's look block or a custom block's frame, since
glass is never content.

**Never glass on glass.** A menu opened from the glass filter bar is drawn
solid on `surface-raised`. Only the outermost floating thing is glass.

**Colour.** Apple puts colour on the background of the primary action, not
on the glass and not on several controls. The glass takes no tint; a primary
button on it stays solid `accent`.

**Legible by construction.** Blur averages what is behind, but a large area
of one colour is still that colour. So the look block does not take an
opacity from the project. `mb build` computes it per palette and mode: the
lowest of 72, 80, 88 and 100 percent at which `ink-muted` keeps 4.5:1 on the
ground blended over each role that can sit behind it as a large area of one
colour: `page`, `surface`, `sunken`, `accent` and the series colours. Not
`ink`: text is thin strokes, which the blur averages into the ground around
them, so it is never one colour under the glass. A palette that needs 100
percent draws solid glass and `mb brand check` says so as a warning,
`brand.material.opaque`, with the role that forced it, the contrast at 88
percent and the nearest `ink-muted` that passes. No render is needed
to prove it, and an agent cannot pick a tint that fails.

**Settings and browsers.** Under `prefers-reduced-transparency: reduce`, and
where `backdrop-filter` is not supported, glass is solid `surface-raised`.
Under `prefers-contrast: more` it is solid with an `input` border.
`prefers-reduced-motion` changes nothing, as glass does not move.

**Speed.** A backdrop filter repaints on scroll. Six kinds of element, at
most two on screen at once, keep within `docs/standards/performance.md`.
Step 7 measures a scroll of a long page on the test VM, with the setting
on and off, and records both in its pull request.

**Proof.** The kit render (K6) draws the specimen with `material: glass` in
Chromium, where the blur is real, so an agent sees it in its PNGs. `mb brand
preview` cannot blur in resvg and shows solid.

## Compatibility

New refusals on files an existing project already has would break rule 16.
So the file checks of K6 and the new palette rules land as warnings, in
`mb check` and in `mb brand theme` alike: the result carries them with
`severity: warning`, and `mb check` exits 0. They become refusals in the
next major version, with an `mb upgrade` migration and its test. The
palette rules that become refusals are two: `input` at 3:1 and lighter
raised grounds in dark. `ink` at 7:1 stays a warning. For a project's own
palette the migration moves `input` to the nearest passing colour, as
`mb check` suggests, and lists a dark ordering it cannot fix for the agent.
The migration runs `mb fmt` to add the look and kit blocks. It rewrites a
literal to its token only where the match is exact and the token is one a
project cannot change: type size and space, such as a `13px` font size to
`var(--mb-type-ui)`. A radius, shadow or face literal stays even when it
matches today's default, because a project that later sets its own would
see that report change. A literal with no exact match stays too, and the
migration lists every one for the agent.

The look and kit blocks change nothing an existing report draws until the
report uses them, so `mb fmt` adds them in a minor version. A missing or
stale block is only ever a warning (K2), so neither a minor upgrade nor a
change to `kit.css` can fail a project. The render checks are not part of
`mb check`, so they refuse from the start.

## Security

- `kit.css` is static CSS from the core, with no `url()`. The look block
  holds values only. A test refuses either if it holds a `url()`, `@import`
  or anything but declarations of `--mb-` properties and kit rules.
- Writing the palette, font, look and kit blocks into a custom block's
  document changes what the frame shows, not what it may do. The sandbox
  stays `allow-scripts`, the origin opaque and the `/report-frame` policy
  unchanged. The frame's security test (`frame_security_test.tsx`) gains a
  case: the written document holds no script but the block's own and no
  external URL but the pinned fonts.
- The `kit_preview` job changes a security-reviewed boundary. Its sizes
  are a fixed list, and its PNG check refuses any other. Its measuring
  script is the core's, read from the image. It returns numbers, CSS
  selectors and console messages redacted as engine errors are. The job
  writes only under the project's `.metrics_book/state/`, and only in the
  dev stack. It gets a security review and a line in
  `docs/security/threat_model.md`.
- The renderer opens two new paths. `/kit-preview` reads the public brand
  JSON, `look.css`, `palette.css` and fixed sample text, and no data: no
  query, no record, no catalog read. `/sign-in` is the api's public page,
  opened with no session. Adding both to the renderer's allowlist gets the
  same review.
- `mb kit preview` drives the local dev stack only and refuses any other URL.

## Delivery order

Each step is one pull request, proved by its own tests and the light set. It
updates `mb help kit`, the skill and `docs/design/kit.md` for what it adds.

1. **Mirror the split sign-in in `mb brand preview`.** Redraw the resvg card
   as the split page, with the trend and the agent card (K7). Small, and
   needs nothing else.
2. **The vocabulary and the look block.** `docs/design/kit.md` with the
   sources of "What we take from Material and Apple", the `--mb-` tokens of K1
   (line heights, weights, states, focus and motion included), the look block
   in `look.css` and, by `mb fmt`, in reports,
   `tokens` in `mb brand show --json`, `mb help kit`, the skill with what
   exists, the managed-block line.
3. **File checks as warnings.** The literal and role checks of K6 over
   reports and `blocks/*.js`, one property list shared with
   `look_tokens.test.ts`, and `mb kit check`. The new palette rules (input
   3:1, ink 7:1, lighter raised grounds in dark) as warnings, with Harbor,
   Fjord and Graphite's `input` moved to pass and `docs/design/palettes.md`'s
   rules and values updated. Needs step 2, whose tokens the suggestions name.
4. **Custom blocks get the look.** The host writes the palette, font and look
   blocks into the frame, and the bridge sets `.dark` (K2). Needs step 2.
   Security review.
5. **`packages/kit` and the components.** `kit.css` and its manifest. The
   SPA's built-in blocks move onto it one component at a time, with
   pixel-equal browser tests. The kit's weights are the app's. Its focus
   ring is the app's most common one, 2 px at a 2 px offset. The app's other
   rings, such as the field's 3 px ring, change to it. A hover or pressed
   colour the app picked by hand becomes a state token. Each change that
   moves a pixel is listed in the pull request with before and after PNGs.
   The app's ten or so durations today (100 to 400 ms) fold into the two
   motion tokens, which a still image cannot see. The kit block goes into
   reports and custom blocks. The components carry the states, focus ring,
   motion, higher-contrast variant and chart rules taken from Material and
   Apple.
   `mb help components`, `mb kit components` and the 12 KB budget
   test. The core's eight report fixtures under
   `stack/testkit/fixtures/reports/ecommerce` move onto the tokens and
   components, their blocks and lock regenerated, so the core's own examples
   pass the checks they teach. Needs step 2, and step 4 for custom blocks.
6. **The render.** The `kit_preview` job with its four sizes and measuring
   script,
   `/kit-preview`, `mb kit preview` with its render checks (the zoom pass,
   the minimum size and chart labels included) and the specimen.
   `mb brand preview` drops its sign-in card and report header. The proof that
   a report can load the project's own font files. Needs step 5.
   Security review.
7. **Composition checks and the K8 settings.** `kit.compose.*` as warnings,
   and the five settings. The KPI change, the button radius and the glass of
   K10 need step 5's components; the nav item and the tooltip need only step
   2. Glass also needs step 6's render, so an agent sees it in its PNGs.
8. **The next major version.** Warnings become refusals, except `ink` at
   7:1, with the `mb upgrade` migration and its test.

Step 1 can run beside any other. Steps 3 and 4 can run side by side once
step 2 lands.

## Not in this spec

- Custom CSS or custom script in the brand. Still out, for the reasons in
  `docs/design/brand.md`.
- Motion beyond state changes and the shimmer. Two durations and one easing
  are tokens; a choreography system is not.
- A design-tool library. Agents read files and PNGs.
- New colour roles. A role is added in `palettes.md` first, as today.
- The core's own screens (shell, catalog, settings, sign-in) as kit
  components. They follow the tokens, the look's settings and the layout
  rules K4 records for them, and are the core's to change.

## Questions, with the recommended answer

1. **Is the kit its own package or part of `@enum-studio/tokens`?** Its own,
   `packages/kit`. The tokens are shared with Power BI Metrics Book and must
   not grow components only Metrics Book has.
2. **Do report literal checks start as refusals?** No. They start as
   warnings, and become refusals at the next major with a migration
   (Compatibility).
3. **Does the specimen need the stack?** Yes. A drawing without the stack is
   what drifted. The resvg preview keeps everything that is a file.
4. **Do reports take the app's round corners by default?** Yes, so a report
   looks like the app it opens in. A project that wants square corners sets
   its radii.
