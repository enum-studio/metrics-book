# Shape a page: layouts

A page's shape is a layout: `layout: <name>` in the page file, from
`layouts/<name>.yml` or the core's `standard` and `fill`. A layout puts the
title, tabs, filters, saved views, freshness, actions and questions in rows
above the sections, and the sections in one to three columns, for the desktop,
`tablet` (below 1024) and `phone` (below 640). Every part stays on the page at
every width: a layout decides where a reader finds Export, never whether. A
guide takes no layout.

## Which layout a page gets

The first of these that names one: the page's own `layout`, the `layout` of
the menu group in `shell.yml` that lists the page (or, for a sub page, its
parent), `layout` at the top of `shell.yml`, and `standard`.

```yaml
# shell.yml
layout: compact
groups:
  - name: Maps
    layout: fill
    pages: [stores/map]
```

`mb page list --json` gives each page's `layout` and `layout_from`, and
`mb shell parts` the project's default and what else can be chosen.

## Change one

```bash
mb layouts --json                          # each layout and how many pages use it
mb layouts show standard --json            # its three widths and every option
mb layouts new compact --extends standard  # layouts/compact.yml, to change
```

`new` writes `extends` alone and prints the line to add; it edits no page. Add
only what differs, such as:

```yaml
# layouts/compact.yml
extends: standard
settings:
  title: { subtitle: line }
```

`top`, `body`, `below` and `top_bar`, at each width, are each replaced whole by
the file that writes them; `settings` merge one option at a time. A section
goes in a column of `body.columns` with `in: <column>`.

`class:` on a page, section, block, row, column or part is put on what it
names. It is a class of your own, with a rule in `styles.css` at the project's root
(`mb help styles`), or `mb-card` or `mb-panel` of the kit; a row of class `mb-bar`
draws the slim bar. `mb check` refuses a class nothing defines.

## A block that fills the window

`layout: fill` scrolls the one block and not the page. A layout of yours that
does so says the most the rows above the block may take, `top_band`, with a
width's own where it differs:

```yaml
body: { scroll: block, top_band: 4rem }
phone:
  body: { top_band: 10rem }
```

## Look at it

```bash
mb check --json
mb dev up --json
mb page preview sales/overview --width 375 --json
```

Look at 375, 768, 1280 and 1920. The preview draws the title and the sections,
not yet the filters, tabs and buttons, nor the columns: look at the rows in the
web app. The output says so, as `not_drawn` in the JSON. So no shot holds
`measured.top_band` yet, and `pages.top_band_over`,
the note for rows that take more than `top_band`, does not show. `mb check`
refuses a layout with a `layouts.*` code, whose suggestion passes.
