# Web polish port

Martin approved the app prototype on 30 November 2026 and asked for it in
`apps/web`. The prototype is one HTML file, kept outside the repository
(version 8). It is the reference for look and
behavior. Its data is invented; the app's data comes from `/api/v1`.

The rules in `apps/web/AGENTS.md` still hold: colours only through palette
roles, no inline `style` attribute, every datum through TanStack Query, the URL
holds a screen's state, `look_tokens.test.ts` passes. The lineage work asked that
`DataTable`, `catalog/models/material.tsx` and its tests, the lineage cards,
the column profile and the dataset policy tags keep their shape.

## What is ported

1. **Look.** Round corners by default (control and field 10px, card 14px, sheet
   18px, chips and segmented controls as pills). Sticky filter bar that gains a
   shadow and the page title when stuck. Shimmer skeletons while a block loads.
   North-star tiles as larger hero tiles. Sticky tinted table header.
2. **Command menu.** `⌘K` opens a menu: pages from `get_shell`, metrics from
   `GET /api/v1/search`, and actions (period, compare, add a filter, copy
   link, theme, collapse the sidebar, shortcuts). The last row searches
   everything and opens `/search?q=`. `/` still opens `/search`.
3. **Charts.** The trend chart's tooltip shows the value, last year and the
   change. Hovering the trend shows each KPI tile's value at that point when
   the tile's series has the same grain and range. Dragging across a chart
   zooms; "Reset zoom" undoes it. A Chart or Table switch on the trend card.
4. **Filters.** Declared dimension filters show as chips with a remove button.
   "+ Filter" lists the page's declared dimension filters that are not set.
   A link button copies the page URL, which already holds every filter.
5. **Saved views.** A person saves the current filters of a page under a
   name, sees them as tabs above the filter bar and deletes their own.
6. **Drill-down.** A KPI tile links to its metric page. Route changes use the
   View Transitions API; the tile's name morphs into the metric
   header, and back reverses it. Reduced motion turns it off.
7. **Data trust.** A freshness pill on each dashboard page: when its inputs
   last loaded and the date the numbers run through. It turns amber when an
   input is behind. Clicking it lists each input. An offline banner when the
   browser is offline.
8. **Phone.** Below 640px every filter chip, "+ Filter", the export menu and
   the freshness pill open a bottom sheet with 48px rows that swipes down to
   close. Above 640px the same content is an anchored popover.
9. **Numbers.** Tabular, open digits (`"tnum", "ss01"`) on numbers. Narrow tiles
   show a compact value with the full value in `title`. Hovering or focusing a
   change pill explains it in one sentence.
10. **Keyboard.** `?` lists every shortcut. `g` then a letter goes to a fixed
    place: `c` catalog, `s` search, `i` inbox, `r` reports, `h` the first
    dashboard. `f` adds a filter, `c` toggles the comparison, `[` collapses
    the sidebar. A small "G then" hint shows while it waits.

The sidebar's resize, icon rail and collapsible groups already exist. The port
only adds the `[` shortcut, a chevron toggle shown on hover, and rail tooltips.

## Decisions

- **D1 Corners.** `packages/tokens` gains a `data-corners` look attribute with
  `round` as the SPA's default and the current values as `square`. The tokens
  keep the values; Power BI Metrics Book is unchanged unless it opts in.
- **D2 ⌘K.** `⌘K` opens the command menu instead of `/search`; the menu's last
  row opens `/search`. The phase 8 spec's Search section changes with it.
- **D3 Saved views need the API.** The SPA keeps no data of its own, so views
  are stored per person by a new `/api/v1/me/views` route over a Drizzle
  table. Each view has an owner, a page path, a name (1 to 60 characters,
  unique per owner and page) and the page's search params as JSON. A person
  lists, creates and deletes only their own. The route checks its credential,
  has an authorization test, and the database constraints refuse a bad write.
  It gets a security review. Shared or team views are later work.
- **D4 Freshness on a page.** `get_page` gains `data_freshness` with the same
  shape as `get_metric.data_freshness`, merged over the page's metrics the
  viewer may see. An input is behind when it has not loaded in 36 hours; the
  threshold is a constant in the API until sources declare their own.
- **D5 Filters stay declared.** "+ Filter" offers only the dimension filters
  the page declares in `shell.yml`. Filtering by any dimension is later work.
- **D6 Recents are left out.** Recent pages would be data the SPA keeps. The
  command menu shows pages and actions without a Recent group.
- **D7 Row shortcuts are left out.** `j`, `k`, `x` and `n` on table rows would
  reshape `DataTable`, which keeps its shape.
- **D8 Zoom is transient.** A chart's zoom is a reading aid, like a hover; it
  is not kept in the URL and resets when filters change.
- **D9 View transitions.** The router turns on `defaultViewTransition`; the
  morph uses `view-transition-name` set through the CSSOM.

## Waves

Wave 1 runs in parallel; each task owns its files.

| Task | Owns |
|---|---|
| A. API: saved views and page freshness | `apps/api/**`, `apps/web/src/api/schema.d.ts` (regenerated) |
| B. Look, popover and sheet, filter chips | `packages/tokens/**`, `apps/web/src/styles.css`, `apps/web/src/pages/dashboard.css`, `apps/web/src/shell/popover.tsx` (new), `apps/web/src/pages/filter-bar.tsx`, `apps/web/src/pages/export-menu.tsx`, `apps/web/src/shell/page.tsx` |
| C. Charts, tiles, drill-down | `apps/web/src/charts/**`, `packages/charts/**`, `apps/web/src/pages/blocks/kpi-tiles.tsx`, `apps/web/src/pages/blocks/trend.tsx`, `apps/web/src/pages/blocks/data.ts`, `apps/web/src/pages/blocks/tiles.css` (new), `apps/web/src/router.tsx`, `apps/web/src/catalog/metric/header.tsx` |
| D. Command menu, keyboard, offline | `apps/web/src/shell/command-menu.tsx` (new), `apps/web/src/shell/command-menu.css` (new), `apps/web/src/shell/keys.tsx` (new), `apps/web/src/shell/nav.tsx`, `apps/web/src/shell/shell.tsx`, `docs/specs/2026-10-30-phase-8-screens.md` |

Contracts between wave 1 tasks:

- D drives the filter bar without importing it: it dispatches
  `window.dispatchEvent(new CustomEvent("mb:filter-command", { detail: { action } }))`
  with `action` one of `add-filter`, `toggle-compare` or `open-period`. B's
  `FilterBar` listens and does nothing when the page has no such filter.
- B exports `Popover` from `apps/web/src/shell/popover.tsx`:
  `Popover({ anchor, open, onClose, title, children })`, an anchored panel at
  640px and wider and a modal bottom sheet below it. Positioning goes through
  the CSSOM. C and D may import it once B lands; in wave 1 they do not.
- C marks a tile's name with `data-morph="name"`, and the metric
  header's with the same, so the transition pairs them. The header shows
  no value, so the tile's value is not tagged.

Wave 2 builds on wave 1: saved view tabs and the freshness pill on dashboard
pages (`apps/web/src/pages/page.tsx`, a new `apps/web/src/pages/views.tsx`),
using A's API and B's popover.

Each wave is reviewed as one commit by an independent reviewer; wave 1 also gets a
security review for task A. Light tests only: the changed test files, the web
unit tests, `tsc` and `eslint` for touched files, and `look_tokens.test.ts`.

## Wave 3: resource pages

Martin, 30 November 2026, from prototype version 14: every resource defined in
the project has a full page, and that page is its definition. The sidebar's
workspace links become a **Resources** group. Clicking a resource anywhere,
in lineage, search, the command menu or a list, opens that page.

### What exists and what changes

- **Sidebar.** `workspaceLinks` in `shell/nav.tsx` (Catalog, Data sources,
  Reverse ETL) become a group titled Resources: Catalog, Datasets, dbt models,
  Data sources, Reverse ETL, Reports, Terms. It is collapsible like the other
  groups, with the same rail tooltips. There is no whole-project lineage page,
  so Lineage has no entry. It opens from a resource.
- **List pages.** `catalog/models` and `catalog/data-sources` exist. New:
  `catalog/datasets`, listing every dataset the viewer may describe with its
  model and metric counts, and `catalog/reports`, listing the reports from
  `GET /api/v1/reports`. Both use `DataTable` and turn into phone cards below
  1024px.
- **A model or raw table** keeps its page at `catalog/lineage/$node` with the
  existing views.
  - The header gains a facts row: layer, materialization, row count,
    freshness and the tests badge, all from data the page already fetches.
  - It gains a copy-name button.
  - A raw table whose input is behind shows the amber banner the metric page
    uses, naming what it affects through its lineage.
  - `material.tsx`, the column profile and the lineage cards keep their shape,
    as the lineage work asked.
- **A metric's About page** (`catalog/metrics/$dataset/$metric`) is its
  definition, laid out as in the prototype:
  - **Main column.** "What it measures" (the definition text), "How it is
    computed" (the existing `formula.tsx`, with the AML file named) and
    "Built from" (the existing `lineage-boundary.tsx` as a chain from dataset
    to source, each step linking to its page).
  - **Side column.** Business owner (`ownership.tsx`), format, how it adds
    up, better direction, dataset, name in code and tags. Below that, "Used
    on", listing the pages and reports that show it.
  - Change history from git is left out. The API does not serve it, and it
    is later work.
- **A dataset** (`catalog/datasets/$name`) gains tabs:
  - **Overview:** the existing diagram and `PolicyTags`, unchanged in shape.
  - **Fields:** dimensions and metrics, with each field's policy tags and
    whether it is masked for the viewer.
  - **Access:** what the viewer may do with this dataset: read or not, which
    fields are masked for them, and the domain tag. It shows no role names,
    rules or other people's access. Those stay in People, for admins.
  - The AML source tab is left out until the API serves dataset files.
- **A report** gets a definition page at `catalog/reports/$path`: what it
  reads (the metrics in its contract), its file, a link that opens the
  rendered report at `reports/$path`, and its HTML source from
  `GET /api/v1/reports/:path/definition`. The prototype's schedule and sends
  are left out, because the core sends no reports on a schedule.
- **Lineage.** The node inspector gains "Open full page" for a model, raw
  table, metric, dataset or report. Test marks on the lineage cards would
  change the cards' shape, so they wait for the lineage work's agreement.

No new API route is needed. A task that finds data missing stops and reports
it; it does not add a route.

### Tasks

Wave 3 runs in parallel; each task owns its files.

| Task | Owns |
|---|---|
| E. Resources sidebar and list pages | `apps/web/src/shell/nav.tsx`, `apps/web/src/router.tsx`, `apps/web/src/catalog/datasets-list.tsx` (new), `apps/web/src/catalog/reports/` (new: list and definition page), their tests |
| F. Model and raw table header, inspector link | `apps/web/src/catalog/lineage/page.tsx`, `apps/web/src/catalog/lineage/inspect.tsx`, `apps/web/src/catalog/lineage/lineage.css`, their tests |
| G. Metric definition page | `apps/web/src/catalog/metric/page.tsx`, `apps/web/src/catalog/metric/definition.css` (new), its tests |
| H. Dataset tabs | `apps/web/src/catalog/dataset/page.tsx`, `apps/web/src/catalog/dataset/tabs.tsx` (new), `apps/web/src/catalog/dataset/diagram.css`, its tests |

Contracts:

- E registers the new routes: `catalog/datasets`, `catalog/reports` and
  `catalog/reports/$`. The dataset page's tabs use a `tab` search param on
  the existing `catalog/datasets/$name` route. E adds that param to the
  route's search schema, so H only reads it with `getRouteApi`.
- Links to a report definition use `/catalog/reports/<path>`, where `<path>`
  is the report's path as `GET /api/v1/reports` returns it.

Wave 3 is reviewed as one commit by an independent reviewer, with a visual check
against prototype version 14 at 1920, 1280, 768 and 375 in light and dark.
Light tests only, as in waves 1 and 2.
