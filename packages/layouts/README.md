# packages/layouts

The core's page layouts as data (docs/specs/2026-12-18-page-layouts.md): where
each part of a page stands, in rows above the sections, at each of three widths.
`standard.yml` draws every page that names no layout; `fill.yml` is `layout:
fill`. The CLI ships a copy of each in `metrics_book/assets/layouts/`, which
`apps/cli/scripts/sync_assets.py` keeps equal to these.

`mb build` resolves the page's layout into the page catalog as
`layout_definition`, and the api serves it with the page. The web app holds no
copy of these files: it draws what that answer says.

## What the web app draws

It draws the arrangement of the window's width (`phone` below 640, `tablet`
below 1024, else `desktop`; an export, Present and a preview take the
desktop's, and of it only where the parts stand).

- Every part is drawn in the row and the group that name it, in the order
  written there. `start` stands left, `end` right, and `middle` between them
  where all of it fits, else on a line of its own. A row with nothing to show
  takes no line.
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
  too. `sticky` is read of the row `filters` stands in: it stays in view as the
  page scrolls. A slim bar's page does not scroll, so `sticky` changes nothing
  there. `scroll: sideways` keeps the filters' bar, or a row that is no header,
  on one line.
- A part is drawn once. A block is never drawn again when a part moves.
- `top_bar` with `actions.save` puts Save in the shell's top bar below 1024.
  Without it, Save stays in its row.
- `body.scroll`, `below` and every option of every part.

While someone is in a text box (text, number, email or URL) of the filters, the
page's buttons, the saved views or the questions, or it still holds what they
typed there, the web app keeps the arrangement it has. A popover, sheet or open
menu of theirs holds it too while it has the focus. Search, date and select
fields and tick boxes do not, and the currency only while it is in use, since
the address keeps it.

## Public hooks

- `data-mb-page` is on the page and `data-mb-row` on each row, with the name its
  layout gives it.
- `data-mb-part` is on each part's box: `title`, `tabs`, `filters`, `views`,
  `freshness`, `actions`, `questions` and `sections`. The filters' box is their
  bar, so what the layout puts in that row stands inside it.
- `data-mb-sealed` is on each element the spec seals (L3): a masked value, a
  withheld figure and its words, a failed or refused block's notice, the
  freshness, the filter line of a file, a figure's `where` words, a table's
  `All dates` note, and dialogs and sheets. The filter chips are not sealed.

## What does nothing yet

Nothing: every key of a layout changes what a page draws.

## A file

- `top`: the rows above the body, in order. A row has a name (`row`), up to three
  groups of parts (`start`, `middle`, `end`), `sticky`, `scroll` (`wrap` or
  `sideways`) and `class`.
- `body`: `scroll: page` (the page scrolls) or `scroll: block` (the one block
  fills the window and scrolls inside itself).
- `below`: what stands under the body: `[questions]`, or nothing, when the
  questions open in a sheet from the actions.
- `parts`: each part's options.
- `top_bar`: what the shell's top bar carries for the page below 1024:
  `[actions.save]` or nothing.
- `tablet` and `phone`: what changes below 1024 and below 640.

## Resolved

The three widths are written out, each complete:

- `desktop` is the file's own keys.
- `tablet` is `desktop` with the file's `tablet` applied, and `phone` is `tablet`
  with `phone` applied. `top`, `below` and `top_bar` replace the whole value;
  `body` merges key by key; `parts` merges option by option.
- A row gets `sticky: false`, `scroll: wrap`, `class: []` and empty groups where
  it sets none. `class` is a list; a string is split on spaces.
- `below` and `top_bar` are `[]` where nothing sets them.
- Every part is listed with every option, its default where nothing sets it.
- `label` is left out: only the CLI shows it.

`resolved.json` is both layouts resolved, which the api's and the web app's tests
read in place of a copy of their own. `test_layouts.py` and `sync_assets.py --check`
fail when it is not what `mb build` resolves; after changing a layout, write it
again:

```bash
uv run python apps/cli/scripts/sync_assets.py && pnpm exec prettier --write packages/layouts/resolved.json
```

```json
{
  "name": "standard",
  "widths": {
    "desktop": {
      "top": [
        {"row": "controls", "sticky": true, "scroll": "wrap", "class": [],
         "start": ["filters", "views"], "middle": [], "end": ["freshness", "actions"]}
      ],
      "body": {"scroll": "page"},
      "below": ["questions"],
      "top_bar": [],
      "parts": {
        "title": {"size": "title", "subtitle": "hint", "crumb": "above", "facts": "line"},
        "tabs": {},
        "filters": {"order": "period_first", "name_when_stuck": true},
        "views": {},
        "freshness": {"size": "icon"},
        "actions": {"labels": "auto", "counts": "shown"},
        "questions": {}
      }
    },
    "tablet": {},
    "phone": {}
  }
}
```

## Parts and their options, the default first

| Part | Options |
|---|---|
| `title` | `size: title \| heading`; `subtitle: hint \| line`; `crumb: above \| inline`; `facts: line \| inline` |
| `tabs` | none |
| `filters` | `order: period_first \| as_listed`; `name_when_stuck: true \| false` |
| `views` | none |
| `freshness` | `size: chip \| icon` |
| `actions` | `labels: words \| icons \| auto` (`auto`: words from 1536); `counts: shown \| hidden` |
| `questions` | none |

`actions.save` is the one member a layout names in this version, and only in
`top_bar`.

## Where a page differs from its file

- The one slim bar above is drawn as one only where the body is the one block
  (`body.scroll: block`). On a page that scrolls, the tabs take a line of their
  own and the filters do not stick. They stand under the tabs; without tabs, from
  640 they share the title's line where they fit beside it and the buttons, and
  else take the next one.
- On an entity page with `title.facts: line`, the default, the tabs take a line
  of their own under the header, whatever row of the header the layout gives
  them.
