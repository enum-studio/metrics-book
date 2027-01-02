# Page layouts as project files, 18 December 2026

A project arranges the parts of its pages in a file, and the core draws what the
file says. A layout is `layouts/<name>.yml`: it places the page's existing parts
(title, tabs, filters, saved views, freshness, actions, questions, sections) in
rows above the body and in columns of the body, for each of three widths. A page
file names one with `layout: <name>` and stays as short as it is today. The core
ships its own layouts, `standard` and `fill`, in the same format, so the web app
draws every page from data and knows no layout by name. A project's look beyond
its brand lives in one stylesheet of its own, `styles.css`, in real CSS. A page,
a section, a block or a part of a layout takes `class: <name>`, and that is all
a page file ever says about style. `mb check` guards the stylesheet: tokens for
every value a token exists for, the project's own classes only, and nothing that
reaches what a reader relies on to know what they are looking at.

A layout says **where** a part stands. **Who** draws a part is `parts:` in
`shell.yml`, as in [Parts and templates](2026-12-23-parts-and-templates.md). A
layout file therefore never has a key `parts:`; what it sets of a part is under
`settings:`.

Moving a part to another row, putting the tabs beside the title, setting a
summary beside the sections or giving a row of tiles a look of its own becomes a
pull request to the project. A new kind of part, or a part that behaves
differently, stays a pull request to the core.

## Why

Martin, 18 December 2026: "metrics-book needs to offer more flexibility over how
the layout of the pages should be. We want to offer the agent using the cli and
building up the client repo more flexibility over the page layouts. We have had
the branding settings from the beginning but now we want to offer more of the
lego/modular feeling over page layout. [...] We want to make this a simpler
config as we are going to see way more of this. What we want to still have
happen is that the css classes defined in configs are used and things are
thought through from a coding perspective so that at the end of the day then the
page files are still simple yml files. we are okay with a few more complex config
files for layout if they are used over and over again."

On styling, after reading a first draft that compiled named token recipes into
classes: "I think that we then should allow to extend the global stylesheet with
custom classes. don't you think?" Agents already write CSS well, and a style
language of our own would be one more thing to learn, so this spec takes that
route and drops the recipes.

In one week a project needed six changes to how its pages are laid out, and each
was a core pull request and a release (the acceptance test below lists them). Five
of them moved parts that already existed.

## What is hard-coded today

Read on `main` at a12622ad, with #761 (filter row actions) merged. The page shell
is `apps/web/src/pages/page.tsx` and `content.tsx`; its CSS is `page-head.css`,
`dashboard.css` and `fill-page.css`.

### The parts

| Part | What it draws | Where it is decided |
|---|---|---|
| Title | the `h1`, the (?) that opens the hint, the subtitle and `about`; on an entity page the page's name above as a crumb, the entity's name, its switcher, its status chip and `header:` facts | `content.tsx` (`PageTitle`, `EntityHead`), `page-head.tsx` |
| Subtitle | its own line on paper, a slide and a preview; behind the (?) on screen | `content.tsx` (`folded`) |
| Tabs | the family's sub pages | `page-tabs.tsx`, placed by `content.tsx` |
| Filters | period and comparison chips, dimension chips, `+ Filter`, Clear or Reset filters, the page's name once the bar is stuck | `filter-bar.tsx` |
| Saved views | the reader's views and Save view | `views.tsx`, passed into the filter bar |
| Freshness | how fresh the inputs are: a clock, or the warning alone when inputs are late, its sentence in a tip | `freshness.tsx`, passed as the bar's `trailing` |
| Actions | Save and the usage chip (`ResourceMeta`), Set up alert, Export and Present, and on a fill page Add to your space | `page.tsx` (`filter-actions` on a dashboard, `page-actions` beside a fill page's title) |
| Sections | each section's title, its (?), its breakdown toggle and its fold, then its blocks | `content.tsx` (`ReportSection`) |
| Blocks | each block in a six column grid by `width` | `content.tsx` (`PageBlock`, `SPAN`) |
| Questions | the page's questions under the sections | `page.tsx` (`QuestionsSection`) |
| Notices | a block that failed, above the sections | `failures.tsx` |
| Guide parts | eyebrow, reading time, On this page | `content.tsx`, for `kind: guide` only |

### Where each sits, in which order, at which width

| Decision | Today | Where |
|---|---|---|
| Filters stand above the title on a dashboard | the controls come first, then the heading (#735) | `content.tsx`: `{dashboard && !fill && controls}` before `<header>` |
| Filters sit in the heading on a fill page | the title, the tabs, the actions and the controls share one bar | `content.tsx`: `{fill && tabs}{fill && controls}` |
| Period then comparison lead the bar | only when the bar is above the heading | `filter-bar.tsx`: `ordered` |
| The bar names the page once stuck | only once the heading has scrolled past | `filter-bar.tsx`: `headingPast` |
| The bar sticks under the top | from 640, not on a fill page | `filter-bar.tsx` (`sm:sticky`), `fill-page.css` |
| Below 640 filters and views are one sideways strip | `edge-strip` | `page.tsx`, `dashboard.css` |
| Freshness, then the actions, end the filter bar on a dashboard (#761) | `trailing`, `actions` | `page.tsx`: `onBar` |
| From 1280 the filter bar measures itself: short of room, its actions become icons and then one menu. In a bar that does not, they are icons below 1536 | | `bar-fit.ts`, `dashboard.css` (`data-yield`) |
| Below 640 the actions stay at the right edge of the sideways strip, as icons, or as one button that opens them where they would leave less than a chip and a half in view, and the usage chip and the questions count hide; what an export says while it works or why it was refused is a notice at the foot of the window | | `dashboard.css`, `filter-bar.tsx` |
| Below 1024 Save stands in the shell's top bar | | `saved.css`, `save-button.tsx` |
| From 1024 the tabs share the title's row, under one rule; below, they take the line under it; an entity page's tabs always do | | `content.tsx` (`tabsInHead`), `page-head.css` |
| A fill page's bar: title and tabs left, buttons right, controls between when they fit, else a line of their own | floats from a 40rem container, so a tablet has the desktop's bar; below it the buttons are icons and the tabs and controls each take a line | `fill-page.css` |
| A fill page's title is a size smaller, and its crumb sits inline with a slash | | `fill-page.css` |
| Questions stand under the sections, or open in a sheet on a fill page | | `page.tsx`: `questions={fill ? "sheet" : "below"}` |
| Add to your space sits over each block, or in the bar on a fill page | | `page.tsx`: `blockControls` |
| The body scrolls with the page, or fills the window and scrolls inside the block | | `fill-page.css` |
| A section is a grid of six columns from 1024: `full` 6, `half` 3, `third` 2 | below 1024 every block is full width | `content.tsx` (`SPAN`), design kit K4 |
| Adjacent full width KPI blocks share one row | unless one has a title, a hint or a drawing | `content.tsx` (`sectionRows`) |
| A dashboard's sheet has no card and its own padding | `--sheet-pad-x` from `clamp(space-4, 3vw, space-8)` | `dashboard.css` |
| A section title runs a rule to the right edge on a dashboard | | `dashboard.css` |
| A trend sits on a card; other blocks draw their own | | `dashboard.css` |
| Spacing between sections and blocks | `--density-gap`, `--density-kpi-gap` | the look's density |

Every one of these is a literal in TypeScript or CSS. The only thing a page file
decides is `layout: fill`, and every place that reads it is an `if`. A project
cannot add a single class: the brand's look settings are the whole of its
styling (`docs/design/brand.md`).

### The six changes, and what each changed in code

| # | Change | What changed in the core | A layout file would have done it? |
|---|---|---|---|
| 1 | One block fills the window (`layout: fill`, #725, #719) | a new page key, `fill-page.css` (311 lines), branches in `page.tsx` and `content.tsx` for the bar, the questions sheet and Add to your space, a `mb check` rule | Yes. The core's `fill` layout is a file: one bar row, a body that scrolls inside its block. Which kinds of block can draw at window size stays the core's, since that is how a block draws |
| 2 | A street map opens on every point (`opens: everywhere`, #724) | the map computes bounds over all points | No. It is what a block does, not where it sits. It stays a block option, as it is now |
| 3 | Filters above the page heading (#735) | the order of `controls` and `<header>` in `content.tsx`, the period first order and the dates in `filter-bar.tsx`, 42 lines of `dashboard.css` | Yes: the order of two rows, and `filters: {period_first: true}` |
| 4 | Actions and freshness move into the filter row, `+ Filter` back (#761) | `page.tsx` (88 lines), `dashboard.css` (77), `page-head.css` (39), the freshness chip | Mostly. Moving the actions and the freshness into the controls row, and icons below a width, are a row and a part option. The new chip and its tooltip are a component, built once in the core. `+ Filter` was a page's `filters:` list, already project data |
| 5 | A shorter header, title and tabs on one row (with #761) | `page-head.css` | Yes: `start: [title, tabs]` |
| 6 | A map with a list beside it | the list over the map is inside the map block (`city.tsx`, `sheet.tsx`), with `layout: fill` | Partly. A table beside a map is a body with two columns. A list that follows what the map shows is the block's own behaviour |

Four of the six become a project change. The other two each needed a part to
behave in a new way, which this spec keeps in the core on purpose: that is where
it is tested once for every project.

### Two more, found on a project's page

On 18 December a project's page showed two blocks laid out against what the page
asked for. Both were core bugs, fixed in #768, and both say what the layout model
has to keep true.

| Case | Cause | Fixed in #768 | What this spec adds |
|---|---|---|---|
| A `waterfall` at `width: half` drew only its table, at 1280 and at 1920 | the block sizes by its own box (a container query), which was right; but below 56rem it hid its chart on screen, where paper set it above the table. A half column on a 1920 window is about 50rem | from 35rem the chart stands above the table on screen too; under 35rem the table stands alone | a block that drops a part for lack of room says so (L6, `pages.block_part_dropped`), so an author sees it in `mb check` and the preview, not only on the page |
| Four `kpi_tiles` wrapped three and one, so the author added a fifth tile to even the rows | one of the four was a north-star metric, which draws two tiles wide: four tiles weighed five. The dashboard's "four across or two and two" rule turned itself off when a row held one | among four tiles a north-star tile is one tile wide and keeps its larger number | how many tiles stand in a row is one setting, `tiles: {per_row}`, read by both the dashboard's rule and the kit's, which today are two literals (L2) |

Both are layout driving content: a page changed its blocks to get the look it
asked for. A block keeps sizing by its own box, since that is the room it has;
the layout decides that box, and the block says when the box is too small.

## Decisions

### L1. A layout is a file that places parts in rows and columns

**`layouts/<name>.yml` places every part of a page, for each of three widths.**
Its file stem is its name, as with every other definition. A layout has:

- `top`: the rows above the body, in order. A row has up to three groups of parts:
  `start` (left), `middle` and `end` (right). A row that has nothing to show
  takes no line, as today.
- `body`: how the sections are laid out: whether the page or the block scrolls,
  and one to three columns.
- `below`: what stands under the body. Today only the questions.
- `settings`: options for each part (L4).
- `phone` and `tablet`: what changes below 1024 and below 640.
- `extends`: another layout this one starts from, the core's or the project's.

```yaml
# packages/layouts/standard.yml, the core's (the dashboard as #761 left it)
label: Standard page
top:
  - row: controls
    sticky: true
    start: [filters, views]
    end: [freshness, actions]
  - row: heading
    start: [title, tabs]
body:
  scroll: page
below: [questions]
settings:
  freshness: { size: icon }
  actions: { labels: auto }
tablet:
  top:
    - row: controls
      sticky: true
      start: [filters, views]
      end: [freshness, actions]
    - row: heading
      start: [title]
    - row: tabs
      start: [tabs]
  top_bar: [actions.save]
phone:
  top:
    - row: controls
      scroll: sideways
      start: [filters, views, freshness]
      end: [actions]
    - row: heading
      start: [title]
    - row: tabs
      start: [tabs]
  settings:
    actions: { labels: icons, counts: hidden }
```

`top_bar` is the one place outside the page: below 1024 the shell's top bar
already carries the page's Save (`saved/save-button.tsx`), and the layout says so
instead of the code. It takes `actions.save` and nothing else.

A page says which, or takes the project's default:

```yaml
# pages/sales/overview.yml
page: Sales overview
layout: compact      # leave it out for the default
sections: [...]
```

#### Which layout a page gets

Fifty pages should not each say `layout: compact`. A page's layout is the first
of these that names one:

1. the page's own `layout`;
2. the `layout` of the menu group in `shell.yml` that lists the page, or its
   parent for a sub page;
3. `layout` at the top of `shell.yml`, the project's default;
4. the core's `standard`.

```yaml
# shell.yml
layout: compact
groups:
  - name: Maps
    layout: fill
    pages: [stores/map, stores/footfall]
```

A page that two groups list with different layouts is refused
(`layouts.group_conflict`, naming both groups and the fix: a `layout` on the
page). `mb page list --json` gives each page's `layout` and `layout_from`:
`page`, `group:<name>`, `shell` or `core`.

Why this shape:

- **Named layouts, not layout keys on every page.** A project has three or four
  page shapes and fifty pages. A shape written once and named is changed once,
  and a page file stays a word long. This is how Martin asked for it: more
  complex files, used over and over.
- **Rows with a start, a middle and an end.** It is the shape of every toolbar in
  Material 3 and Apple's kits, and of the analytics screens we compared on Mobbin
  (Braintrust: title, filter chips and actions on one line; Plausible: filters on
  one line over the numbers; Mailchimp: a title row, then a row of fields). It
  says left and right without a width, so nothing in it breaks at a size nobody
  tried. The middle stands between the two when it fits and takes its own line
  when it does not: the rule `fill-page.css` already draws with floats, made
  general.
- **Three widths, named as people say them.** `phone` below 640, `tablet` from 640
  to 1023, `desktop` from 1024. They are Material's compact, medium and expanded
  classes at the core's own breakpoints, and the four checked widths fall in them:
  375 a phone, 768 a tablet, 1280 and 1920 a desktop. The base of the file is the
  desktop, where an author looks first. `tablet` changes the desktop, and `phone`
  changes the tablet. A `top` given at a width replaces the whole `top`, and
  `settings` merges one option at a time, so what a width says is all there is to read.
  Finer steps stay inside a part, such as the comparison dates in the period chip
  from 1280, because they are about the part's own room.
- **The widths are the window's, not the page's own.** Every other width rule of
  the app reads the window: blocks stack and tables turn to cards below 1024, the
  menu folds and the page's title moves into the top bar. If the layout read the
  page's width, a window of 1100 with the menu open would draw a tablet's rows
  over a desktop's grid of blocks. A layout's rows hold little that the menu's
  220 pixels can crowd, and the `middle` group already moves to its own line
  when it does not fit. This stops being right when the core moves its block and
  table rules to the page's width: then the layout moves with them, in one
  release.
- **The web app picks the arrangement for the width it has.** One hook reads which
  of the three widths the window is in, and the page draws that width's rows.
  Parts are the existing components, so the blocks are never drawn twice, keep
  their keys and never reload when a part moves. The other way, compiling each
  layout into CSS grid areas, cannot say "the middle takes its own line when it
  does not fit", and would make the arrangement depend on the project's CSS.
- **Every part is placed at every width.** A layout decides where the actions
  are, never whether a reader may export. `mb check` refuses a layout that leaves
  out a part at a width (`layouts.part_missing`), with the questions as the one
  exception (L4). A part with nothing to show takes no room, as today.
- **`extends`, one level.** A project layout that differs from `standard` by one
  row writes that row. A layout extends one that extends nothing, so an agent
  reads at most two files to know a page. The two files merge key by key before
  the widths are worked out: `top`, `body`, `below`, `top_bar` and each width's
  own keys come from the child where it sets them, and `settings` merges one option
  at a time. So a child that writes only a desktop `top` keeps its parent's
  `tablet` and `phone` changes, and `mb layouts show` prints the result.

### L2. Inside the body: columns, then today's grid

**The body has one to three named columns; a section names its column with one
word; inside a section the six column grid stays.**

```yaml
body:
  scroll: page          # page | block
  columns:
    - {name: main, span: 4}
    - {name: summary, span: 2, sticky: true, class: summary-panel}
```

```yaml
# a page using it
sections:
  - title: Where we stand
    in: summary
    blocks: [...]
  - title: By channel
    blocks: [...]          # no `in`: the first column
```

- **Columns are for sections, not blocks.** A section is the unit a reader folds,
  a guide links to and Present steps through, so it is the unit that moves. A
  section without `in` goes in the first column, so a page that names no column
  reads as today.
- **`span` counts the same six columns a section already has,** so `4` and `2`
  are two thirds and one third, the same steps as a block's `width`.
- **`sticky: true`** keeps a column in view while the other scrolls, under the
  sticky controls row. Only a column shorter than the window sticks; a longer one
  scrolls with the page, so nothing is out of reach.
- **Below 1024 the columns stack,** in the order the file lists them or in the
  `stack:` order a width gives: `tablet: {body: {stack: [summary, main]}}`. Below
  1024 every block is full width, as the kit's K4 says.
- **`scroll: block`** is today's fill: the body is as tall as the window left and
  the block scrolls inside. It holds one column, one section and one block of a
  kind that can draw at that size (`custom`, `map` with `places` or `draw`); the
  refusal keeps its code, `pages.fill_layout`, and now names the layout.
- **A fill layout states its top band.** What the block gets is the window less
  the rows above it. On core 0.5.21 a map page in a 1024 by 768 window began
  169 px down, flush with the menu and both far edges but under three lines: the
  title, the tabs and the filters. Martin, on that page: "we are not at full
  screen yet". A layout whose body scrolls the block says the most its rows may
  take, `body: {scroll: block, top_band: 4rem}`, with a width's own where it
  differs, and the core's `fill` says its own. Nothing measures it yet: the page
  preview draws no rows, and says so (L11). Once it does, it gives each
  width's band and the body's size in pixels, beside the layout's figure, and a
  band over the figure is the note `pages.top_band_over`, naming the rows that
  took the room. A layout wins room back by placing parts in fewer rows, never by
  leaving one out.

**Tiles per row.** How many KPI tiles stand in one row is a setting of the
layout's body, `tiles: {per_row: 4}`, default 4, from 2 to 6. A row never ends
with one tile alone: a count that does not divide leads with a whole row for its
first tile, as an odd count does today, and a north-star tile is two tiles wide
only where the row still comes out even. The dashboard's tile row and the kit's
read the same value, so a report and a dashboard agree. Where a tile would be
narrower than 10rem the row holds fewer, halving as today's rules do, so four
tiles on a phone stand two and two. A section may set its own with `tiles: {per_row: 3}`.

Inside a section nothing changes but one width. Blocks wrap in the six column grid
by `width`, and KPI blocks still share a row. `width` gains `two_thirds` (four
columns), so a trend beside a third width table needs no section of its own. That
is all a page file adds: `in` on a section, `class` on the page, a section or a
block (L3), and one more `width`.

Density stays the look's. A page that needs a denser grid is a look setting for
every page, not a page's choice, because a project with two densities reads as two
products.

### L3. One project stylesheet, guarded by `mb check`

**A project writes its own classes in real CSS in `styles.css`, at the project's
root beside `shell.yml`. A page, a section, a block, a layout's row or column, and
a part take `class: <name>`, or a list of up to three. The core serves the file to
the page and nothing else, inside a layer and a scope of its own.**

```yaml
# pages/finance/month_end.yml
sections:
  - title: Where we landed
    class: summary-panel
    blocks:
      - kpi_tiles: {metrics: [net_revenue], class: headline}
```

```css
/* styles.css */
.summary-panel {
  padding: var(--mb-space-4);
  border-radius: var(--mb-radius-card);
  background: var(--mb-sunken);
}
.headline .mb-kpi-value {
  font-size: var(--mb-type-display);
}
```

**styles.css says how a part looks. The layout says where it stands and how wide it
is. Whoever wants another shape draws the part.**

#### How it is served

`mb build` reads `styles.css`, checks it, and writes what it read into the api
image as `project.css`, wrapped by the core in a layer and a scope. The api serves
it at `/brand/project.css`, public as `look.css` and `palette.css` are:

```css
@layer theme, base, kit, components, utilities, tokens, project;
@layer base {
  /* what a sealed element keeps where a rule below would reach it (below) */
}
@layer project {
  @scope ([data-mb-page]) to ([data-mb-sealed]) {
    /* the rules of the project's styles.css, written again from what was read */
  }
}
```

- **Written again, never copied.** The served rules are printed from the parsed
  file, without its comments. So no brace, comment or escape of the file can end
  the wrap, and a browser reads nothing the check did not. `brand.json` carries the
  file's SHA-256, and an api whose file does not match it does not start.
- **A class of the project is `own-` in the page.** `summary-panel` in a page file
  and in `styles.css` is `own-summary-panel` in the markup and in the served file.
  A project's `.chip` therefore never matches the core's own `.chip`. A file never
  writes the prefix, and kit classes keep their names.
- **The layer.** The app's layers are `theme, base, kit, components, utilities,
  tokens` (`apps/web/src/styles.css`); `project` is added last. So a project rule wins
  over the kit's look of a component on an element that carries a project class,
  and that is the whole point of the file. The core's page structure (what
  sticks, what scrolls, what fills the window, what hides at a width) stays
  unlayered, and an unlayered rule beats every layer. A project therefore changes
  how a part looks and never where it is or whether it is there: that is the
  layout's file.
- **The scope.** Every rule matches only the page (`[data-mb-page]`) and what is in
  it, and never inside an element the core seals (`[data-mb-sealed]`, below). The
  page is the scope's root, which a plain selector does not match, so each served
  rule's first class says that it may stand there: `:where(:scope, :scope *)`. A selector
  written for the menu, the top bar, `:root` or `body` matches nothing.
- **Extend, not override.** Each selector must name a class the file itself
  defines (`styles.selector`), so a project cannot restyle every `.mb-kpi` on
  every page: it styles its own `headline` tiles, which are `.mb-kpi` too. Where
  a project rule sets a property that a kit class sets on the same element,
  `mb check` lists it as the note `styles.overrides_kit`, which never fails. The
  override is deliberate, and it is visible in the check and in review.
- **The content security policy does not change.** The app's policy
  (`default-src 'self'`, `script-src 'self'`) already allows a stylesheet from its
  own origin and no other. The sign-in, consent and device pages send their own
  policy, which names each stylesheet they load; `project.css` is not among them,
  so it cannot reach them even by mistake.

#### What it may say: `mb check`

The file is read by a parser that knows only the CSS below and refuses the rest,
so what it cannot prove safe never passes. It is refused, with the line, when it
breaks one of these. The value rules are the kit's own (`apps/cli/src/metrics_book/kit/checks.py`),
which already guard reports and custom blocks; here they refuse rather than warn,
since the file is new.

The list holds how a thing looks: type, colour, spacing, borders, corners, shadow, a
gradient, lists, motion and the pointer. It holds no size and nothing that
arranges boxes. Two security reviews found stylesheets made of allowed sizes and
arrangements that cut or covered "Not visible to you", so both areas left the list
(decided 23 December 2026). Each refusal's suggestion names the way that does the
job, so an agent that reaches for `display: none` or `inline-size` is sent to it.

**Allowed properties.** Values are tokens wherever a token exists (the kit's
rules below); a value with no token, such as `text-align: end`, is any value the
property takes. A length with no token has bounds: a border up to 4 px, letter
spacing from -0.03 to 0.2 em, line height from 1 to 3. `margin: auto` is no value: it
makes a box as narrow as its words, and a statement as narrow as its border.
`mb help styles` lists them all.

| Area | Properties |
|---|---|
| Type | `font-family`, `font-size`, `font-weight`, `font-style`, `font-variant-numeric`, `line-height`, `letter-spacing`, `text-transform`, `text-align`, `text-decoration*`, `text-wrap`, `white-space`, `hyphens`, `overflow-wrap` |
| Colour | `color`, `background-color`, `accent-color`, `caret-color` |
| Spacing | `padding*`, `margin*` (never negative or `auto`), `gap`, `row-gap`, `column-gap` |
| Borders and corners | `border*`, `border-radius*`, `outline*` |
| Depth | `box-shadow` (shadow tokens) |
| Background | `background-color`, and `background-image` with a `linear-gradient()` of palette roles; no `url()` |
| Lists | `list-style-type`, `list-style-position` |
| Motion | `transition*` on the properties of this table, with motion tokens |
| Cursor | `cursor` |
| Filter chips | `--mb-chip-ink`, `--mb-chip-ground`, `--mb-chip-icon-size` (below) |

**Selectors.** Every selector names a class the file defines. After it, it may
add the public hooks of the contract, kit classes, element names, the
combinators (descendant, `>`, `+`, `~`) and these states: `:hover`,
`:focus`, `:focus-visible`, `:focus-within`, `:active`, `:disabled`,
`:checked`, `:first-child`, `:last-child`, `:only-child`, `:nth-child()`,
`:nth-last-child()`, `:first-of-type`, `:last-of-type`, `:nth-of-type()`,
`:empty`, `:is()`, `:where()`, `:not()` and `:has()`. `[aria-current]`,
`[aria-selected]`, `[aria-expanded]` and `[aria-pressed]` may style the state a
control already says it is in.

**Refused, and what to use instead.**

| Refused | Why | Suggestion |
|---|---|---|
| `display: none`, `display: contents`, `visibility` | hides a part or a block | a width's `stack` or `top`, or the part's option (`counts: hidden`) |
| `position: sticky` | a second sticky thing can cover the first | `sticky: true` on the row or column |
| `position: absolute`, `fixed`, `inset*`, `z-index` | can lie over another part | a row's `start`, `middle` or `end`, or a body column |
| `inline-size`, `min-inline-size`, `max-inline-size` and `width`, `min-width`, `max-width` | says how wide a part is, and can leave its words no room | the block's `width:`, the `span` of a layout's column, or `draw:` on the block |
| `box-sizing` | changes how wide a part is | none: a box counts its padding and border already |
| `display` but `none` and `contents`, `flex*`, `grid*` | arranges what is inside a box | the layout's rows and columns, `tiles: {per_row: N}`, or `draw:` on the block |
| `order` | says where a part stands | the order in the page file, in a row's `start`, `middle` and `end`, and in `body.stack` |
| `align*`, `justify*`, `place*`, `margin: auto` | says where a part stands | `text-align` for words, a row's `start`, `middle` or `end` for a part |
| `vertical-align`, `table-layout`, `border-collapse`, `border-spacing`, `caption-side` | arranges the cells of a table | `padding` and `border`, or `draw:` on the table |
| `block-size`, `min-block-size`, `max-block-size`, `aspect-ratio` | makes a box less high than its words, which the next box then paints over. A least height does it too: it takes away the one the words give | padding; for a block that scrolls inside, the body's `scroll: block` |
| `overflow*` | cuts off what does not fit | the body's `scroll`, or the row's `scroll: sideways` |
| `opacity`, `filter`, `backdrop-filter`, `mix-blend-mode` | fades or blends text below its measured contrast | a palette role for the colour, such as `--mb-ink-muted` |
| `transform`, `translate`, `scale`, `rotate` | moves a box off where the layout put it | the layout's rows and columns |
| `clip-path`, `mask*` | hides part of a box | none: a box shows all it holds |
| `content`, a pseudo-element (`::before`, `::after`) | adds text the page does not hold | the page's `hint:`, a section `title` or the part's own option |
| `pointer-events`, `user-select` | stops a control from working | none |
| `animation*`, `@keyframes` | moves on its own | `transition` with a motion token |
| a negative margin | pulls a box over its neighbour | `gap` or the row's groups |
| `!important` (`styles.important`) | beats what the core holds for the chips and the sealed elements | none: a project class already wins over the kit |
| `calc()`, `min()`, `max()`, `clamp()` (`styles.math`) | reaches any size from a token, off the screen or down to nothing | the token itself, or a layout's rows and columns |
| a custom property of the project's own, a fallback in `var()` | carries a value past the check of the property that reads it | the value itself |
| `text-decoration: line-through`, `outline: none` | says a figure is withdrawn, or takes away where the keyboard is | none |
| `outline-width`, `outline-offset` other than the focus tokens | an outline is painted over what stands beside it | `border` or `box-shadow` |

**Other rules.**

| Rule | Code |
|---|---|
| Every value a token exists for is a token: type size, space, radius, shadow, font, weight, motion, focus | the kit's `kit.literal.*` |
| A colour is a palette role, used for a property the role allows (K1's table), so text always stands on a ground it was measured against | `palette.report.colour`, `kit.role.property` |
| The file is a regular UTF-8 file, not a link | `styles.file` |
| It is CSS this parser reads: no backslash, no rule inside a rule, every block and quote closed, and plain ASCII outside comments | `styles.syntax` |
| A value an allowed property does not take, or beyond its bounds | `styles.value`, with what it takes |
| A selector breaks the rules above, or names an id, `*` alone, another attribute or a pseudo-element | `styles.selector` |
| A project class does not start with `mb-`, the core's namespace | `styles.selector` |
| A property outside the allowed table | `styles.property`, naming the nearest allowed property |
| A property of the refused table | `styles.hides`, with that table's suggestion |
| `@import`, `@font-face`, `@layer`, `@scope`, `@namespace`, `@property`, or a `url()` anywhere | `styles.import` |
| `@media` other than `print` and the core's widths, `(width < 640px)`, `(width < 1024px)` and `(width >= 1024px)`; `@supports` and `@container` | `styles.media` |
| A `class:` in a page, section, block or layout names a class the file defines, or one of the kit's classes for a box: `mb-card`, `mb-panel`; a layout's row may also be `mb-bar` | `styles.class_unknown`, with the nearest name |
| Text stands at 4.5:1 on its ground in the project's palette, light and dark. A colour alone is measured on the page's own grounds and on each ground the file gives a box. A ground must carry the core's own inks too, unless the rule ends on one run of text and sets its colour. A ground given in a state or a width is measured with the ink the element has at rest, and an ink with the ground it has at rest. `transparent` and `none` are the page's grounds. A selector that ends in `:is()`, `:where()` or `:has()` names a box. A button, a change, a status, a chip, or whatever `*` or a state alone finds, takes both or neither. Each selector is measured by itself, so a second selector that finds the same element can still reset its ground: a follow-up | `styles.contrast`, with the role that passes |
| At most `max_bytes` (default 64 KiB, from 8 to 256 KiB), and 40 selectors and 60 declarations a rule | `styles.too_large` |

The two tables are one list in the code, `styles_properties.yml` beside the kit's
`components.yml`, so the check, `mb help styles` and the security review read the
same thing. Adding a property is a core change with a security review, and the
suggestion in a refusal says so when no option does the job.

A class the file defines and nothing uses is the warning `styles.class_unused`.

#### What it must not reach, and why

The page is the project's to style. A few things on it are the core's word to the
reader, and a stylesheet that could restyle them could make a page lie. Those are
**sealed**: the core marks each with `data-mb-sealed`, the scope stops there, and
the core gives each one values of its own for every property that inherits (colour,
font, size, letter spacing, line height, text transform and the rest), so nothing
flows in from a project class on a parent either. The build writes those values into
the served file, for each rule that sets such a property, in the lowest layer: a
value there beats an inherited one, and the element's own look still beats it. So a
page that uses no class, and a project with no file, look as they did. Under a
ground that is not one of the page's quiet ones the element also gets the surface
behind it.

A sealed element also stands over what a neighbour paints: on a page with one of the
file's classes, the served file gives it a place in front and at least the width
of its longest word.

A table needs more, since its head and first column hold still over the cells that
scroll. The build caps what a rule may take there, whatever it says: 8 px of
padding and margin on the table, its rows and the boxes round it in its block, 16 px
on a cell, 4 px on what a cell holds, the heading's size of type, and a card's corners
on the frame that cuts at its edge. A margin on the boxes round the blocks is at most
16 px. The words of the held column wrap, and in a frame under 16 rem that
column scrolls with the rest. Projects with no class on a page see none of this.

| Sealed | Why a reader relies on it |
|---|---|
| A masked value and the `masked_fields` marks | it says the reader sees a hash or nothing, not the value |
| A withheld figure (`withheld: true`) and its words | it says a number exists and is kept from this reader |
| A failed or refused block's notice, and `PageFailureNotices` | it says the page is incomplete |
| The freshness part's content | it says the numbers may be late |
| The filter line of an export | it says what the numbers are filtered to |
| The line under a page's title on a period with no complete day | it says which days the numbers are of |
| A figure's `where` words and a table's `All dates` note | they say a number is a part, not the whole |
| Dialogs and sheets: Export, a metric's sheet, the questions sheet | they are the core's controls |
| Present's controls. The sections it shows are the page's and keep their classes (L5) | they are the core's controls |

Outside the page altogether, so outside the scope: the menu, the phone's top bar,
the viewing banner of an impersonation, the sign-in, consent and device pages, the
catalog, settings and admin screens.

The parents of a sealed element are guarded by the property list: nothing in it
can hide, shrink to nothing, move over or fade a child, which is why `opacity`,
`overflow`, sizes, arrangements, `transform` and positioning are refused everywhere
and not only near sealed elements. A browser test sets every allowed property to its
extremes on every public hook and proves each sealed element is visible and at
4.5:1 or better, at the four widths in both modes. It does the same, alone and in
pairs, on a real table with a masked value and a real statement with a "Not visible to
you" line: both are inside every box that clips and on top at five points, at the
four widths. The sheets are made from `styles_properties.yml`, and a property with no
extreme fails the test.

This is a guard against mistakes and a clear line in review, not a sandbox
against a person who controls the project's repository: that person already
writes the page's metrics and descriptions. The threat model gets one entry for
it (L7).

#### The filter chips

A project may give the chips a look of its own: colour, border, radius, spacing,
font and icon size. Nothing may hide or falsify one. The host draws them, so each
filter's words stand once and no filter can be left out. `+ Filter` and Clear
filters are chips here. Three things keep it:

1. **`mb check` refuses** what hides or falsifies anywhere in the file (the table
   above).
2. **The core holds a floor the file cannot lower.** It is unlayered, so it wins
   over the project's layer whatever the selector. A chip and all it holds stay
   displayed, visible, opaque and unclipped, in its place, above what a
   neighbour paints, and as wide and high as its words need: no maximum or fixed
   size. Margin is 0, since spacing is the chip's padding and the row's gap. Line
   height is 1.5, letter spacing normal, type from 11 to 20 px (16 on a phone), and
   no line runs through the words. No pseudo-element adds text. A value keeps room
   for a few characters, and a name too long to leave it that ends in dots. The bar
   and its row stay a row as wide as the page, which is never narrower than a chip,
   and the chips start at its start at every width, so none is pushed off the
   window. The build caps padding and margin at 16 px, gaps at 8 px and type at the
   heading's size on the filters, the actions and the saved views, so a value is not
   squeezed out and a row that sticks does not fill the window.
3. **Ink and ground are two custom properties,** `--mb-chip-ink` and
   `--mb-chip-ground`, and the floor reads nothing else: `color` and a
   background on a chip do nothing. A rule that sets one of the two sets both,
   and `mb check` measures the pair at 4.5:1 or better in light and dark
   (`styles.contrast`). This one the floor cannot hold: CSS measures no contrast, so
   a pair too close is stopped by the check and the build alone, and no image is
   built with one.

The icons take `--mb-chip-icon-size`, never under 12 px. The hooks are
`[data-mb-chip]`, `[data-mb-chip-name]` and `[data-mb-chip-value]`. The browser
test of a hostile stylesheet loads the file without `mb check` and hides a chip
each way: `display`, `visibility`, `opacity`, `clip-path`, moved off the screen,
its words replaced, and `color` on `background` under 4.5. It then sets every
allowed property but the pair to the ends of its values. Each chip stays readable
with its own words.

#### What becomes a public contract

A project's CSS names things of the core, so those names get a version like the
tokens. `mb help styles` lists them at the core version the project pins:

| Name | Example | Versioned with |
|---|---|---|
| Tokens | `--mb-space-4`, `--mb-sunken` | the kit (`packages/kit`) |
| Kit classes and their part classes | `.mb-kpi`, `.mb-kpi-value`, `.mb-table`, `.mb-section-title` | the kit, from `components.yml` |
| Parts | `[data-mb-part="title"]`, `"tabs"`, `"filters"`, `"views"`, `"freshness"`, `"actions"`, `"questions"`, `"sections"` | the layout contract (`packages/layouts`) |
| Rows and columns, by the names the layout gives them | `[data-mb-row="controls"]`, `[data-mb-column="summary"]` | the project's own layout file |
| Blocks and widths | `[data-block="trend"]`, `[data-width="half"]` | the page schema |

Nothing else of the core's markup is a contract: its own class names
(`.page-head`, `.fill-bar`), its element order inside a part, and its `data-`
attributes other than these. `styles.selector` refuses them, so a core release can
rename them freely.

When a contract name changes, the core version says so as for any format change,
and `mb upgrade` rewrites the project's selectors and `class:` values from a table
of renames, with its test. A name that goes away with no replacement fails
`mb check` after the upgrade with `styles.name_retired`, naming the version that
removed it and what to use instead.

#### The kit's boxes

A `class:` may also name a kit class for a box, so a layout needs no stylesheet
for the common cases: `mb-card` (a block's surface, border and corners) and
`mb-panel` (the one grey, no border). `mb-bar`, the slim bar the fill layout uses, is
taken on a layout's row alone. It is drawn by the web app and is not a class of the
kit yet, and `mb-plain` (no surface at all) does not exist: `mb check` refuses it.
Both wait for the kit's next version.

#### What `docs/design/brand.md` says then

Its "left out on purpose" list keeps custom script and drops custom CSS, with a
pointer here: a project's own CSS lives in `styles.css` alone, under these rules,
and never in the brand. The brand stays settings, since a colour, a font or a
radius is one value for every page.

#### Why no token recipe beside it

An earlier draft let a project name token recipes in YAML for the core to compile.
Every rule the recipes enforced (tokens only, roles on their properties, no
hiding) is a rule `mb check` reads from CSS just as well, and the kit's checks
already read CSS. One file in a language agents know replaces two formats.

### L4. The parts, their options and their defaults

A part is an existing component with a name and a few options. The defaults are
what each draws today, so a layout that sets no option draws today's page. Each
part also takes `class:`.

| Part | What | Options, default first |
|---|---|---|
| `title` | the `h1`, its (?) with the hint, the subtitle and `about`; on an entity page the crumb, the name, the switcher, the status and the facts | `size: title \| heading`; `subtitle: hint \| line` (on paper it is always a line); `crumb: above \| inline`; `facts: line \| inline` (on a line, an entity page's facts fill the title's row, so tabs placed beside the title take the line under it) |
| `tabs` | the family's sub pages | none |
| `filters` | the chips, `+ Filter`, Clear or Reset filters | `period_first: true \| false` (false draws the chips as the page lists them); `name_when_stuck: true \| false` |
| `views` | the reader's saved views, Save view | none |
| `freshness` | how fresh the page's inputs are | `size: chip \| icon` (`icon` as the page draws it today: the clock or the warning alone, its words in the tip on hover and focus, the list on a press; `chip`: the clock and a word, or the warning alone when inputs are late, not drawn yet) |
| `actions` | the page's buttons: its members below | `labels: words \| icons \| auto` (`auto`: words where the bar has room); `counts: shown \| hidden` |
| `questions` | the page's questions | placed in `below`, or left out: then a sheet opened from the actions |
| `sections` | the body | placed by `body`, never in a row |

**A page's part cannot be turned off.** Every part is placed at every width, the
questions excepted. `off: true` under a part's settings is refused in the words
`shell.part_choice` uses for the navigation: what the part takes, and what to do
instead.

#### The actions are bricks

Martin's asks this week moved single buttons, and more will come. So a row places
either the group, `actions`, or any of its members:

| Member | What |
|---|---|
| `actions.save` | Save, which files the page in the reader's folders |
| `actions.usage` | how many read the page, and how many questions it has |
| `actions.alert` | Set up alert |
| `actions.export` | Export and Present |
| `actions.space` | Add to your space, on a body of one block |

Each member is placed exactly once at every width. `actions` places every member
not placed elsewhere at that width, so `start: [title, actions.save]` with
`end: [actions]` moves Save beside the title and keeps the rest where they were.
A member placed twice, or `actions` placed with every member already placed, is
`layouts.part_twice`. A member with nothing to show takes no room, as Add to your
space does on a page of many blocks. The group's options apply to every member.

**Counts may hide; controls may not.** `counts: hidden` takes the usage member's
two counts off at a width, as a phone does today: they are figures about the
page, and the page reads the same without them. Every control (Save, Set up
alert, Export, Add to your space, the filters, the tabs) stays reachable.

The first build slice draws the group from data; the members follow in the
slice after it. The format allows them from the start, so no layout file
changes when they arrive.

A row has its own options: `sticky: false | true`, `scroll: wrap | sideways` (the
phone's strip), and `class`. Only one row sticks.

These stay the core's and no layout changes them: the shell (the menu, the
phone's top bar and the viewing banner), the failure notices above the body, the
dialog layer, the guide's reading layout (L9), and what each part draws inside
itself. A part's options are for where it stands; what it shows is the page's
data, as now.

### L5. Other clients and exports

- **The page answer carries the layout, resolved, and the classes.** `layout`
  stays the name, so a client reading `"fill"` keeps working. A new field,
  `layout_definition`, holds the layout with `extends` applied, the three widths
  written out, and each row's, column's and part's `class`. It uses the file's
  words, `settings` and `period_first`; a client that read `parts` and
  `filters.order` reads the new keys, which the release notes say. Each section and
  block keeps the `class` its file gives. `mb build` resolves it into the page
  catalog as it resolves `finest_grain`, so the api reads no project file and the
  browser reads no core file.
- **The shell answer names the stylesheet:** `styles: {url, digest}`, the url
  `/brand/project.css?v=` and the digest's first 16 characters, or nothing when the
  project has none. `brand.json` carries the same two for the renderer, which reads
  no shell. The digest rides on the same
  deploy version every `/api/v1` answer carries, so an open tab learns of a new
  stylesheet at its next request and swaps the one `<link>` without a reload, as
  it refreshes the menu. The digest in the url means no cache holds the old file.
  Another client may load it, put `own-` before a project's class, and set the same `data-mb-page`, `data-mb-part`, `data-mb-row`, `data-mb-column`,
  `data-block` and `data-width` attributes, or ignore it; a page reads the same
  without it.
- **Previews, PDF and PowerPoint** are drawn by the renderer from the web app, so
  they load the stylesheet as the screen does. Its `@media print` rules apply on
  paper. Paper keeps its own order: the logo, the title, the subtitle as a line,
  the filter line, then the sections in file order with their widths; columns
  flatten in file order. A layout's rows describe a screen and its controls, which
  paper has none of.
- **Present** loads the stylesheet and steps through sections as today, with no
  rows.
- **Markdown and `get_page`** are text in file order, as today, and carry no
  class. `get_page` names the layout in its front matter, so an agent knows which
  file to change.
- **A block in a person's space** draws the block alone, with its `class`, so it
  loads the stylesheet.
- **A `custom` block's frame does not get it.** The frame is anfra's sandboxed
  document with an opaque origin, and its script already has the kit, the look
  and its own CSS from `blocks/*.js`, checked by the same kit rules. The block's
  `class` styles the box around the frame. This stops being right when projects
  repeat the same CSS across block scripts.
- **HTML reports** keep their own CSS, as now.
- **Phones and tablets** get the layout's `phone` and `tablet` arrangements and
  the stylesheet's width rules. Below 1024 a table is still cards and the shell's
  top bar still names the section; those are the shell's and the table's rules.
  What the top bar carries for the page is the layout's `top_bar`.

### L6. The agent's interface

Files are the interface; commands are a faster way to read and write them.

| Command | Does |
|---|---|
| `mb layouts --json` | each layout, the core's and the project's, with its source, what it extends and how many pages use it |
| `mb layouts show NAME --json` | the layout resolved, the three widths written out, each part's options with its default marked |
| `mb layouts new NAME --extends CORE [--dry-run]` | writes `layouts/NAME.yml` with `extends` and nothing else, so it starts as a change of one row and keeps the core's later fixes. It is not `copy`: `mb shell template copy` makes a copy that stops getting them |
| `mb page preview PATH --width N` | the page's title and sections as the dev stack draws them at that width, one of the preview job's: 375, 768, 1280 or 1920. It draws no rows of filters, tabs and buttons and no columns, so it measures no top band; its text and its JSON (`not_drawn`) say so |
| `mb shell parts` | each part a project can choose, the pages' layouts among them: which there are, and what each page uses |
| `mb styles --json` | each class the stylesheet defines, where it is used, and the `styles.overrides_kit` notes |
| `mb help styles` | the rules of L3 and the contract names at the pinned core version |
| `mb page list --json` | gains each page's `layout` and `layout_from` (`page`, `group:<name>`, `shell` or `core`) |

A layout's and a class's look are proved on a real render: the dev stack, as
`mb help preview` says (`mb dev up`, then every touched screen at the four
widths, light and dark). There are no wireframes from the files alone: a second
renderer can disagree with the app.

`mb check` refuses, each with `code`, `field`, the value, the rule and a
`suggestion` that passes (the stylesheet's codes are in L3):

| Code | Refuses | Suggestion |
|---|---|---|
| `layouts.unknown` | a page's `layout` that no file declares | the nearest name |
| `layouts.part_unknown` | a part name that is not one of L4's | the nearest part |
| `layouts.part_missing` | a width where a part is not placed (the questions excepted) | the row to add it to |
| `layouts.part_twice` | a part placed twice at one width | the place to keep |
| `layouts.option` | an option a part does not have, or a value it does not take | the options and their values |
| `shell.part_choice` | `off` under a part's settings | what the part takes instead |
| `layouts.sticky_twice` | two sticky rows | which to keep |
| `layouts.extends` | `extends` that names nothing, or a layout that extends another | the core layout to extend |
| `layouts.column_unknown` | a section's `in` that the page's layout has no column for | the columns it has |
| `layouts.span` | columns whose spans are not 6 together | spans that are |
| `layouts.group_conflict` | a page that two menu groups list with different layouts | a `layout` on the page |
| `layouts.top_bar` | `top_bar` at the desktop, or holding anything but `actions.save` | the row to place it in |
| `pages.block_part_dropped` (note) | a block that, at a width this page's layout gives it, leaves out a part: a waterfall's chart under 35rem, a map's list under its width | names the block, the width and the part, and the wider place that keeps it; a note, which never fails the check |
| `pages.top_band_over` (note, not shown until the preview draws rows, L11) | a fill page whose rows above the block, as the preview measures them, take more than the layout's `top_band` at a width | names the width, the measured band, the figure and the rows; a note |
| `layouts.limit` | more than a limit (L7) allows | the setting that raises it, within its bound |
| `pages.fill_layout` (exists) | a page whose layout scrolls the block and does not hold one block that can fill | now names the layout |

A layout a page uses is checked at every width it would be drawn at. `--dry-run`
on `new` prints the new file as a diff.

`mb help layouts` and the project's managed `AGENTS.md` block get this, in the
house's words:

> A page's shape is a layout: `layout: <name>` in the page file, from
> `layouts/<name>.yml` or the core's `standard` and `fill`. A layout puts the
> title, tabs, filters, saved views, freshness, actions and questions in rows
> above the sections, and the sections in one to three columns, for the desktop,
> `tablet` (below 1024) and `phone` (below 640). Start from
> `mb layouts new <name> --extends standard`, change only what differs, and look
> with `mb page preview <path> --width <px>`. A section goes in a column with
> `in: <column>`. A look of your own is a class in `styles.css`, given with
> `class: <name>` on a page, section, block, row, column or part: tokens for every
> value, your own class in every selector, and nothing that hides, moves over,
> fades, sizes or arranges what is on the page. `mb help styles` lists the core names you may target.
> Every part stays on the page at every width: a layout decides where a reader
> finds Export, never whether.

### L7. Safety and limits

- **A layout is closed data.** Its names match `^[a-z][a-z0-9_-]{0,31}$`; the only
  text it holds is its `label`, which only the CLI shows. Nothing in it becomes
  markup or script.
- **The stylesheet is the one place a project writes CSS,** and `mb check` and
  `mb build` both refuse it on any rule of L3, so a stylesheet that fails never
  reaches an image. The api serves the copy the build checked, wrapped in the
  core's layer and scope.
- **It cannot reach data or the network.** No `url()`, no `@import` and no
  attribute selector outside the public hooks, so no rule can fetch anything or
  read a value out of the page, and the policy allows no other origin anyway.
- **It cannot hide or fake a control or a warning.** Every part is placed at every
  width; the property list has nothing that hides, covers, moves, fades, sizes or
  arranges; no
  pseudo-element can add text; and what a reader relies on is sealed (L3).
- **Limits are settings** under `layouts:` and `styles:` in `conventions.yml`,
  each with a default and bounds: `max_layouts` 20 (1 to 50), `max_rows` 4 (1 to
  6), `max_columns` 3 (1 to 3) and `max_classes` per element 3 (1 to 3) under
  `layouts:`, and `max_bytes` 64 KiB (8 to 256 KiB) under `styles:`.
- **Threat model.** `docs/security/threat_model.md` gets an entry under the
  project's files: a project now ships CSS that the signed in web app loads on
  pages. What it may do (colour, frame and space page content), what it
  cannot (load anything, read anything, reach the shell, the sign-in pages or a
  sealed element, hide a control), what enforces it (`mb check` at check and
  build, the layer, the scope, the seals, the unchanged policy), and what is left:
  a person who controls the project's repository can still make a page ugly or
  misleading in its layout, which review of that repository is for. The page API
  gains fields that carry names a reader could already see in the page's markup.

### L8. Migration

Nothing for an existing project to do. A page without `layout` is drawn by the
core's `standard`, and `layout: fill` names the core's `fill`, which is the same
key with the same meaning. A project without `styles.css` loads none. `mb upgrade`
writes nothing for this change.

The schema's `layout` widens from the one value `fill` to any layout name. A
project that copies a core layout owns the copy. When the core changes the
original, `mb check` adds the note `layouts.core_changed` with the current
digest, as it does for a replaced guide (`reviewed:`); the note never fails. When
a contract name of L3 changes, `mb upgrade` rewrites it (L3).

### L9. Not in this spec

- **New components.** A freshness chip with a tooltip, a list that follows a map,
  a hero figure: each is built once in the core and then becomes a part or a
  block option.
- **What a block does inside itself,** such as where a map opens.
- **The shell**: the menu, the top bar, the sign-in page. They change through the
  look's settings.
- **A guide's reading layout** (the article column and On this page). It becomes a
  third core layout, `guide`, in a later slice, once the two dashboard layouts
  have proved the format.
- **HTML reports and `custom` block frames,** which have their own CSS.
- **Per page overrides of a layout.** A page that needs a different arrangement
  names a different layout.
- **Script, and CSS anywhere but `styles.css`.**

### L10. Later: a filter bar a project draws itself

Its own step after the slices above, not to be built before it is asked for. A
project's script draws the bar in a sandboxed frame, chosen with
`parts.filters.template` in `shell.yml`, as the navigation's is. A layout still
says where it stands. Two things differ from the navigation:

1. **The host says the truth itself.** It cannot see what a frame drew, so no
   check can stop a drawing leaving out an active filter or wording it wrongly.
   While a project's bar stands, the host draws its own line of the applied
   filters beside it, in the words of an export's filter line. Those words then
   stand twice. Ours needs no line, since the chips are the line.
2. **The drawing draws the chips only.** The value lists, the date choices and
   `+ Filter` stay ours and open on a press, as search does from the
   navigation. Whole value lists never enter a frame, which can send out what it
   knows in host names. The chosen values do, and the threat model says so.

It needs a contract and its rules file (`packages/parts/filters.yml`), the
navigation's frame made general, a height that follows the drawing since the bar
wraps, rules in the preview, `mb shell template new`, checks, the threat model
and a security review.

### L11. Follow-ups

- **The top band is not measured.** The page preview draws the title and the
  sections and does not read `shell.yml`, so it knows no filters, tabs or buttons and
  has no rows to measure. `body.top_band` is therefore a figure nobody checks, and
  `pages.top_band_over` never shows. `mb page preview` says so in its text and as
  `not_drawn` in its JSON. Drawing the rows means the preview's account reads the
  shell, which is a change of what it may read and needs a security review.
- **Contrast is not combined across two selectors.** `mb check` measures what the
  rules of one selector set. These two rules pass, and the title is green on green:

  ```css
  .toned h1 { color: var(--mb-accent-ink); background: var(--mb-accent); }
  .whole h1 { color: var(--mb-accent); }
  ```

  A hostile stylesheet drawn in review shows the effect on a whole page. It was loaded
  with no check, and these rules of it leave the title and the tabs close to
  unreadable on a green row, while the chips and the sealed words stay readable:

  ```css
  .whole { color: var(--mb-surface); font-size: var(--mb-type-chart); text-transform: uppercase; }
  .toned, .summary-panel { background: var(--mb-accent); color: var(--mb-accent); }
  .headline { background: var(--mb-ink); }
  ```

  The check refuses these as written, since each is wrong by itself. To close the gap
  it would have to know which selectors can find the same element.

## Four layouts, with the page each draws

### 1. Today's standard page

The core's `standard`, as in L1: the dashboard as #761 left it. The filters
first, with the freshness and the actions at their end; then the title with the
tabs beside it. Below 1024 the title and Save stand in the shell's top bar and
the tabs take a line of their own; on a phone the filters scroll sideways and the
other actions stay at the strip's end, as icons. No stylesheet.

```
1280                                                     375
+-------------------------------------------------------+ +----------------------+
|                                                       | | = Sales overview Save| <- shell top bar
|(Last 30 days)(vs last year)(Market) +Filter  o S A E  | |(30 days)(vs LY)(> A E| <- sideways
| Sales overview (?)   Overview | By country | Channels | | Overview | By countr |
| ----------------------------------------------------- | | [tile] [tile]        |
| [tile] [tile] [tile] [tile]                           | | [tile] [tile]        |
| [trend                          ] [table             ]| | [trend]              |
| Questions                                             | | Questions            |
+-------------------------------------------------------+ +----------------------+
```

### 2. One block fills the window: a map and its list

The core's `fill`, and the page that uses it. The bar's look is the kit's own
class, `mb-bar`, which the core's layouts may use and a project's may too.

```yaml
# packages/layouts/fill.yml, the core's
label: One block fills the window
top:
  - row: bar
    class: mb-bar
    start: [title, tabs]
    middle: [filters, views, freshness]
    end: [actions]
body:
  scroll: block
  top_band: 4rem
below: []
settings:
  title: { size: heading, crumb: inline, facts: inline }
  filters: { period_first: false, name_when_stuck: false }
  freshness: { size: icon }
tablet:
  top_bar: [actions.save]
phone:
  body:
    top_band: 10rem
  top:
    - row: bar
      class: mb-bar
      start: [title]
      end: [actions]
    - row: tabs
      class: mb-bar
      start: [tabs]
    - row: controls
      class: mb-bar
      scroll: sideways
      start: [filters, views, freshness]
  settings:
    actions: { labels: icons, counts: hidden }
```

A tablet keeps the desktop's bar: today's floats take their room from a 40rem
container, which a tablet's page is. Below 640 the three rows share the bar's
ground: rows of `mb-bar` that stand together draw as one bar with one rule under
it.

```yaml
# pages/stores/map.yml
page: Store map
layout: fill
filters: [period, compare, {name: market, show: always}]
sections:
  - blocks:
      - map: {points: stores.location_id, latitude: stores.latitude, longitude: stores.longitude, places: [{name: Lisbon, bounds: {west: -9.25, south: 38.68, east: -9.08, north: 38.80}}], metrics: [number_of_orders]}
```

No `below`: the questions open in a sheet from the actions.

```
1280                                                     375
+-------------------------------------------------------+ +----------------------+
| Store map | Footfall [Period][Market]    Save Export | | = Metrics Book  Save |
|                                                       | | Store map      Al Ex |
|-------------------------------------------------------| | Map | Footfall       |
|                                  | Stores      Search | | [Period][Market] >   |
|            street map            | Baixa       1,240  | |----------------------|
|                                  | Belem         980  | |      street map      |
|                                  | ...                | |  [list sheet  ^]     |
+-------------------------------------------------------+ +----------------------+
```

### 3. A compact header: title and tabs on one row, actions in the filter row

#761 moved the actions into the filter row and the tabs beside the title, which
is now the core's `standard`. Before #761 it would have been this project file:
the layout moves the parts, and one class gives the controls row a quiet ground.
Below 1024 the tabs take the line under the title and Save stays in the shell's
top bar (from `standard`); on a phone the chips scroll sideways and the other
actions stay at the row's end.

```yaml
# layouts/compact.yml
label: Compact header
extends: standard
top:
  - row: controls
    sticky: true
    class: quiet-row
    start: [filters, views]
    end: [freshness, actions]
  - row: heading
    start: [title, tabs]
settings:
  freshness: {size: chip}
  actions: {labels: auto}
tablet:
  top:
    - row: controls
      sticky: true
      class: quiet-row
      start: [filters, views]
      end: [freshness, actions]
    - row: heading
      start: [title]
    - row: tabs
      start: [tabs]
phone:
  top:
    - row: controls
      class: quiet-row
      scroll: sideways
      start: [filters, views, freshness]
      end: [actions]
    - row: heading
      start: [title]
    - row: tabs
      start: [tabs]
  settings:
    actions: {counts: hidden}
```

```css
/* styles.css */
.quiet-row {
  padding-block: var(--mb-space-2);
  background-color: var(--mb-sunken);
  border-radius: var(--mb-radius-control);
}
@media (width < 640px) {
  .quiet-row {
    border-radius: 0;
  }
}
```

```
1280                                                     375
+-------------------------------------------------------+ +----------------------+
|(Last 30 days)(vs LY)(Market) +Filter     o  S  A  E   | | = Metrics Book  Save |
| Sales overview (?)   Overview | Channels | Products   | |(30 days)(vs LY)(o A E|
| ----------------------------------------------------- | | Sales overview (?)   |
|                                                       | | Overview | Channels  |
| [tile] [tile] [tile] [tile]                           | | [tile] [tile]        |
| [trend                                               ]| | [trend]              |
+-------------------------------------------------------+ +----------------------+
```

### 4. A report with a summary beside it

One layout of a project's own, to show the range: the answer stays in view on the
right while the reader works down the detail, on a panel, with its headline
figures drawn a size larger.

```yaml
# layouts/summary_side.yml
label: Detail with a summary beside it
extends: standard
body:
  scroll: page
  columns:
    - {name: main, span: 4}
    - {name: summary, span: 2, sticky: true, class: summary-panel}
tablet:
  body: {stack: [summary, main]}
```

```yaml
# pages/finance/month_end.yml
page: Month end
layout: summary_side
sections:
  - title: Where we landed
    in: summary
    blocks:
      - kpi_tiles: {metrics: [net_revenue, gross_margin_rate], class: headline}
  - title: By market
    blocks:
      - table: {rows: dim_markets.market_name, columns: [net_revenue, gross_margin_rate]}
  - title: Over the year
    blocks:
      - trend: {metrics: [net_revenue], width: two_thirds}
      - kpi_tiles: {metrics: [number_of_orders], width: third}
```

```css
/* styles.css */
.summary-panel {
  padding: var(--mb-space-4);
  border-radius: var(--mb-radius-card);
  background-color: var(--mb-sunken);
}
.headline .mb-kpi-value {
  font-size: var(--mb-type-display);
}
```

```
1280                                                     375
+-------------------------------------------------------+ +----------------------+
| [Last month] [vs last year] [Market] +Filter    Fresh | | [Last month][vs LY] >|
| Month end (?)                   Save  Alert  Export   | | Month end (?)    A E |
| ------------------------------------------------------| |+--------------------+|
| By market                          |+Where we landed+| || Where we landed    ||
| [table                           ] || NET REVENUE    || || NET REV   MARGIN   ||
|                                    || MARGIN RATE    || |+--------------------+|
| Over the year                      |+(stays in view)-+| | By market            |
| [trend                ] [tiles   ] |                  | | [card per market]    |
+-------------------------------------------------------+ | Over the year ...    |
                                                          +----------------------+
```

## Build, in slices

Each slice is its own commit on `feature/apps`, and each changes nothing a
reader sees until the slice that says so. Slices 1, 3 and 4 are built. Slice 2 is
built in part: `mb-bar` in the kit is not. Slice 5 is built but for one thing:
the page preview does not draw a layout's rows, so the top band it is to measure
is not measured yet, and the command says so (L11). Of slice 4, the contract list has no version and
`styles.name_retired` no code, since no name has gone away yet. **The order from
here is: the rest of 2 and 5.**

1. **The core's layouts as data.** `standard` and `fill` as files in a new
   `packages/layouts`, as #761 left the pages, copied into the CLI's assets with a
   test that they match, as the kit's `components.yml` is. `mb build` resolves the
   page's layout into the page catalog as `layout_definition`, the three widths
   written out, and the api serves it with the page. Every `page.layout === "fill"`
   branch of the web app becomes a read of that definition: where the filters,
   the actions, the tabs and the questions stand, whether the body scrolls the
   block, and the filters' order. The markup follows the desktop's arrangement and
   the stylesheet still draws the narrower widths, so nothing a reader sees
   changes. Proof: the page tests, and screenshots before and after through a real
   stack. Security review: the page API.
2. **The rows drawn per width.** One hook reads the window's width and the page
   draws that width's rows, each part in a slot with the public hooks
   (`data-mb-page`, `data-mb-part`, `data-mb-row`, `data-mb-column`) and the seals. The fill
   bar's look moves into the kit as `mb-bar`, and its rule that the middle stands
   between the start and the end when it fits, else on its own line, becomes the
   rule of every row. Proof:
   screenshots before and after through a real stack, at the four widths, light
   and dark, on a standard page, an entity page with tabs and a fill page; the
   pixel difference is zero or explained.
3. **The project's layouts and `mb check`.** The schema of `layouts/*.yml`,
   `extends`, the project default in `shell.yml` and its groups, the actions'
   members, the layout refusals of L6, the limits of L7, `mb build` resolving a
   project's layouts into the page catalog, `in`, `class` and `two_thirds` in the
   page schema, `tiles: {per_row}` with both tile rules reading it, and the note
   `pages.block_part_dropped`.
4. **The project stylesheet.** The parser and the rules of L3 in `mb check` and
   `mb build`, the filter chips' floor and hooks, the served `/brand/project.css` in its layer and scope, the shell
   answer's `styles`, the contract list and its version, the sealed elements'
   inherited values, the browser test of a hostile stylesheet, and
   `docs/design/brand.md`, which then says custom CSS lives in `styles.css` alone,
   under these rules, and nowhere in the brand. Security review and the threat
   model entry.
5. **The commands.** `mb layouts`, `show`, `new`, the layouts in
   `mb shell parts`, `--width` on `mb page preview`, and the measured top band
   of L2 (`body.top_band` and `pages.top_band_over`). The preview measures it
   once it draws the rows of the width (L11). `mb styles` and
   `mb help styles` came with slice 4.
6. **The docs.** `mb help layouts`, the managed `AGENTS.md` block, the docs site's
   pages guide, `docs/decisions/pages.md` (One block can fill the window becomes one
   paragraph pointing here), and `layouts.core_changed`.
7. **A guide's reading layout** as the core's `guide`, when it is asked for.

### Notes for the later slices

- **The public hooks carry `mb`:** `data-mb-page`, `data-mb-part`,
  `data-mb-row` and `data-mb-sealed`, since tables already use `data-part` and
  `data-row`.
- **`mb-bar` on a page that scrolls is not one slim bar.** Make it work or
  refuse it.

## Decisions settled in review

Agreed with Martin and the coordinating session on 18 December 2026:

- The arrangement is picked by the web app for its width, not compiled into CSS
  grid areas (L1).
- Every control at every width; a layout moves it and never takes it away (L1,
  L4).
- Three widths, phone, tablet and desktop; #761's 1536 stays inside the actions
  as `labels: auto` (L1).
- `two_thirds` is the one new block width (L2).
- Sections, not blocks, go in columns (L2).
- A project stylesheet of its own classes, in place of token recipes (L3, from
  Martin).

Decided 23 December 2026:

- A layout says where a part stands, and `parts:` in `shell.yml` who draws it,
  so a layout's options are `settings:`.
- `period_first: true | false` replaces the filters' `order`.
- `mb layouts new NAME --extends CORE`, not `copy`.
- No wireframes: a layout is looked at with `mb page preview --width`.
- styles.css says how a part looks. The layout says where it stands and how wide it
  is. Whoever wants another shape draws the part. So no size and no arrangement (L3).
- The filter chips take a project's CSS, over a floor that keeps them readable
  (L3). A bar a project draws comes later, as L10 says.

## Open decisions, with the recommendation

1. **The stylesheet's layer sits above the kit and below the core's structure.**
   Recommended (L3): a project class may restyle a component's look, deliberately
   and listed by `styles.overrides_kit`, and never where a part is or whether it
   shows. The other way, a layer below the kit, would make every project rule lose
   to the kit and the file mostly useless.
2. **An allow list of properties, not a block list.** Recommended (L3): a new CSS
   property that can hide something is refused until someone adds it on purpose.
   The cost is that a project asks for a property now and then.
3. **The `custom` block frame does not get the stylesheet.** Recommended (L5): its
   script has its own checked CSS, and the frame's sandbox stays as it is.
4. **The widths read the window, not the page's own width.** Recommended (L1):
   every other width rule of the app reads the window, and a layout that read the
   page would disagree with the blocks under it.
5. **The project's default layout is one key in `shell.yml`, and a menu group
   may set its own.** Recommended (L1): the menu groups are how a project already
   says which pages belong together, and the page's own key still wins.
6. **Counts may hide at a width; controls may not.** Recommended (L4): the usage
   and questions counts are figures about the page, which a phone leaves out
   today.
