# packages/layouts

The core's page layouts as data (docs/specs/2026-12-18-page-layouts.md): where
each part of a page stands, in rows above the sections, at each of three widths.
`standard.yml` draws every page that nothing gives another layout; `fill.yml` is
`layout: fill`. The CLI ships a copy of each in `metrics_book/assets/layouts/`,
which `apps/cli/scripts/sync_assets.py` keeps equal to these. A project adds its
own as `layouts/<name>.yml`, in the same format.

`mb build` resolves the page's layout into the page catalog as
`layout_definition`, and the api serves it with the page. Neither the api nor the
web app reads a layout file: the web app draws what that answer says.

## What the web app draws

It draws the arrangement of the window's width (`phone` below 640, `tablet`
below 1024, else `desktop`; an export, Present and a preview take the
desktop's, and of it only where the parts stand).

- Every part is drawn in the row and the group that name it, in the order
  written there. `start` stands left, `end` right, and `middle` between them
  where all of it fits, else on a line of its own. A row with nothing to show
  takes no line.
- Below 640 the filters and the saved views are one strip, edge to edge, that
  scrolls sideways, wherever their row stands. `scroll: wrap` does not wrap them
  there.
- The row `filters` stands in is the filters' bar, unless the title stands
  there too: every other part of that row is in the bar. The reset button stays
  with the chips, and freshness that closes a `middle` group ends the bar.
- The title's row is the page's header. One of class `mb-bar`, or one that holds
  the filters, is one slim bar, and the `mb-bar` rows after it are its lines. A
  row of tabs alone right under the title's is the header's second line. Tabs in
  the title's row stand beside it: in the fill layout's bar from 640 of the
  bar's own width, under the standard page's title from a 1024 window. Below
  that, and on paper, they take a line of their own.
- A row's name is `data-mb-row` on what it draws, and its classes are on it
  too. From 640 that is the filters' bar itself for the filters' row, since what
  wraps the bar is no box there. `sticky` is read of the row `filters` stands in: it stays in view as the
  page scrolls. A slim bar's page does not scroll, so `sticky` changes nothing
  there. `scroll: sideways` keeps the filters' bar, or a row that is no header,
  on one line.
- A part is drawn once. A block is never drawn again when a part moves.
- `top_bar` with `actions.save` puts Save in the shell's top bar below 1024,
  out of whichever row places it. Without it, Save stays in its row.
- A row that places one of the actions' members draws that button alone, with
  the part's options and class; `actions` draws the rest in one box. A button
  with nothing to show takes no room.
- `body.columns` stand side by side from 1024, each `span` of six wide, and
  below that stack in `body.stack`'s order. A section stands in the column its
  `in` names, else the first. A `sticky` column stays in view under the filters'
  bar while it is shorter than the window. One column alone is the sections' own
  box, which takes its `data-mb-column` and class.
- `tiles.per_row`, a section's in place of the layout's. At 4 the dashboard's
  and the kit's own rules draw the tiles. At another number, a row too narrow
  for that many tiles of 10rem holds half as many, the first tile leads with a
  whole row where one would else stand alone, and a north-star tile is two tiles
  wide only where the rows still come out even.
- `width: two_thirds` is four of a section's six columns from 1024.
- `class` on a part, a column, a page, a section or a block is on what it draws.
  A `kpi_tiles` block with a class has a row of tiles to itself on a dashboard,
  and the row takes the class, since the block is no box of its own there.
- `body.scroll`, `below` and every option of every part.

An export, a preview, Present and paper take no columns: the sections follow in
the page's order. They keep a page's, a section's and a block's class, their
`width` and their tiles per row, and drop the classes of rows, columns and
parts.

While someone is in a text box (text, number, email or URL) of the filters, the
page's buttons, the saved views or the questions, or it still holds what they
typed there, the web app keeps the arrangement it has. A popover, sheet or open
menu of theirs holds it too while it has the focus. Search, date and select
fields and tick boxes do not, and the currency only while it is in use, since
the address keeps it.

## Public hooks

- `data-mb-page` is on the page and `data-mb-row` on each row, with the name its
  layout gives it. `data-mb-column` is on each column.
- `data-mb-part` is on each part's box: `title`, `tabs`, `filters`, `views`,
  `freshness`, `actions`, `questions` and `sections`. The filters' box is their
  bar, so what the layout puts in that row stands inside it.
- `data-mb-sealed` is on each element the spec seals (L3): a masked value, a
  withheld figure and its words, a failed or refused block's notice, the
  freshness, the filter line of a file, the line under the title on a period
  with no complete day, a figure's `where` words, a table's `All dates` note,
  and dialogs and sheets. The filter chips are not sealed.

## What does nothing yet

- `body.top_band`: the web app draws nothing from it, and `mb page preview` cannot
  measure it until it draws the rows above the body.

Every other key below is drawn.

## Which layout a page gets

The first of these that names one:

1. the page's own `layout`;
2. the `layout` of the menu group in `shell.yml` that lists the page, or else,
   for a sub page, the group that lists its parent;
3. `layout` at the top of `shell.yml`;
4. `standard`.

A guide reads top to bottom: it is `standard`, and `layout` on it is refused.

## A file

`layouts/<name>.yml`, the name a lower case letter and up to 31 letters, digits,
`_` or `-`, and not `standard` or `fill`. Its schema is
`apps/cli/src/metrics_book/schemas/layout.schema.json`.

- `label`: what the layout is for. Only the command line shows it.
- `extends`: a layout this one starts from, the core's or the project's, which
  itself extends nothing.
- `top`: the rows above the body, in order. A row has a name (`row`), up to three
  groups of parts (`start`, `middle`, `end`), `sticky`, `scroll` (`wrap` or
  `sideways`) and `class`. Only one row sticks.
- `body`: `scroll: page` (the page scrolls, the default) or `scroll: block` (the
  one block fills the window and scrolls inside itself), `top_band` (with
  `scroll: block`, the most the rows above the block may take, in rem, as
  `4rem`; nothing measures it until the page preview draws those rows),
  `columns` (each a
  `name`, a `span`, `sticky` and `class`; the spans are 6 together) and
  `tiles: {per_row}` (2 to 6, default 4).
- `below`: what stands under the body: `[questions]`, or nothing, when the
  questions open in a sheet from the actions.
- `settings`: each part's options and its `class`.
- `top_bar`: what the shell's top bar carries for the page below 1024:
  `[actions.save]` or nothing. It takes Save out of whichever row places it.
- `tablet` and `phone`: what changes below 1024 and below 640: `top`, `below`,
  `top_bar`, `settings`, and of `body` the `scroll`, `top_band`, `tiles` and `stack` (the
  order the columns stack in, each named once).

`class` is a name or a list of up to three.

`title`, `tabs`, `filters`, `views` and `freshness` are each placed in a row
exactly once at every width. So is each of the actions' members,
`actions.save`, `actions.usage`, `actions.alert`, `actions.export` and
`actions.space`: by its own name, or by `actions`, which places every member not
placed by its own name (or, for Save, by `top_bar`). `questions` stands in
`below` only, and `sections` is placed by `body`.

The limits are settings under `layouts:` in `conventions.yml`: `max_layouts` 20
(1 to 50), `max_rows` 4 (1 to 6), `max_columns` 3 (1 to 3) and `max_classes` 3
(1 to 3).

### `extends`

The two files merge before the widths are worked out. `top`, `body`, `below`,
`top_bar`, and the same keys under `tablet` and under `phone`, come from the
child where it sets them, each whole: a child that writes `body` writes all of
it. `settings` merges one option at a time, at each width. A child that writes
only a desktop `top` keeps its parent's `tablet` and `phone` changes.

## Resolved

`layout_definition` is `{name, widths: {desktop, tablet, phone}}`. `name` is the
layout's. The three widths are written out, each complete, with every key:

| Key | Value |
|---|---|
| `top` | a list of rows, each `{row, sticky, scroll, class, start, middle, end}`: `sticky` a boolean, `scroll` `wrap` or `sideways`, `class` and the three groups lists, empty where nothing is set. A group holds `title`, `tabs`, `filters`, `views`, `freshness`, `actions` or an actions member |
| `body.scroll` | `page` or `block` |
| `body.top_band` | a rem height such as `4rem`, or `null`: none is set, or the body scrolls the page |
| `body.columns` | a list of `{name, span, sticky, class}`, empty for one unnamed column of 6. A section without `in` stands in the first |
| `body.stack` | the column names in the order they stack. Empty on `desktop`, where they stand side by side, and where there are no columns |
| `body.tiles` | `{per_row}`, 2 to 6 |
| `below` | `["questions"]` or `[]` |
| `top_bar` | `["actions.save"]` or `[]` |
| `settings` | `title`, `tabs`, `filters`, `views`, `freshness`, `actions`, `questions` and `sections`, each with every option it has and `class`, a list |

- `desktop` is the file's own keys.
- `tablet` is `desktop` with the file's `tablet` applied, and `phone` is `tablet`
  with `phone` applied. `top`, `below` and `top_bar` replace the whole value;
  `body` merges key by key; `settings` merges option by option.
- `label` is left out.

The page in the catalog also carries:

| Key | Value |
|---|---|
| `layout` | the layout's name, whatever gave it. Left out for `standard` |
| `class` | a list, on the page. Left out where the file writes none |
| `sections[].class` | a list. Left out where the file writes none |
| `sections[].in` | a column of the page's layout. Left out for the first |
| `sections[].tiles` | `{per_row}`, in place of the layout's. Left out for the layout's |
| `sections[].blocks[].<kind>.class` | a list, inside the block's own keys. Left out where the file writes none |
| `sections[].blocks[].<kind>.width` | as written: `full`, `half`, `third` or `two_thirds`. Where the file writes none, `full` |

A column is six wide at most: `full` 6, `two_thirds` 4, `half` 3, `third` 2.
`shell.yml`'s `layout` keys are not in the catalog's shell.

`resolved.json` is both core layouts resolved, which the api's and the web app's
tests read in place of a copy of their own. `test_layouts.py` and
`sync_assets.py --check` fail when it is not what `mb build` resolves; after
changing a layout, write it again:

```bash
uv run python apps/cli/scripts/sync_assets.py && pnpm exec prettier --write packages/layouts/resolved.json
```

## Parts and their options, the default first

| Part | Options |
|---|---|
| `title` | `size: title \| heading`; `subtitle: hint \| line`; `crumb: above \| inline`; `facts: line \| inline` |
| `tabs` | none |
| `filters` | `period_first: true \| false` (`false`: the chips as the page lists them); `name_when_stuck: true \| false` |
| `views` | none |
| `freshness` | `size: chip \| icon` |
| `actions` | `labels: words \| icons \| auto` (`auto`: words from 1536); `counts: shown \| hidden` |
| `questions` | none |
| `sections` | none |

Every part takes `class`. `off` is refused: every part stays on the page. The
`actions` options apply to each of its members.

## Notes

`pages.block_part_dropped` warns, and never fails, where the layout's columns and
a block's width leave the block too narrow at a 1280 window for all it draws: a
`waterfall` under 35rem leaves out its chart, and a `map` with `places` under
760px has its list over the map's foot.

## Where a page differs from its file

- The one slim bar above is drawn as one only where the body is the one block
  (`body.scroll: block`). On a page that scrolls, the tabs take a line of their
  own and the filters do not stick. They stand under the tabs; without tabs, from
  640 they share the title's line where they fit beside it and the buttons, and
  else take the next one.
- On an entity page with `title.facts: line`, the default, the tabs take a line
  of their own under the header, whatever row of the header the layout gives
  them.
