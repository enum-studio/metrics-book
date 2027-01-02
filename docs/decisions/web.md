# Use one chart engine and keep report data behind the API

Phase 8 serves the React SPA from the API. Screens and the CLI read the same
governed services. The [screen spec](../specs/2026-10-30-phase-8-screens.md)
records the choices approved by Martin and the layouts settled by inspection.

## ECharts for every chart

Reports, Values and Operations use pinned ECharts 6.1.0. Sharing the engine
keeps chart behavior and palette roles consistent. Values exports use its
server-side renderer, so an agent can read the chart a person sees. Screens
import only the chart types they use and take every color from the palette.
Numbers remain available as tables or CSV.

This stops being right when a required chart or accessible interaction
cannot be built with ECharts, or measured bundle or rendering costs exceed the
project's budgets.
Compare an alternative against the screen, exports and reports together.

## MapLibre for a map with streets, 15 December 2026

A `map` block that names its `places` is drawn by
[MapLibre GL JS](https://maplibre.org) 6.22.0 (BSD-3-Clause). ECharts draws
country outlines and has no vector tiles, so it cannot show a street. A block
without `places`, a deployment without stored tiles and a browser without
WebGL 2 keep the ECharts map.

- **Nothing comes from another site.** MapLibre's worker is a file of the
  app, not a `blob:`, so the content policy is unchanged. The tiles come from
  `GET /api/v1/map-tiles` ([map tiles](map_tiles.md)).
- **The look is ours.** The style is a function of the brand's palette and the
  theme (`apps/web/src/charts/city/`). Names use the brand's font, so no glyph
  files are shipped. Pictograms are Lucide's (ISC), drawn on a canvas.
- **Heat has colours of its own.** Yellow, orange and red are fixed in
  `colours.ts`, not taken from the palette: a blue brand's scale was lost on
  the water, and readers expect heat to be warm. Its strength follows the
  points, so the busiest area takes the last colour at every zoom.
- **The credit stays.** Every street map shows "Protomaps © OpenStreetMap" with
  both links, prints included ([map tiles](map_tiles.md)).
- **Only a page with such a map loads it.** The library is its own chunk,
  306 KB compressed, and its worker is 151 KB.
- **Photos are drawn, not linked.** A list's photo is a small `data:` text from
  the warehouse. The app decodes PNG, JPEG or WebP onto a canvas and refuses
  anything else, so the content policy need not allow `data:` images.

This stops being right when ECharts draws vector tiles, or when the library
needs a content policy the app does not give.

## Render a preview for each audience role

A preview contains warehouse numbers. The renderer signs in as
`report_preview` narrowed to one audience role for each render. Before it
serves an image, the API asks Cerbos for the report's `view` and for `query` on
every dataset the report declares, with the reader's full principal. It then
serves the first audience role the reader holds and names it in
`X-Report-Role`. Any refusal returns `preview_not_found`. Postgres stores the
PNGs outside git and backups; a failed render preserves the previous row. Only
passed runs matching the served git SHA are eligible.

This keeps one stored image per audience role while requiring each reader to
hold current permission for every dataset in the report. See the
[reports decision](reports.md) for preview storage and the frame boundary.
This stops being right when principal-specific rendered numbers are required
or per-role rendering exceeds its budget. A replacement must preserve each
reader's current data permissions.

## Keep the report frame at allow-scripts

Report HTML runs in an opaque-origin frame with `sandbox="allow-scripts"`.
Its bridge sends queries through the API's query service, Cerbos and audit.
Without `allow-same-origin`, report scripts cannot use the host's origin to
read its DOM, cookies or storage. The host validates bridge messages and
keeps credentials outside the report.

This stops being right when a required report capability cannot use this
sandbox and bridge. That requires a security review and a separately isolated
origin before any frame permission expands. A report dependency asking for same-origin access
alone is not a reason to change the boundary.

## Keep a tab's answers across a reload

A reload used to start the SPA with an empty TanStack Query cache, so every
screen waited on the api again, and an answer stayed fresh for 30 s. The SPA
now keeps its answers in the tab's `sessionStorage`
(`apps/web/src/api/kept-answers.ts`), each keyed as its screen asked it,
filter values included, so each page and filter combination is kept on its
own. A project sets how long an answer is shown again without asking the api
in `shell.yml` (`cache.fresh_seconds`, 0 to 3600, default 300), which also
replaces the 30 s default in memory. `GET /api/v1/cache` returns that window
and a version: a digest of the served run, the catalog sync, the api process,
the page catalog (the menu and every page) and the reader's own access. The tab
checks it on load, every minute while visible and on returning, and every 5 s
after a check failed (an api restarting in a deploy); another version asks every
answer again at once.

The menu is the shell's, read once and never stale on its own (`staleTime:
Infinity`), so it is the answer most likely to outlive a deploy. Three rules
keep it from naming a page the api does not serve:

- The api computes the menu against the same catalog its page routes read, so
  an entry or sub page with no page is left out and logged once at start
  (`unresolvedMenuEntries`).
- Every `/api/v1` answer, a 401 or 404 included, carries `x-mb-generation`: a
  digest of a random id made at start and of the page catalog. It is the api
  process and its pages, so it needs no database read and exists where the
  cache version cannot (no reader on a refusal). It names no build, host, run
  or reader. The tab remembers the ones it has seen; one it has not seen on a
  later answer reads the menu and the version again at once
  (`apps/web/src/api/stale-menu.ts`), and the new version asks every answer once
  (`watchVersion`), so the first request a stale tab makes after a deploy
  corrects it, and two api processes answering in turn cost one read each.
  A reload across a deploy reads the version before it puts answers back
  (`restoreKept`): the kept menu is stale then, drawn at once and asked again. The header is not exposed to a declared app's
  origin (no `access-control-expose-headers`): it serves this SPA, which is
  same origin, and nothing in the contract depends on it.
- A page read or definition answering `page_not_found` (not an export, a
  preview, or an unknown entity key) reads the menu and the version again at once, at
  most once in 10 s, and forgets the early read recorded for that address: the
  generation cannot say a page is gone for this reader (an access change).
  The version poll stays for an idle tab. This stops being right if two api
  generations can answer at once; the compose file has one `api` service on one
  bound port, so a recreate stops the old container before the new one answers.

Why these choices:

- `sessionStorage` rather than `localStorage` or IndexedDB: it answers the
  reload and is never shared with another tab, though a browser restores it
  with a closed tab. Sign-out and the start or end of a view remove it.
- A version route rather than ETags: inside the window nothing is asked at
  all, and a publish still shows within a minute. An ETag would save the
  body of an unchanged answer after the window, but not the query, since
  the api must decide and audit each read before it knows the answer.
- A window in the project's files, not per person: agents set it with the
  project, `mb check` refuses a value outside the range, and it reaches the
  SPA through the same build as the rest of the shell.

This stops being right when a new tab should open instantly too, when a
person needs a window of their own, or when the answers a screen reads
outgrow the tab's storage. A wider store must keep the same account and
version checks and a clear on sign-out.

## The navigation is one object, 23 December 2026

`navObject` (`apps/web/src/shell/nav-contract/`) makes the object every
navigation draws from the shell's answer and what the host already knows
(parts and templates spec, D2). `packages/parts/nav.schema.json` describes it
and `packages/parts/nav.yml` holds its rules. Our own navigation is the template
`side` (`apps/web/src/shell/nav-templates/`), drawn from that object.

The border of a template is the object and what the host hands it (`host.ts`): a
link by entry, folding, the team switch, the kit's select, the icons by name and
the button that makes a section. The host keeps the addresses, the current mark,
the queries behind each count and every fold. The lint refuses a template any
other import, a call, a store or a link of its own. It guards against a slip, not
against someone who means to get round it: that is what the frame is for. Folding,
the team switch and the icons cross a frame as they are, and a link becomes an id
the host looks up in the object it sent. The select and the section button are
components, which a drawing in a frame does not get.

A project chooses its navigation in `parts.nav` (`side`, `none` or its own
`shell/<name>.js`, what to hide and which lists come first). Its own script is drawn
in a sandboxed frame (`GET /nav-frame`). `mb check` reads it for calls, storage and
typed colours to help its maker; the frame and its policy are the boundary. Hiding and `none` happen while the object is
made (`nav-contract/choice.ts`), so no template can show what was hidden. With the
team switcher hidden no team counts as chosen, since nobody could leave one.
We ship one navigation, at the side. A bar over the screen is a project's own
drawing with `place: top`, since a second one of ours would be a second thing to
keep good at every width; where such a drawing fails, ours stands at the side.
The bar of `none` and its host (`nav-none.tsx`) load only for a project that chose
it. A bar over the screen scrolls away with the page: the screens' own sticky
headers are placed against the top of the window. Stop: when projects that draw
their own bar mostly draw the same one.

A front screen a project replaced is a redirect to the page's or the app
screen's own address (`front-screen.tsx`). The screens write filters, tabs and
paths for their own address. Stop: when a page or an app can be drawn under
another address without changing its links.

A fold of a page's sub pages is now remembered by the whole column, so it holds
while Settings is open and across a team switch, where each group forgot it
before.

It carries what the sidebar draws beyond the spec's example:

- `tools` are objects, not names, since the bell has a count and each button a
  label and an address. `new_section` is one, placed after the person's space.
- Compact mode is resolved in the object, as today's narrow column draws it. Every
  group is open, and tabs, counts of entries, the catalog's panels, `new_section` and
  the pages opened last are left out. An empty section's row names its section, since no heading stands
  above it. The bell keeps its count.
- `empty` marks the row that only says a section holds nothing, and `title` is hover
  text: a tab's whole name, or why a number is missing.
- `panel` names the host panel that is open, and whether it stands in place of
  the entries, Search and the team switcher. The settings menu does so at the side
  alone. The phone's menu keeps them, so the object says where it is drawn (`place`).
- `current` has three values. `section` marks Metrics while a metric is open, which
  is where the person is. `parent` marks Guides while a guide is open, since the guide
  has an entry of its own, also before that entry is read. A drawing needs no list of ids to tell the two apart.
- The core's fixed rows have prefixes of their own (`core:`, `resource:`), so a
  project's group called "resources" is not taken for ours.
- `no_team`, `compact`, the dark logo and mark, the kinds `space`, `item` and
  `goals`, and a count that could not be read.
- The Guides tree hangs under the Guides entry. A template may draw the entry
  alone, as `side` does. The areas of the Metrics Book in it take a read of their
  own, which the host makes only for a drawing that shows them.
- `grouped` and `own_space` say that the groups and the person's own space have
  their place while they are empty, which the entries alone cannot.

- Folders (2 January 2027) stand beside a group's entries, which list every page in
  them (`folders` and `folder`, `nav-contract/folders.ts`). A folder as an entry that
  holds others was turned down: a project's script draws the kinds it knows, so its
  people would have lost every page in a closed folder. The api answers the same way,
  each entry with its folder's name, so nothing has to take out an empty folder. What
  a person folds by hand is state of the tab, kept by the open address
  (`folder-folds.tsx`) and never stored. Folds kept in the browser were turned down: a
  folder stayed open for good, two tabs undid each other, and page paths stayed behind
  after signing out. Our narrow column draws a folder as its icon, the one thing that
  folds there.
- Recent (2 January 2027) reads the home's recents, which the api keeps for a person and
  checks at each read, rather than a list in the browser. A visit moves the page up in
  the home's read that the browser holds, so the home is not read again for it. It lists
  the ordinary pages before the open one, at most five, and leaves out a saved page only
  where the person's space draws it. Visits to entity pages are still recorded, as
  `usage_rollup` counts a page's reads from them, and they take room among the 30 visits
  the api keeps. Stop: when people who open many entities miss pages in Recent; then keep
  more rows, or keep them per kind.

This stops being right when a navigation needs something the object lacks: add
it here and to the schema, never to one template.
