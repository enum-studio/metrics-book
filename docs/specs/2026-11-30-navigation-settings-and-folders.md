# Navigation, Settings and dbt model folders

Proposed 30 November 2026, from Martin's review of prototype version 20. The
design reference is version 33 of the prototype artifact.

Martin's notes on 30 November 2026:

- The dbt models page is not designed for the folders a large dbt project
  needs.
- Admin should be a usage report under Settings. Quality goes under
  Settings too.
- Alerts should not sit under Overview in the menu.
- On narrow screens, page names like Sources belong in the top bar, right of
  Metrics Book. Save buttons and other small things move up as well.
- The search field in the drawer is too thin.
- Settings belongs in the prototype, so it can be worked on.
- Data sources was better in the old UI. Reverse ETL is missing. Datasets
  need the ERD the old UI has. The Reports page needs a new design.

## Decisions

### N1. The top bar names the section on narrow screens

Below 1024 px:

- **The top bar** reads "Metrics Book / Sources", and the section is a link.
- **A section's own page** (its heading equals the section name) hides its
  large heading visually. The heading stays for screen readers and focus,
  and the page starts with its one-line description.
- **A detail page** keeps its heading, the resource's name. The first
  breadcrumb, which repeats the section, is dropped.
- **Page buttons move into the top bar.** Save becomes an icon (a pin when
  pinned), and the rest sit under More, which opens a bottom sheet. This
  happens only when the page's actions are all buttons. A page whose header
  holds a control, such as a range switch, keeps it in place.
- Below 480 px the logo shows its mark only, so the section name and the
  buttons fit.
- The drawer's search field is 44 px tall, a full touch target.

From 1024 px nothing changes: the sidebar is always there and the heading
stays.

### N2. Alerts is a bell, not a menu item

- Alerts leaves the Overview group.
- A bell with the unread count sits in the sidebar header, and in the top
  bar on narrow screens. It opens Alerts.
- **Alerts** shows only what fired, newest first, with links to Alert rules
  and Delivery.
- **Rules and delivery** live in Settings (N3).
- A metric's "Set up alert" opens Alert rules with the form filled in.

### N3. Settings is one section with two groups

Settings opens from the person's name at the foot of the sidebar.

| Group | Pages |
|---|---|
| You | Overview, Notifications (delivery), Alert rules, My connected apps (agents and `mb` sign-ins, showing write grants and their expiry), Following |
| Workspace | People, Teams, Service accounts, Workspace apps (the MCP address, email, Slack, sign-in), Audit, Ops, Warehouse, Quality, Usage |

- The Overview lists every page with one line on what is true there now, such
  as "4 rules. 1 fired today." It does not repeat the menu's names with
  descriptions. A line that needs action, such as a write grant or a key about
  to expire, is amber with a warning icon; the rest are plain.
- Workspace pages are for admins. One exception: Quality is shown to every
  person who may read the catalog (quality spec Q7).
- **Usage** is the report from the saved, usage and questions spec (S4).
- Ops' own "Usage" section is renamed "Server load", so the two never share
  a name.
- On narrow screens the Settings menu becomes a page picker at the top.

### N4. dbt models follow the project's folders

The page mirrors `models/` as it is in git, so it works the same for 30
models or 3,000.

- **Header:**
  - the model count, the folder count, the package count and the last run;
  - pills for models with failing tests and for models not built in the last
    run, each a link to that list.
- **Search** spans the whole project, packages included. Hits are grouped by
  folder path, each group linking to its folder.
- **Folder tree in the sidebar,** under Resources, headed Folders, the way
  Catalog shows its areas and Data sources its pipelines (Martin, 30
  November 2026). It shows on the dbt models page and on a model's own page,
  with that model's folder open and marked. The page has no tree column of
  its own:
  - Overview first, then the folders;
  - a chain of single-child folders shows as one row,
    `models/templates/ecommerce`;
  - the current folder scrolls into view;
  - each folder shows its model count;
  - a red dot marks a folder that has failing tests below it;
  - packages sit under their own root, closed by default;
  - the tree is keyboard navigable (arrow keys, `role="tree"`);
  - it remembers which folders are open.
- **Overview** (no folder open) groups the top folders by layer: Staging (one
  folder per source), Intermediate, Marts, then Other (utilities, seeds,
  packages). Each folder card shows its count, sub-folders and health: tests
  pass or N failing, N not built, N undocumented.
- **A folder** shows:
  - its name as the heading, its count and the folder's lineage. The path is
    not repeated on the page: no breadcrumb and no `models/.../` line, since
    the sidebar shows where the folder is;
  - filter chips: All, Failing tests, Not built in the last run, No
    description, each with a count;
  - its sub-folders as cards, then its own models in a table (model and
    description, materialized, rows, built, tests, metrics that read it).
  - With a filter on, the table covers every folder below and groups rows
    by folder.
- **The URL** holds the folder, the search and the filter: `?path=`, `?q=`
  and `?only=`.
- **On a phone** the tree is in the menu drawer like every sidebar section,
  so there is no folder picker, and the table becomes cards.
- **The API serves one folder at a time.** `GET /api/v1/catalog/models/folders?path=`
  returns:
  - the child folders, each with its model count and its counts of failing,
    not built and undocumented models;
  - the folder's own models, as one page.

  `GET /api/v1/catalog/models?q=&only=&path=` returns a page of models, each
  with its folder path. Nothing loads the whole project into the browser.
  Visibility filters every row, as the catalog does.
- The same frame serves Data sources later, grouping by pipeline instead of
  folder.

### N5. Data sources leads with what needs attention

The menu item is "Data sources", and the top bar uses the same name. The pages
keep the routes and data they have today. What changes is the order and how
failures are explained.

- **The index** was redesigned on 18 December 2026: one line says whether the
  data is fresh, then one panel holds a row per source on a shared timeline,
  then the day's runs. The design it replaced opened with counts and two pills:
  last load failed, and behind its target.
  - "Needs attention" comes first and names the reason for each pipeline in it.
  - "Today's refreshes" puts every pipeline on one 24-hour track. It has a Now
    line, the next run outlined, and the load, transform and publish stages in
    their own colours, with a legend.
  - Then one card per pipeline: what it reads, how often, the latest load and
    the last good load.
- **A pipeline** has three tabs, held in `?tab=`:
  - **Overview:** a plain-language notice when it failed or is behind, four
    numbers, the refresh track, its resources and the models it feeds.
  - **Resources:** raw tables grouped under the resource that fills them, with
    rows, rows in the latest load and how each resource writes. A raw table
    links to its model page.
  - **Load history:** All runs or Failed only. A failed run opens to "What
    happened" and "What to do". A credential fix names the `mb secrets set`
    command and never shows a value.

### N6. Reverse ETL is its own menu item

Reverse ETL sits under Data sources in the menu, as "Reverse ETL".

- **The index** groups syncs by state, with Needs attention first, or by
  destination (`?by=destination`). Each card says what it sends, where, when,
  and how the last delivery went. A footnote says a new sync is a file in
  `syncs/` and a pull request.
- **A sync** shows:
  - a notice that says why a delivery was refused and who fixes it;
  - four numbers;
  - the field mapping from mart column to destination field, with its rule and
    policy tags;
  - deliveries with rows sent, refused and time taken;
  - "How this sync is kept safe". The text says Cerbos decides each request
    before any row is read, and the audit log records it. It says the sync
    reads one published mart generation and sends from the isolated jobs
    lane. It also says the mapping changes by pull request.

### N7. A dataset's Overview shows its tables and joins

The diagram on a dataset's Overview tab stays.

- **Cards:** one card per table. Each card shows only its keys and join
  fields, with key badges and policy tags, and lines between the cards are
  marked n and 1. An inactive join is dashed and named in the legend.
- **Selecting a table:** clicking a card's header puts the table in the URL
  (`?table=orders`) and shows its full field list below. A keyboard works
  the same way, and focus returns to the header.
- **The joins table:** From, To, Type and Notes. It is the readable form of
  the lines, and inactive joins are muted.
- **Below 768 px:** the diagram becomes one card per table. Each card shows
  its key, its field count and its joins in words, such as "Dates on Refund
  date, many to one, inactive".

### N8. Reports is a library of Data Apps

A report is an anfra Data App: one HTML file under `semantic/apps/`, listed in
its folder's `_meta.yaml`. The core sends no report on a schedule (spec
non-goals), so the page shows no sends, channels or schedule.

- **The list** groups reports by folder, in the folders' own order, with each
  folder's description and path.
  - Each card shows the rendered preview, from
    `GET /api/v1/reports/{path}/preview` in the viewer's theme, or the
    report's `og:image` when it sets one.
  - It also shows the title, an Endorsed badge, what the report answers, its
    metric count, the owner, the readers and a Template label when it came
    from a template.
  - Search covers the question, the metrics and the file path, and a switch
    shows All or Endorsed (`?only=endorsed`).
  - Below 640 px a card puts a small preview beside its text.
- **A report** has three tabs:
  - **Report:** the report itself, in its frame with its own filters. A bar
    names the file and says it runs with the viewer's access.
  - **What it reads:** its metrics with their dataset, state and readers,
    then its filters and interactions.
  - **Definition:** the HTML file and its `_meta.yaml` entry, read only, with
    the owner, audience, template, last change and `mb reports show <path>`.
- **The header** shows Endorsed, the usage chip, who may open it and the
  owner. "Open full screen" opens `reports/<path>`.
- Nothing on these pages edits a report.

### N9. Nothing decorative

Martin asked on 30 November 2026 for the generated look to go. These rules
hold on every screen in this spec:

- Fresh data is plain text with a clock, "Updated 6 h ago". Only a late source
  gets colour and a warning icon. No glowing or pulsing dots.
- No gradient fills. A hero number is told apart by its size.
- An icon stands alone in muted ink, never in a tinted tile or circle.
- A change shows its sign, "+15.4%", and colour for better or worse. It shows
  no arrow as well.
- Group labels are in sentence case, without spaced capitals.
- No greeting. Home is called Home.
- No decorative charts. A sparkline appears only where it shows the metric
  beside it.

### N10. Trees of places live in the sidebar

Martin asked on 30 November 2026 whether every tree should sit in the
sidebar, as the dbt folders now do. The rule:

- A tree moves to the sidebar when its nodes are places with their own
  address and it nests. It shows below Resources, headed by its section,
  only while that section is open. The page then shows the open node alone,
  with no tree column, breadcrumb or picker. On a phone it is in the menu
  drawer.
  - In the sidebar: Catalog's areas, Data sources' pipelines, Reverse ETL's
    syncs, dbt models' folders (N4) and Saved's folders.
- A list stays on the page when it is one level on one scrollable page, or
  jumps within one page:
  - Reports' folders stay as sections of the Reports page, with search across
    them;
  - the Metrics Book's "On this page" contents stays beside the guide.
- Settings keeps its own sidebar (N2).

### N11. Settings takes over the sidebar

Martin asked on 30 November 2026 for the Settings pages to live in the
sidebar, as the app already does, to use the space better.

- On any Settings page the sidebar shows "Back to workspace", which returns to
  the last page outside Settings, then the You and Workspace groups.
- The page has no menu column of its own and no page picker. On a phone the
  same list is in the menu drawer.

### N12. Ops answers two questions: is the server healthy, and is it big enough

Martin said on 30 November 2026 that the Ops page "can be better". Version 31
showed six identical "OK" rows, bars with no axis or scale, and none of the
slowest steps its lede promised. Version 32 is the reference.

- **Health checks** are one line while they pass: "12 of 12 pass", with the
  names, folded open to each check's rule and current value. A failing check
  sits above that line in amber, with its current value, its rule and what to
  run, such as "Transform freshness fails: 2 days 3 h ago (must be within
  24 h)".
- **Server load** is one chart with a measure switch (CPU, Memory, Disk,
  Queries) and a range switch (24 h, 7 days, 31 days), over the existing
  `usage.ts` series:
  - a labelled y axis (0 to 100% for CPU and memory, GB up to the disk's size
    for disk) and time labels on the x axis;
  - pipeline runs as shaded bands on CPU and memory only;
  - one line above the chart with the current value and the peak, with its
    time, such as "16% now, peak 69% at 05:10, during a pipeline run";
  - Disk shows the disk's size as a dashed line and the forecast in words,
    "full in about 14 months at the last 7 days' growth";
  - under the chart, the containers' current and peak values for CPU and
    memory. For Disk, what uses it, from the items the disk report already
    measures (warehouse, Postgres, images) plus "Other", summing to the
    used total. `/api/v1/ops/usage` exposes those items. Measuring backups,
    monitoring and the marts store is a later addition.
- **Slowest pipeline steps** and **Slowest queries**, last 7 days, longest
  first, side by side from 1280 px and stacked below.
- One line names `mb ops status --json` and `mb ops top` for agents.

## Waves

| Wave | Area | Work |
|---|---|---|
| A | apps/web | N1 to N3: top bar, bell, Settings frame, page moves |
| B | apps/api | N4's folder and model routes, with authorization tests |
| C | apps/web | N4's dbt models page against B |
| D | apps/web | N5 and N6 over the existing source and sync routes |
| E | apps/web | N7 and N8 over the existing dataset and report routes |
| F | apps/web | N12 over the existing ops, doctor and usage routes |

Waves D and E add no API route. A task that finds data missing, such as a
stage's start and end on the refresh track, stops and reports it. The
readers count on report cards waits for the usage counts in the saved, usage
and questions spec.
