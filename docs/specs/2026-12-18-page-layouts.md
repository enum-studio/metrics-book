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

Read on `main` at 701a90f8, with #761 (filter row actions) open. The page shell is
`apps/web/src/pages/page.tsx` and `content.tsx`; its CSS is `page-head.css`,
`dashboard.css` and `fill-page.css`.

### The parts

| Part | What it draws | Where it is decided |
|---|---|---|
| Title | the `h1`, the (?) that opens the hint, the subtitle and `about`; on an entity page the page's name above as a crumb, the entity's name, its switcher, its status chip and `header:` facts | `content.tsx` (`PageTitle`, `EntityHead`), `page-head.tsx` |
| Subtitle | its own line on paper, a slide and a preview; behind the (?) on screen | `content.tsx` (`folded`) |
| Tabs | the family's sub pages | `page-tabs.tsx`, placed by `content.tsx` |
| Filters | period and comparison chips, dimension chips, `+ Filter`, Clear or Reset filters, the page's name once the bar is stuck | `filter-bar.tsx` |
| Saved views | the reader's views and Save view | `views.tsx`, passed into the filter bar |
| Freshness | the pill that says how fresh the inputs are | `freshness.tsx`, passed as the bar's `trailing` |
| Actions | Save and the usage chip (`ResourceMeta`), Set up alert, Export and Present, and on a fill page Add to your space | `page.tsx` (`page-actions`) |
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
| Freshness ends the filter bar | `trailing` | `page.tsx` |
| Actions share the title's line, else take the next | flex wrap | `page-head.css` (`.page-head`) |
| Below 640 actions are icons beside the title | grid of two columns | `page-head.css` |
| Below 640 the usage chip and the questions count hide | | `page-head.css` |
| Tabs stand on their own line under the title | | `content.tsx`: `{!fill && tabs}` |
| A fill page's bar: title and tabs left, buttons right, controls between when they fit, else a line of their own | floats from a 40rem container | `fill-page.css` |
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
| 3 | Filters above the page heading (#735) | the order of `controls` and `<header>` in `content.tsx`, the period first order and the dates in `filter-bar.tsx`, 42 lines of `dashboard.css` | Yes: the order of two rows, and `filters: {order: period_first}` |
| 4 | Actions and freshness move into the filter row, `+ Filter` back (#761) | `page.tsx` (88 lines), `dashboard.css` (77), `page-head.css` (39), the freshness chip | Mostly. Moving the actions and the freshness into the controls row, and icons below a width, are a row and a part option. The new chip and its tooltip are a component, built once in the core. `+ Filter` was a page's `filters:` list, already project data |
| 5 | A shorter header, title and tabs on one row (with #761) | `page-head.css` | Yes: `start: [title, tabs]` |
| 6 | A map with a list beside it | the list over the map is inside the map block (`city.tsx`, `sheet.tsx`), with `layout: fill` | Partly. A table beside a map is a body with two columns. A list that follows what the map shows is the block's own behaviour |

Four of the six become a project change. The other two each needed a part to
behave in a new way, which this spec keeps in the core on purpose: that is where
it is tested once for every project.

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
- `parts`: options for each part (L4).
- `phone` and `tablet`: what changes below 1024 and below 640.
- `extends`: another layout this one starts from, the core's or the project's.

```yaml
# layouts/standard.yml, as the core ships it (today's dashboard, before #761)
label: Standard page
top:
  - row: controls
    sticky: true
    start: [filters, views]
    end: [freshness]
  - row: heading
    start: [title]
    end: [actions]
  - row: tabs
    start: [tabs]
body:
  scroll: page
below: [questions]
phone:
  top:
    - row: controls
      scroll: sideways
      start: [filters, views, freshness]
    - row: heading
      start: [title]
      end: [actions]
    - row: tabs
      start: [tabs]
  parts:
    actions: {labels: icons, usage: hidden}
```

A page says only which:

```yaml
# pages/sales/overview.yml
page: Sales overview
layout: compact      # leave it out for `standard`
sections: [...]
```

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
  `parts` merges one part at a time, so what a width says is all there is to read.
  Finer steps stay inside a part, such as the comparison dates in the period chip
  from 1280, because they are about the part's own room.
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
  reads at most two files to know a page.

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

#### How it is served

`mb build` copies `styles.css` into the api image. The api serves it at
`/brand/project.css`, wrapped by the core in a layer and a scope, as `look.css` and
`palette.css` are served from `/brand/`:

```css
@layer project {
  @scope ([data-mb-page]) to ([data-mb-sealed]) {
    /* the project's styles.css, unchanged */
  }
}
```

- **The layer.** The app's layers are `theme, base, kit, components, utilities`
  (`apps/web/src/styles.css`); `project` is added last. So a project rule wins
  over the kit's look of a component on an element that carries a project class,
  and that is the whole point of the file. The core's page structure (what
  sticks, what scrolls, what fills the window, what hides at a width) stays
  unlayered, and an unlayered rule beats every layer. A project therefore changes
  how a part looks and never where it is or whether it is there: that is the
  layout's file.
- **The scope.** Every rule matches only inside the page (`[data-mb-page]`), and
  never inside an element the core seals (`[data-mb-sealed]`, below). A selector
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

The file is read with a CSS parser and refused, with the line, when it breaks one
of these. The value rules are the kit's own (`apps/cli/src/metrics_book/kit/checks.py`),
which already guard reports and custom blocks; here they refuse rather than warn,
since the file is new.

| Rule | Code |
|---|---|
| Every value a token exists for is a token: type size, space, radius, shadow, font, weight, motion, focus | the kit's `kit.literal.*` |
| A colour is a palette role, used for a property the role allows (K1's table), so text always stands on a ground it was measured against | `palette.report.colour`, `kit.role.property` |
| Every selector names a class the file defines; it may add the public hooks of L3's contract, kit classes and element names after it, and the states `:hover`, `:focus-visible`, `:active`, `:first-child`, `:last-child`, `:nth-child()`, `:is()`, `:where()`, `:not()` and `:has()` | `styles.selector` |
| No id, no `*` alone, no attribute other than the public hooks, no pseudo-element | `styles.selector` |
| A project class does not start with `mb-`, the core's namespace | `styles.selector` |
| Only the properties that colour, frame, space, size and arrange a box in its flow: `color`, `background-color`, `border*`, `border-radius`, `box-shadow`, `outline*`, `padding*`, `margin*`, `gap`, `font-size`, `font-weight`, `font-family`, `line-height`, `letter-spacing`, `text-transform`, `text-align`, `font-variant-numeric`, `display` (not `none`), `flex*`, `grid*`, `align*`, `justify*`, `place*`, `order`, `min-inline-size`, `max-inline-size`, `min-block-size`, `inline-size`, `aspect-ratio`, `transition` with motion tokens | `styles.property` |
| Nothing that hides or covers: `display: none`, `visibility`, `opacity`, `filter`, `clip-path`, `mask`, `transform`, `position` other than `relative`, `z-index`, `overflow`, `block-size`, `max-block-size`, `content`, `pointer-events` | `styles.hides` |
| No `@import`, `@font-face`, `@layer`, `@scope`, `@namespace`, `@property`, and no `url()` at all | `styles.import` |
| `@media` only for `print` and the core's widths: `(width < 640px)`, `(width < 1024px)`, `(width >= 1024px)`; `@supports` and `@container` are refused | `styles.media` |
| A `class:` in a page, section, block or layout names a class the file defines | `styles.class_unknown`, with the nearest name |
| At most `max_bytes` (default 64 KiB, from 8 to 256 KiB) | `styles.too_large` |

A class the file defines and nothing uses is the warning `styles.class_unused`.

#### What it must not reach, and why

The page is the project's to style. A few things on it are the core's word to the
reader, and a stylesheet that could restyle them could make a page lie. Those are
**sealed**: the core marks each with `data-mb-sealed`, the scope stops there, and
the core gives each one unlayered values for every property that inherits (colour,
font, size, letter spacing, line height, text transform), so nothing flows in from
a project class on a parent either.

| Sealed | Why a reader relies on it |
|---|---|
| A masked value and the `masked_fields` marks | it says the reader sees a hash or nothing, not the value |
| A withheld figure (`withheld: true`) and its words | it says a number exists and is kept from this reader |
| A failed or refused block's notice, and `PageFailureNotices` | it says the page is incomplete |
| The freshness part's content | it says the numbers may be late |
| The filter chips, `+ Filter` and the filter line of an export | they say what the numbers are filtered to; the row around them is styleable, the chips are not |
| A figure's `where` words and a table's `All dates` note | they say a number is a part, not the whole |
| Dialogs and sheets: Export, Present, a metric's sheet, the questions sheet | they are the core's controls |

Outside the page altogether, so outside the scope: the menu, the phone's top bar,
the viewing banner of an impersonation, the sign-in, consent and device pages, the
catalog, settings and admin screens.

The parents of a sealed element are guarded by the property list: nothing in it
can hide, shrink to nothing, move over or fade a child, which is why `opacity`,
`overflow`, `block-size`, `transform` and positioning are refused everywhere and
not only near sealed elements. A browser test loads a stylesheet that sets every
allowed property to its extreme on every public hook and proves each sealed
element is visible, at its own size and at 4.5:1 or better, at the four widths in
both modes.

This is a guard against mistakes and a clear line in review, not a sandbox
against a person who controls the project's repository: that person already
writes the page's metrics and descriptions. The threat model gets one entry for
it (L7).

#### What becomes a public contract

A project's CSS names things of the core, so those names get a version like the
tokens. `mb help styles` lists them at the core version the project pins:

| Name | Example | Versioned with |
|---|---|---|
| Tokens | `--mb-space-4`, `--mb-sunken` | the kit (`packages/kit`) |
| Kit classes and their part classes | `.mb-kpi`, `.mb-kpi-value`, `.mb-table`, `.mb-section-title` | the kit, from `components.yml` |
| Parts | `[data-part="title"]`, `"tabs"`, `"filters"`, `"views"`, `"freshness"`, `"actions"`, `"questions"`, `"sections"` | the layout contract (`packages/layouts`) |
| Rows and columns, by the names the layout gives them | `[data-row="controls"]`, `[data-column="summary"]` | the project's own layout file |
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
| `title` | the `h1`, its (?) with the hint, the subtitle and `about`; on an entity page the crumb, the name, the switcher, the status and the facts | `size: title \| heading`; `subtitle: hint \| line` (on paper it is always a line); `crumb: above \| inline`; `facts: line \| inline` |
| `tabs` | the family's sub pages | none |
| `filters` | the chips, `+ Filter`, Clear or Reset filters | `order: period_first \| as_listed`; `name_when_stuck: true \| false` |
| `views` | the reader's saved views, Save view | none |
| `freshness` | how fresh the page's inputs are | `size: pill \| chip` (`chip` once #761 lands) |
| `actions` | Save, how many read it, Set up alert, Export and Present; Add to your space where the body is one block | `labels: words \| icons \| auto` (`auto`: words from 1536); `usage: shown \| hidden` |
| `questions` | the page's questions | placed in `below`, or left out: then a sheet opened from the actions |
| `sections` | the body | placed by `body`, never in a row |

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
  written out, and each row's, column's and part's `class`. Each section and
  block keeps the `class` its file gives. `mb build` resolves it into the page
  catalog as it resolves `finest_grain`, so the api reads no project file and the
  browser reads no core file.
- **The shell answer names the stylesheet:** `styles: {url: "/brand/project.css",
  digest}`, or nothing when the project has none. Another client may load it and
  set the same `data-mb-page`, `data-part`, `data-row`, `data-column`,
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
  the stylesheet's width rules. Below 1024 a table is still cards and the page's
  title still sits in the top bar; those are the shell's and the table's rules.

### L6. The agent's interface

Files are the interface; commands are a faster way to read and write them.

| Command | Does |
|---|---|
| `mb layouts --json` | each layout, the core's and the project's, with its source, what it extends and how many pages use it |
| `mb layouts show NAME --json` | the layout resolved, the three widths written out, each part's options with its default marked |
| `mb layouts copy NAME --as NEW [--dry-run]` | writes `layouts/NEW.yml` from a core layout, with `extends` and nothing else, so the copy starts as a change of one row |
| `mb layouts preview NAME --png DIR [--theme light\|dark]` | wireframes at 1920, 1280, 768 and 375 from the files alone, each part a labelled box in the project's colours: four PNGs an agent reads in a second, with no stack |
| `mb styles --json` | each class the stylesheet defines, where it is used, and the `styles.overrides_kit` notes |
| `mb help styles` | the rules of L3 and the contract names at the pinned core version |
| `mb page list --json` | gains each page's `layout` |

A class's look is proved on a real render: the dev stack, as `mb help preview`
says (`mb dev up`, then every touched screen at the four widths, light and dark).
`--width` on `mb page preview` follows in the slice that builds previews.

`mb check` refuses, each with `code`, `field`, the value, the rule and a
`suggestion` that passes (the stylesheet's codes are in L3):

| Code | Refuses | Suggestion |
|---|---|---|
| `layouts.unknown` | a page's `layout` that no file declares | the nearest name |
| `layouts.part_unknown` | a part name that is not one of L4's | the nearest part |
| `layouts.part_missing` | a width where a part is not placed (the questions excepted) | the row to add it to |
| `layouts.part_twice` | a part placed twice at one width | the place to keep |
| `layouts.option` | an option a part does not have, or a value it does not take | the options and their values |
| `layouts.sticky_twice` | two sticky rows | which to keep |
| `layouts.extends` | `extends` that names nothing, or a layout that extends another | the core layout to extend |
| `layouts.column_unknown` | a section's `in` that the page's layout has no column for | the columns it has |
| `layouts.span` | columns whose spans are not 6 together | spans that are |
| `layouts.limit` | more than a limit (L7) allows | the setting that raises it, within its bound |
| `pages.fill_layout` (exists) | a page whose layout scrolls the block and does not hold one block that can fill | now names the layout |

A layout a page uses is checked at every width it would be drawn at. `--dry-run`
on `copy` prints the new file as a diff.

`mb help layouts` and the project's managed `AGENTS.md` block get this, in the
house's words:

> A page's shape is a layout: `layout: <name>` in the page file, from
> `layouts/<name>.yml` or the core's `standard` and `fill`. A layout puts the
> title, tabs, filters, saved views, freshness, actions and questions in rows
> above the sections, and the sections in one to three columns, for the desktop,
> `tablet` (below 1024) and `phone` (below 640). Start from
> `mb layouts copy standard --as <name>`, change only what differs, and read
> `mb layouts preview <name> --png <dir>`. A section goes in a column with
> `in: <column>`. A look of your own is a class in `styles.css`, given with
> `class: <name>` on a page, section, block, row, column or part: tokens for every
> value, your own class in every selector, and nothing that hides, moves over or
> fades what is on the page. `mb help styles` lists the core names you may target.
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
  width; the property list has nothing that hides, covers, moves or fades; no
  pseudo-element can add text; and what a reader relies on is sealed (L3).
- **Limits are settings** under `layouts:` and `styles:` in `conventions.yml`,
  each with a default and bounds: `max_layouts` 20 (1 to 50), `max_rows` 4 (1 to
  6), `max_columns` 3 (1 to 3), `max_bytes` 64 KiB (8 to 256 KiB), `max_classes`
  per element 3 (1 to 3).
- **Threat model.** `docs/security/threat_model.md` gets an entry under the
  project's files: a project now ships CSS that the signed in web app loads on
  pages. What it may do (colour, frame, space and arrange page content), what it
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

## Four layouts, with the page each draws

### 1. Today's standard page

The core's `standard`, as in L1. Filters first, then the title with the actions,
then the tabs; on a phone the actions turn to icons. No stylesheet.

```
1280                                                     375
+-------------------------------------------------------+ +----------------------+
| [Last 30 days] [vs last year] [Market] +Filter  Fresh | | [30 days][vs LY][Mar>| <- sideways
| Sales overview (?)              Save  Alert  Export   | | Sales overview (?) * |
| Overview | By country | By channel                    | |              Al Ex   |
| ----------------------------------------------------- | | Overview | By countr |
| [tile] [tile] [tile] [tile]                           | | [tile]               |
| [trend                          ] [table             ]| | [tile] [tile]        |
| Questions                                             | | [trend]              |
+-------------------------------------------------------+ +----------------------+
```

### 2. One block fills the window: a map and its list

The core's `fill`, and the page that uses it. The bar's look is the kit's own
class, `mb-bar`, which the core's layouts may use and a project's may too.

```yaml
# layouts/fill.yml, as the core ships it
label: One block fills the window
top:
  - row: bar
    class: mb-bar
    start: [title, tabs]
    middle: [filters, views, freshness]
    end: [actions]
body:
  scroll: block
parts:
  title: {size: heading, crumb: inline}
tablet:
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
  parts:
    actions: {labels: icons, usage: hidden}
```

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
| Store map | Footfall [Period][Market]    Save Export | | Store map      Sv Ex |
|-------------------------------------------------------| | Map | Footfall       |
|                                  | Stores      Search | | [Period][Market] >   |
|            street map            | Baixa       1,240  | |----------------------|
|                                  | Belem         980  | |      street map      |
|                                  | ...                | |                      |
|                                  |                    | |  [list sheet  ^]     |
+-------------------------------------------------------+ +----------------------+
```

### 3. A compact header: title and tabs on one row, actions in the filter row

What #761 and the shorter header would have been, as a project's files: the
layout moves the parts, and one class gives the controls row a quiet ground.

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
parts:
  freshness: {size: chip}
  actions: {labels: auto}
phone:
  top:
    - row: heading
      start: [title]
      end: [actions]
    - row: controls
      class: quiet-row
      scroll: sideways
      start: [filters, views, freshness]
    - row: tabs
      start: [tabs]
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
|(Last 30 days)(vs LY)(Market) +Filter     o  S  A  E   | | Sales overview    A E|
| Sales overview (?)   Overview | Channels | Products   | |(30 days)(vs LY)(o)  >|
| ----------------------------------------------------- | | Overview | Channels  |
| [tile] [tile] [tile] [tile]                           | | [tile]               |
| [trend                                               ]| | [tile] [tile]        |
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

Each slice is its own pull request, and each changes nothing a reader sees until
the slice that says so.

1. **The core's layouts as data, drawn from data.** `standard` and `fill` as files
   in a new `packages/layouts`, copied into the CLI's assets with a test that they
   match, as the kit's `components.yml` is. The api fills `layout_definition` from
   them by name. The web app draws the rows, the body and the questions from it,
   sets the public hooks (`data-mb-page`, `data-part`, `data-row`, `data-column`)
   and the seals, and every `page.layout === "fill"` branch becomes a part or body
   option. The fill bar's look moves into the kit as `mb-bar`. Proof: screenshots
   before and after through a real stack, at the four widths, light and dark, on a
   standard page, an entity page with tabs and a fill page; the pixel difference
   is zero or explained. Starts on top of #761. Security review: the page API.
2. **The project's layouts and `mb check`.** The schema of `layouts/*.yml`,
   `extends`, the layout refusals of L6, the limits of L7, `mb build` resolving
   into the page catalog, and `in`, `class` and `two_thirds` in the page schema.
3. **The project stylesheet.** The parser and the rules of L3 in `mb check` and
   `mb build`, the served `/brand/project.css` in its layer and scope, the shell
   answer's `styles`, the contract list and its version, the sealed elements'
   inherited values, and the browser test of a hostile stylesheet. Security
   review and the threat model entry.
4. **The commands and the previews.** `mb layouts`, `show`, `copy`, `preview`,
   `mb styles`, `mb help styles`, and `--width` on `mb page preview`.
5. **The docs.** `mb help layouts`, the managed `AGENTS.md` block, the docs site's
   pages guide, `docs/design/brand.md` (custom CSS is now allowed in this one
   place), `docs/decisions/pages.md` (One block can fill the window becomes one
   paragraph pointing here), and `layouts.core_changed`.
6. **A guide's reading layout** as the core's `guide`, when it is asked for.

## Open decisions, with the recommendation

1. **The arrangement is picked by the web app for its width, not compiled into CSS
   grid areas.** Recommended (L1): the parts stay single components, and the
   arrangement never depends on the project's CSS.
2. **Every part at every width.** Recommended (L1): a layout moves a control and
   never takes it away from a reader. The cost is a phone that shows the freshness
   chip whether the author wants it or not.
3. **Three widths: phone, tablet, desktop.** Recommended (L1). A fourth, wide
   (from 1536), is the one #761 used for the actions' words; it stays inside the
   part as `labels: auto` until a second part needs it.
4. **The stylesheet's layer sits above the kit and below the core's structure.**
   Recommended (L3): a project class may restyle a component's look, deliberately
   and listed by `styles.overrides_kit`, and never where a part is or whether it
   shows. The other way, a layer below the kit, would make every project rule lose
   to the kit and the file mostly useless.
5. **An allow list of properties, not a block list.** Recommended (L3): a new CSS
   property that can hide something is refused until someone adds it on purpose.
   The cost is that a project asks for a property now and then.
6. **The `custom` block frame does not get the stylesheet.** Recommended (L5): its
   script has its own checked CSS, and the frame's sandbox stays as it is.
7. **`two_thirds` as the one new block width.** Recommended (L2). A twelve column
   grid would add quarters, which KPI tiles already lay out on their own.
8. **Sections, not blocks, go in columns.** Recommended (L2): a section is what a
   reader folds and what Present steps through.
