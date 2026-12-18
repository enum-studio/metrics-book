# Page layouts as project files, 18 December 2026

A project arranges the parts of its pages in a file, and the core draws what the
file says. A layout is `layouts/<name>.yml`: it places the page's existing parts
(title, tabs, filters, saved views, freshness, actions, questions, sections) in
rows above the body and in columns of the body, for each of three widths. A page
file names one with `layout: <name>` and stays as short as it is today. The core
ships its own layouts, `standard` and `fill`, in the same format, so the web app
draws every page from data and knows no layout by name. Named styles in
`styles.yml` are built from `--mb-` tokens, compiled by the core into classes, and
referred to by name. No CSS, pixel or colour reaches a project file.

Moving a part to another row, putting the tabs beside the title, or setting a
summary beside the sections becomes a pull request to the project. A new kind of
part, or a part that behaves differently, stays a pull request to the core.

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
decides is `layout: fill`, and every place that reads it is an `if`.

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
  layout into CSS grid areas, would put project data into a stylesheet's
  selectors and cannot say "the middle takes its own line when it does not fit".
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
    - {name: summary, span: 2, sticky: true, style: panel}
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
columns), so a trend beside a third width table needs no section of its own. A
section and a block may name a style (L3). That is all a page file adds: `in`,
`style` and one more `width`.

Rows of a fixed height, density per section and spacing between blocks stay the
look's. A page that needs a denser grid is a look setting for every page, not a
page's choice, because a project with two densities reads as two products.

### L3. Styles: named token sets, compiled by the core into classes

**`styles.yml` names styles, each a few properties set to tokens; `mb build`
compiles them into `styles.css` with one class per style, `mb-style-<name>`;
layouts, sections and blocks refer to a style by its name.** This is what "the css
classes defined in configs are used" means here: the class is defined in the
project's file and drawn by the core's stylesheet compiler.

```yaml
# styles.yml
panel:
  background: sunken
  radius: card
  padding: 4
bar:
  background: surface
  border: bottom
quiet:
  text: ink-secondary
```

compiles to

```css
.mb-style-panel { background: var(--mb-sunken); border-radius: var(--mb-radius-card); padding: var(--mb-space-4); }
.mb-style-bar { background: var(--mb-surface); border-block-end: 1px solid var(--mb-border); }
.mb-style-quiet { color: var(--mb-ink-secondary); }
```

| Property | Values | Notes |
|---|---|---|
| `background` | a role the kit allows as a background: `page`, `surface`, `surface-raised`, `sunken`, `accent-soft`, `*-soft` | K1's table of roles |
| `text` | `ink`, `ink-secondary`, `ink-muted` | measured against its background in both modes, light and dark |
| `border` | `none`, `all`, `top`, `bottom`, `start`, `end` | always 1 px in `border` |
| `radius` | `none`, `control`, `card`, `chip`, `pane` | the look's radii |
| `padding`, `gap` | `0` to `8` (the space scale), or `density` | |
| `shadow` | `none`, `card` | |

- **Only these properties, only these values.** No selector, no state, no
  position, no width, no `z-index`, no `url()`. A style can colour, frame and pad
  a box, and nothing else. What it cannot express is a component, and belongs in
  the kit.
- **Contrast is checked in the file.** `text` on `background` is measured in the
  project's palette, light and dark, at the kit's 4.5:1
  (`styles.contrast`, with the nearest text role that passes).
- **The core ships styles too,** named as the kit names its surfaces (`card`,
  `panel`, `bar`, `plain`), so a layout can say `style: panel` with no
  `styles.yml`. A project style of the same name wins, and `mb styles show`
  says whose it is.
- **No project stylesheet.** `docs/design/brand.md` already leaves custom CSS
  out because it bypasses the palette's checks. A layout file does not change
  that reason, and CSS that reaches into the core's own markup breaks at every
  release that renames a class. What a project cannot say in `styles.yml` is
  either a look setting for every page or a component for the kit. This stops
  being right if projects keep asking for the same property: then it joins the
  table.
- **The content security policy does not change.** `styles.css` is a file the api
  serves from its own origin under `/brand/`, as `look.css` and `palette.css` are;
  the app's policy (`default-src 'self'`) already allows it, and nothing inline is
  added.

### L4. The parts, their options and their defaults

A part is an existing component with a name and a few options. The defaults are
what each draws today, so a layout that sets no option draws today's page.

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
phone's strip), and `style`. Only one row sticks.

These stay the core's and no layout changes them: the shell (the menu, the
phone's top bar and the viewing banner), the failure notices above the body, the
dialog layer, the guide's reading layout (L9), and what each part draws inside
itself. A part's options are for where it stands; what it shows is the page's
data, as now.

### L5. Other clients and exports

- **The page answer carries the layout, resolved.** `layout` stays the name, so a
  client reading `"fill"` keeps working. A new field, `layout_definition`, holds
  the layout with `extends` applied and the three widths written out, and the
  style names it uses. `mb build` resolves it into the page catalog as it resolves
  `finest_grain`, so the api reads no project file and the browser reads no core
  file. A custom frontend may follow it or ignore it, and may load
  `/brand/styles.css` for the classes.
- **Paper keeps its own order.** A PDF and a PowerPoint draw the logo, the title,
  the subtitle as a line, the filter line, then the sections in file order, with
  their widths. A layout's rows describe a screen and its controls, which paper
  has none of. Columns flatten in file order, so a summary stands where its
  section stands in the file. Styles apply on paper, since they are only colour
  and space.
- **Present** steps through sections as today and draws no rows.
- **Markdown and `get_page`** are text in file order, as today; `get_page` names
  the layout in its front matter, so an agent knows which file to change.
- **Stored previews** (`mb page preview`, the renderer) draw the desktop
  arrangement at 1280, the size they are shot at.
- **Phones and tablets** get the layout's `phone` and `tablet` arrangements. Below
  1024 a table is still cards and the page's title still sits in the top bar;
  those are the shell's and the table's rules, not a layout's.
- **A block in a person's space** draws the block alone, as today.

### L6. The agent's interface

Files are the interface; commands are a faster way to read and write them.

| Command | Does |
|---|---|
| `mb layouts --json` | each layout, the core's and the project's, with its source, what it extends and how many pages use it |
| `mb layouts show NAME --json` | the layout resolved, the three widths written out, each part's options with its default marked |
| `mb layouts copy NAME --as NEW [--dry-run]` | writes `layouts/NEW.yml` from a core layout, with `extends` and nothing else, so the copy starts as a change of one row |
| `mb layouts preview NAME --png DIR [--theme light\|dark]` | wireframes at 1920, 1280, 768 and 375 from the files alone, each part a labelled box in the project's colours: four PNGs an agent reads in a second, with no stack |
| `mb styles --json`, `mb styles show NAME` | each style, its source, its compiled CSS and its contrast in both modes |
| `mb page list --json` | gains each page's `layout` |

The real render stays the dev stack, as `mb help preview` says: `mb dev up`, then
every touched screen at the four widths, light and dark. `--width` on
`mb page preview` follows in the slice that builds previews.

`mb check` refuses, each with `code`, `field`, the value, the rule and a
`suggestion` that passes:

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
| `pages.fill_layout` (exists) | a page whose layout scrolls the block and does not hold one block that can fill | now names the layout |
| `styles.unknown` | a `style` no file declares | the nearest |
| `styles.property` | a property or value outside L3's table | the token nearest the value |
| `styles.contrast` | text under 4.5:1 on its background, in either mode | the text role that passes |
| `layouts.limit`, `styles.limit` | more than a limit (L7) allows | the setting that raises it, within its bound |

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
> `in: <column>`; a section or a block takes a look with `style: <name>` from
> `styles.yml`, which sets only token values. Every part stays on the page at
> every width: a layout decides where a reader finds Export, never whether.

### L7. Safety and limits

- **Nothing from these files becomes markup or script.** A layout and a style are
  names and enums. The only text a layout holds is its `label`, which only the CLI
  shows. Names match `^[a-z][a-z0-9_]{0,31}$`, so a class built from one is a
  class and nothing else.
- **The stylesheet is written by the core from a closed table** of properties and
  token values, so no project value is ever copied into CSS. A test compiles every
  value of the table and refuses any output outside it.
- **A layout cannot hide a control or cover the page.** Every part is placed at
  every width, and a style has no position, size or stacking. The viewing banner,
  the menu and the dialogs are the shell's.
- **Limits are settings** under `layouts:` in `conventions.yml`, each with a
  default and bounds: `max_layouts` 20 (1 to 50), `max_rows` 4 (1 to 6),
  `max_columns` 3 (1 to 3), `max_styles` 24 (1 to 64). A style has at most the
  seven properties of L3.
- **What this moves in the threat model:** a project file now decides where a
  page's controls stand, through the same build that bakes the page catalog. A
  line goes in `docs/security/threat_model.md` under the project's files: layouts
  and styles are closed data, compiled by the core, served from the api's origin,
  with no change to the content security policy. The page API gains a field that
  carries the resolved layout and nothing a reader could not already see.

### L8. Migration

Nothing for an existing project to do. A page without `layout` is drawn by the
core's `standard`, and `layout: fill` names the core's `fill`, which is the same
key with the same meaning. `mb upgrade` writes nothing for this change.

The schema's `layout` widens from the one value `fill` to any layout name. A
project that copies a core layout owns the copy. When the core changes the
original, `mb check` adds the note `layouts.core_changed` with the current
digest, as it does for a replaced guide (`reviewed:`); the note never fails.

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
- **HTML reports,** which lay out their own frame.
- **Per page overrides of a layout.** A page that needs a different arrangement
  names a different layout.
- **Free CSS, a project stylesheet, and any value that is not a token.**

## Four layouts, with the page each draws

### 1. Today's standard page

The core's `standard`, as in L1. Filters first, then the title with the actions,
then the tabs; on a phone the actions turn to icons.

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

The core's `fill`, and the page that uses it.

```yaml
# layouts/fill.yml, as the core ships it
label: One block fills the window
top:
  - row: bar
    style: bar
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
      style: bar
      start: [title]
      end: [actions]
    - row: tabs
      style: bar
      start: [tabs]
    - row: controls
      style: bar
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

What #761 and the shorter header would have been, as a project's file.

```yaml
# layouts/compact.yml
label: Compact header
extends: standard
top:
  - row: controls
    sticky: true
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
      scroll: sideways
      start: [filters, views, freshness]
    - row: tabs
      start: [tabs]
```

```
1280                                                     375
+-------------------------------------------------------+ +----------------------+
| [Last 30 days] [vs LY] [Market] +Filter   o  S  A  E  | | Sales overview    A E|
| Sales overview (?)   Overview | Channels | Products  | | [30 days][vs LY][o] >|
| ----------------------------------------------------- | | Overview | Channels  |
| [tile] [tile] [tile] [tile]                           | | [tile]               |
| [trend                                               ]| | [tile] [tile]        |
+-------------------------------------------------------+ +----------------------+
```

### 4. A report with a summary beside it

One layout of a project's own, to show the range: the answer stays in view on the
right while the reader works down the detail.

```yaml
# styles.yml
panel:
  background: sunken
  radius: card
  padding: 4
```

```yaml
# layouts/summary_side.yml
label: Detail with a summary beside it
extends: standard
body:
  scroll: page
  columns:
    - {name: main, span: 4}
    - {name: summary, span: 2, sticky: true, style: panel}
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
      - kpi_tiles: {metrics: [net_revenue, gross_margin_rate]}
  - title: By market
    blocks:
      - table: {rows: dim_markets.market_name, columns: [net_revenue, gross_margin_rate]}
  - title: Over the year
    blocks:
      - trend: {metrics: [net_revenue], width: two_thirds}
      - kpi_tiles: {metrics: [number_of_orders], width: third}
```

```
1280                                                     375
+-------------------------------------------------------+ +----------------------+
| [Last month] [vs last year] [Market] +Filter    Fresh | | [Last month][vs LY] >|
| Month end (?)                   Save  Alert  Export   | | Month end (?)    A E |
| ------------------------------------------------------| |+--------------------+|
| By market                          | Where we landed  | || Where we landed    ||
| [table                           ] | [net revenue   ] | || [tile]  [tile]     ||
|                                    | [margin rate   ] | |+--------------------+|
| Over the year                      |   (stays in view)| | By market            |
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
   and every `page.layout === "fill"` branch becomes a part or body option. Proof:
   screenshots before and after through a real stack, at the four widths, light and
   dark, on a standard page, an entity page with tabs and a fill page; the pixel
   difference is zero or explained. Starts on top of #761.
2. **The project's files and `mb check`.** The schema of `layouts/*.yml` and
   `styles.yml`, `extends`, the refusals of L6, the limits of L7, `mb build`
   resolving into the page catalog, `in`, `style` and `two_thirds` in the page
   schema, and the compiled `styles.css`. Security review: what a project file can
   put into the page.
3. **The commands and the previews.** `mb layouts`, `show`, `copy`, `preview`,
   `mb styles`, and `--width` on `mb page preview`.
4. **The docs.** `mb help layouts`, the managed `AGENTS.md` block, the docs site's
   pages guide, `docs/decisions/pages.md` (One block can fill the window becomes
   one paragraph pointing here), and `layouts.core_changed`.
5. **A guide's reading layout** as the core's `guide`, when it is asked for.

## Open decisions, with the recommendation

1. **The arrangement is picked by the web app for its width, not compiled into CSS
   grid areas.** Recommended (L1): the parts stay single components, and no project
   name reaches a selector.
2. **No project stylesheet.** Recommended (L3): styles only from the closed table.
3. **Every part at every width.** Recommended (L1): a layout moves a control and
   never takes it away from a reader. The cost is a phone that shows the freshness
   chip whether the author wants it or not.
4. **Three widths: phone, tablet, desktop.** Recommended (L1). A fourth, wide
   (from 1536), is the one #761 used for the actions' words; it stays inside the
   part as `labels: auto` until a second part needs it.
5. **`styles.yml` at the project's root, beside `shell.yml`,** rather than inside
   `layouts/`. Recommended: sections and blocks use styles too, not only layouts.
6. **`two_thirds` as the one new block width.** Recommended (L2). A twelve column
   grid would add quarters, which KPI tiles already lay out on their own.
7. **Sections, not blocks, go in columns.** Recommended (L2): a section is what a
   reader folds and what Present steps through.
