# Pages

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a page, a sub page, a filter, a trend, the sidebar, the home or a hint.

### Pages

Add a page with `mb page add partners/overview --title "Partners overview"
--question "..." --decision "..." --action "..."`: what a reader asks, what the
answer helps them choose, and who does what next. Repeat the three for each
question, at most four; a section the project added takes `--answer name=text`.
They are the rows of `about:` in the page file. Never make up a page's answers:
ask the person who wants the page. Anyone who may open the page may read them, so they
hold no restricted figure. `mb check` warns with `pages.about_missing` where a
page leaves one out. A guide (`--kind guide`) needs none, and a sub page without
`about:` takes its parent's.

When you add a data block (`kpi_tiles`, `trend`, `table`, `pivot`, `map`,
`waterfall`, `bridge`, `drivers`, `statement`, `profit_and_loss`, `metric_card`
or `custom`), write its `about:`, and a `title:` of at most 32 characters where
its section holds several blocks (`kpi_tiles` that share a row take none). A
title is the author's choice: search finds a block without one by its questions
and metrics.


```yaml
- table:
    title: Orders by country
    about:
      - question: Where do our orders come from?
    rows: orders.country
    columns: [number_of_orders]
```

At most 5 questions, each at most 200 characters ending with `?`. Write what a
colleague would type, not the metric's name, which search already knows; only
what a reader can see answered in the block, as it opens or after one of its
own buttons (a share per country answers no "who buys most"); no other
word for a metric or a value (that belongs in the definition); no figure. You may
draft a block's questions from its metrics and fields, and a person reviews them
in the pull request. Where a table with a list of `rows` answers a question only
after one of its buttons, add `opens: {split: products.brand}` to that row, so
search opens the table there. `get_page` prints a block's title as its heading with its
questions under it: read them before you write a query of your own. A `decision` or an `action`, on a block as on a page, is a
person's to give: never make one up. A block never takes its page's or parent's
rows. `mb check` warns with `pages.block_about_missing` and names each block and
what it lacks. When you change what a block shows (a metric, a column, a table's
`rows`), read its questions again: `mb check` warns with
`pages.block_question_stale` while they are as they were. Where `.metrics_book/conventions.md` lists block
documentation, write those sections too.

Everyone who may open a page can read its title and its sections' titles,
whatever figures of it they get. Put no limited figure's name or value in either.

Use `mb blocks list --json` for the built-in inputs and examples.
`mb check`'s required `definition_files` check refuses unselected files in pages,
actions, records, connections and alerts with `project.definition_file`.
Pages use recursive `.yml` files. Write definitions use top-level `.yml` files.
Keep notes outside those folders. Only empty `.gitkeep` placeholders and the
digest's excluded components are ignored.
Edit `pages/partners/overview.yml` and add its path to your own group in `shell.yml`.
Keep your groups outside the template's labelled block, which the template owns:

```yaml
page: Partners overview
sections:
  - blocks:
      - kpi_tiles: {metrics: [number_of_orders]}
```

Explain a number with a `hint:`, never with a paragraph between blocks: on the
page, on a section with a title, or on a `kpi_tiles`, `trend`, `table`, `pivot`,
`map`, `profit_and_loss` or `custom` block. The reader opens it from a small (?)
beside the title; `get_page` and the Markdown export print it as a quote, and
PDF, PowerPoint and previews leave it out. One to three sentences of Markdown with
`[[metric]]` links, at most 400 characters (`pages.hint_too_long`); on a section
it needs a `title` (`pages.hint_needs_title`). `prose` is for `kind: guide`:
`pages: {prose_blocks: guides_only}` in `conventions.yml` makes `mb check` refuse
it elsewhere with `pages.prose_block`.

```yaml
sections:
  - title: Retention by months since the first order
    hint: Each row compares customers who have had time to reach that month.
    blocks:
      - table: {rows: cohorts.months_since_first_order, columns: [cohort_retention_rate]}
```

A file named `[partner].yml` is an entity page whose parameter names one
semantic dimension. `mb page list --json` lists the paths and parameters.
List it in a `shell.yml` group like any page, its path quoted:
`{page: "partners/[partner]", icon: handshake}`. The sidebar opens the partner
the reader opened last, or a searchable list to choose from; a button beside
the title switches partner and keeps the filters and the tab. Names come from
the `label` of the page's `statement`, else of a table of partners on it, else
of the table or map that links to it (`entity_label` in `mb page list --json`); without
one the list shows keys, so give one of them a `label`.
Search finds the same names, for readers who may open the page. A list whose key
or name carries a policy tag stays out for everyone, and so does one of more than
10,000. `search: false` on a page keeps the page and its names out.

A page's sub pages are the files in the folder named after it, shown as tabs
under its title. `pages/partners/overview.yml` lists them in tab order with
`subpages: [by-country]`, and `pages/partners/overview/by-country.yml` is one.
Its tab reads its `tab:` label, or its `page:` title; the parent's tab reads
Overview. A sub page is an ordinary page with its own filters, but no sub pages
of its own. An entity page has tabs the same way: `pages/partners/[partner].yml`
lists `subpages: [usage]`, and `pages/partners/[partner]/usage.yml` is read for
the same partner at `/pages/partners/P-1/usage`, scoped by the parameter like
its parent; pass `--parameter P-1` with its path to `mb page export`.
`mb check` refuses a listed file that is missing
(`pages.subpage_missing`), a file the parent does not list
(`pages.subpage_unlisted`), a second level (`pages.subpage_nested`) and a sub
page with an entity parameter of its own (`pages.subpage_entity`), and a page in
a `[name]` folder whose entity page is missing (`pages.subpage_orphan`).
`mb page list --json` gives each page's `parent` and `subpages`. In the browser,
a filter value set on one page fills the same filter on the next page that
declares it; agents pass filters on every call.
On an entity page, give a tile that means nothing for some entities
`applies_when: {partners.has_shop: [true]}`: one field with one value for each
entity, and a list of values. Elsewhere the tile is left out while it has no
number, and one line under the tiles names it, also in `get_page`: "Doesn't
apply here" is not "No value". `mb check` refuses a wrong field with
`pages.applies_when`. For two conditions, add one field to the model.
After deployment, `mb page preview partners/overview --png --theme dark --json`
downloads the stored PNG. JSON names its UTC `rendered_at` and deployed `git_sha`;
local edits appear only after deployment and a chain run.
Export with `mb page export partners/overview --markdown --out overview.md --json`.
Repeat `--filter country=DK` for filters, and use `--parameter P-1` for an entity.
A dimension filter in `shell.yml` may set `default: DK`, one value: each page that
lists the filter opens on it, in the web app, page reads, exports and `get_page`.
A page that leaves the filter out of its `filters` is not narrowed. To read every
value, clear it: `--filter country=`, or `filters: {"country": []}` in a call.
Every figure must follow the page's dimension filters, its entity and its own rows:
`mb check` asks anfra and refuses a metric they do not reach
(`pages.filter_unreached`, `pages.rows_unreached`). Move it to another page or add
the join. Only when it is meant to stay whole, write
`ignores: {number_of_partners: [market]}` on the block; the page still marks it.
In the web app a dimension filter's list holds only values that fit the other
chosen filters on the same rows (its model, or one reached many to one);
`narrowed: false` on the `shell.yml` filter lists every value. Where two filters
would narrow each other, set `under: category` on the subcategory filter: it then
never narrows the category's list, nor any above it, and `mb check` refuses a
parent that cannot narrow it. Queries and `get_page` are not changed by either.
A page's `filters` entry may be a name or `{name: market, show: always}`, which
keeps that dimension on the bar without a value, or `{name: customer, needed: one}`
(or `several`), which the page reads nothing without. Show the one to three
filters people use most; mark one needed only when the page means nothing
without it. `mb page list --json` gives `needed_filters`: pass one on every
read and export, such as `--filter customer=Acme`, or get `pages.filter_needed`.
A reader may draw a trend by another step: day, week, month, quarter or year,
where it gives 3 to 120 points. Where the period gives the page file's step
fewer than 3, a trend without a `window` opens on the finest step it offers, so
"Last 7 days" by month shows days. Pass the same choice as
`--filter trend.net_sales.grain=week`, which names the trend by its first
metric, also on `mb pages plan` and in `get_page`'s `filters`. A page's second
trend with that first metric is `trend.net_sales.2.grain`. A step the trend does
not offer, or a name no trend has, gets `pages.grain_not_offered` with the ones
that work. `grain` in `semantic/metric_values.yml` does two things: it is the
step the metric opens by on its own page, and the finest step a page's trend
offers for it. So `grain: month` takes day and week off every trend that holds
the metric, though never the step the page file sets. `grain_switch: false` on a
trend offers no other step.
Over a period that is over (yesterday, last month, quarter or year), a trend or
a tile's sparkline draws whole weeks and months only, so its points can add up
to less than the tile's number; a `window` ends on its last whole step. Where
days of the period are left out, Metrics Book's own chart and `get_page` say
which it holds; a `draw` script gets the points and notes, not those days. A
step that is not whole says `to date`, or `(2 of 7 days)` where the period cuts
it, and a tile's line rings it. A
line is solid to its end: dashed means the comparison and dotted a plan.
PDF and PowerPoint use `--pdf` and `--pptx`; the command queues the export,
waits for it and saves the requested file. Both render as the signed-in person.
A `statement` block sets `size: a4` or `size: letter`. Its optional `label`
names a display dimension on the entity model, such as `orders.order_number`.
Set `dataset: sales` too when that model belongs to several datasets;
the page URL keeps its stable entity key. The label is queried through the API
with the page filters and entity key. Without a label the statement prints the key.
The MCP tool `get_page` reads the same Markdown and page link. Call it without a path to list the pages your credential may view, each with the questions it answers under `purpose`; with a path, `about` holds the decision and action behind each. A listed
entity page carries `parameter`: query `dimension`, with `choices.label` for the
names, on `choices.dataset`, then pass a key as `parameter`.
Run `mb check` to validate shell filters, pages and every block reference.
Name a page's sidebar icon with `icon` on its `shell.yml` entry, beside `badge`:
`{page: partners/cost, icon: coins, badge: number_of_orders}`. The value is a
lucide.dev icon name in kebab-case from the list in
`metrics_book/assets/shell_icons.json`; a page without `icon` keeps the icon
guessed from its path. `mb check` refuses another name with `pages.unknown_icon`
and the nearest allowed names.
List the home's key numbers under `home: {metrics: [...]}` in `shell.yml`,
as `dataset.metric` names in the order they show, at most 8. The home shows
each as a tile with its value, change on last year and trend, skipping one
the reader may not see. Without the list it shows the `tier:north_star`
metrics. `mb check` refuses an unknown or hidden metric
(`shell.home_metric_unknown`, with the nearest name), a repeat
(`shell.home_metric_repeated`) and more than 8
(`shell.home_metrics_too_many`).
A team's own key numbers go under `home.teams` in `shell.yml`:
`teams: [{team: partnerships, metrics: [dataset.metric, ...]}]`, one entry per
team, with the same rules and refusals as `home.metrics` at the team's path.
The team is a role named on `teams:` of a group; `mb check` refuses another
(`shell.home_team_unknown`, with a close team name or how to declare it) and
a team listed twice (`shell.home_team_repeated`). A team's list leads the home
of whoever picks the team in the sidebar. With no team picked, the person's
first team in `shell.yml`'s order leads, never another team. The title names
the team, and each number is one the reader may see. Before it comes a list an admin
curated on the team's home (`mb curation teams view ROLE`), and before that a
person's own pins. `home.metrics` is for a reader in no team, a team with no
list and the demo's visitor. `mb curation home --json` gives each curated team's
`key_numbers`. Declaring a team's list in `shell.yml` is a definition change;
changing its curated list is curation: only when a person tells you.
`shell.yml`'s `ui` block says which web app sections are served. Edit it with
`mb shell ui on|off`, `mb shell sections off|on <section>...` and
`mb shell links set <kind> <https template>|--none` (also `unset`); `--dry-run`
shows the diff and `--json` the before and after. A section that is off
hides screens only: groups and the home stay valid, and a link into it goes to
the kind's template or nowhere. A refusal (`shell.link_placeholder`,
`shell.link_not_https`) names what to change. `mb shell --help` lists the
sections and link kinds.

Set how long the web app shows an answer it already read, after a reload or
a return to the page, without asking the API again: `cache: {fresh_seconds:
300}` in `shell.yml`, 0 to 3600, default 300. Each answer is kept per page,
filter values and reader, in that browser tab only. A publish, a catalog
sync, a deploy or a change to the reader's own access ends the window
within a minute: the tab checks `GET /api/v1/cache` every minute and on
returning to it. A screen with a window of its own asks again after every
reload. Lower it for numbers people watch move; 0 asks every time.
`mb check` refuses a value outside the range.
`query_together` on a `kpi_tiles` block is kept for compatibility: an
existing page with it stays valid, and a new page leaves it out. The page read
(`POST /api/v1/pages/{path}/read`) merges the numbers one query can answer on
its own and runs the top of the page first. See its plan with
`mb pages plan partners/overview --json`: each query's dataset, priority, the
blocks and parts it serves and its AQL. Add `--measure` to run the read and add
each query's compile and run time. Repeat `--filter period=last_30_days` and
use `--parameter P-1` as for export. A page over 40 queries is refused with
`page.too_many_queries`, whose suggestion names the blocks to move to a sub page.
`mb check` counts the same plan from the page file and refuses such a page before
it is deployed. On a dataset with row rules each number, sparkline and trend
reads its comparison in a query of its own, so a page there needs up to twice as
many. The count leaves out what the file does not show, such as a guide block's
figures, so from 32 queries up `mb check` warns with `page.many_queries`: run
`mb pages plan`, which gives the exact number.
The api reuses a query's compiled SQL with a date bound only while every
AML token is a fixed calendar: one call outside the allowed functions (such as
`to_date(` in an `@sql` dimension), a clock word or a comment in a heredoc turns
that off for the whole project, and every page read then compiles each query
again. `mb check` warns with `semantic.sql_not_kept` and names the token;
compute the expression in the dbt mart and point the dimension at the column.
On a deployed stack, `mb pages plan` says the same: `dated_sql.kept` is
false, and each query's `sql_kept` says how long its SQL is kept.
